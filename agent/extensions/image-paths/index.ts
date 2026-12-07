import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { AssistantMessageComponent, SettingsManager, UserMessageComponent, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getCapabilities, Image } from "@earendil-works/pi-tui";

// Pi shows an image only when a tool result holds it. This extension also shows the images whose paths
// appear in user and assistant messages, under the message, as Pi shows the images of a tool result.

const MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
const IMAGE_EXT = /\.(png|jpe?g|gif|webp)$/i;
const MAX_IMAGES = 4;
const MAX_BYTES = 20 * 1024 * 1024;
const PATCH = Symbol.for("pi.image-paths.restore");

type Entry = { path: string; mtimeMs: number; image: Image };
type Shown = { text: string; entries: Entry[] };
type Settings = { cwd: string; widthCells: number };

/** Image paths in the text, in order, without duplicates. Relative paths start at cwd. Only existing files count. */
export function imagePaths(text: string, cwd: string): string[] {
	const found: string[] = [];
	const add = (candidate: string): boolean => {
		candidate = candidate.trim().replace(/[.,;:!?]+$/, "").replace(/^file:\/\/\/?/i, "");
		if (!IMAGE_EXT.test(candidate)) return false;
		if (candidate.startsWith("~/") || candidate.startsWith("~\\")) candidate = homedir() + candidate.slice(1);
		const path = isAbsolute(candidate) ? resolve(candidate) : resolve(cwd, candidate);
		if (!isImageFile(path)) return false;
		if (!found.includes(path)) found.push(path);
		return true;
	};
	// Quoted and backticked text can hold a path with spaces, or a command with paths in it.
	// Other paths end at whitespace or brackets.
	for (const [word, quoted] of text.matchAll(/[`"']([^`"'\n]+)[`"']|[^\s`"'<>()[\]{}|]+/g)) {
		if (quoted === undefined) add(word);
		else if (!add(quoted)) quoted.split(/[\s<>()[\]{}|]+/).forEach(add);
	}
	return found.slice(0, MAX_IMAGES);
}

function isImageFile(path: string): boolean {
	try {
		const stat = statSync(path);
		return stat.isFile() && stat.size > 0 && stat.size <= MAX_BYTES;
	} catch {
		return false;
	}
}

function messageText(component: object): string {
	if (component instanceof UserMessageComponent) return (component as unknown as { text?: unknown }).text as string ?? "";
	const message = (component as { lastMessage?: { content?: { type: string; text?: string }[] } }).lastMessage;
	return (message?.content ?? []).filter((block) => block.type === "text").map((block) => block.text ?? "").join("\n");
}

export function install(settings: Settings): () => void {
	const shown = new WeakMap<object, Shown>();
	const patches: (() => void)[] = [];

	function entries(component: object): Entry[] {
		const text = messageText(component);
		const previous = shown.get(component);
		if (previous?.text === text) return previous.entries;
		const next: Entry[] = [];
		for (const path of imagePaths(text, settings.cwd)) {
			try {
				const { mtimeMs } = statSync(path);
				const reused = previous?.entries.find((entry) => entry.path === path && entry.mtimeMs === mtimeMs);
				const mime = MIME[path.match(IMAGE_EXT)![1]!.toLowerCase()]!;
				next.push(reused ?? {
					path, mtimeMs,
					image: new Image(readFileSync(path).toString("base64"), mime, { fallbackColor: (line) => line }, { maxWidthCells: settings.widthCells }),
				});
			} catch {
				// The file went away between the check and the read.
			}
		}
		shown.set(component, { text, entries: next });
		return next;
	}

	for (const type of [UserMessageComponent, AssistantMessageComponent]) {
		const prototype = type.prototype as unknown as Record<PropertyKey, unknown> & { render(width: number): string[] };
		// A reload replaces the old patch, rather than adding another wrapper.
		(prototype[PATCH] as (() => void) | undefined)?.();
		const base = prototype.render;
		function render(this: object, width: number): string[] {
			const lines = base.call(this, width);
			if (lines.length === 0) return lines;
			const images = entries(this);
			if (images.length === 0) return lines;
			const pad = (this as { outputPad?: number }).outputPad ?? 1;
			const out = [...lines];
			for (const { image } of images) {
				out.push("");
				for (const line of image.render(Math.max(1, width - pad))) out.push(" ".repeat(pad) + line);
			}
			return out;
		}
		const restore = () => {
			if (prototype.render === render) prototype.render = base;
			if (prototype[PATCH] === restore) delete prototype[PATCH];
		};
		prototype.render = render;
		prototype[PATCH] = restore;
		patches.push(restore);
	}
	return () => patches.forEach((restore) => restore());
}

export default function imagePathsExtension(pi: ExtensionAPI) {
	let restore: (() => void) | undefined;

	pi.on("session_start", (_event, ctx) => {
		restore?.();
		restore = undefined;
		if (ctx.mode !== "tui" || !getCapabilities().images) return;
		const manager = SettingsManager.create(ctx.cwd);
		if (!manager.getShowImages()) return;
		restore = install({ cwd: ctx.cwd, widthCells: manager.getImageWidthCells() });
	});

	pi.on("session_shutdown", () => {
		restore?.();
		restore = undefined;
	});
}
