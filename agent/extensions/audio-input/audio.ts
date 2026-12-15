import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { Type } from "typebox";
import { attachmentPaths } from "../_shared/media";
import { whisper } from "./local";
import { appendDraft } from "./recording";

const MIME = { wav: "audio/wav", mp3: "audio/mpeg", m4a: "audio/mp4", ogg: "audio/ogg", webm: "audio/webm" };
const LIMIT = 15 * 1024 * 1024;
const ENTRY = "audio-input";
type Clip = { path: string; hash: string; format: keyof typeof MIME };
type Wire = "responses" | "chat" | "google" | "acp";
type Options = {
	dir: string;
	lastRecording?: () => string | undefined;
	transcribe?: typeof whisper;
	fetch?: typeof fetch;
};

// Match only attachments in new input. Never infer a permission to read files from model history.
function attachments(text: string) {
	const paths = attachmentPaths(text);
	if (!paths.length && !/[\r\n]/.test(text)) {
		const path = text.trim().replace(/^(["'])(.*)\1$/, "$2");
		if (!/^[a-z]+:\/\//i.test(path)) paths.push({ start: 0, token: text, path });
	}
	return paths.filter(({ path }) => Object.hasOwn(MIME, extname(path).slice(1).toLowerCase()));
}

async function load(path: string) {
	if (/^[\\/]{2}/.test(path)) throw new Error("Select a local file.");
	const info = await stat(path);
	if (!info.isFile() || !info.size || info.size > LIMIT) throw new Error("Select a nonempty audio file up to 15 MiB.");
	const bytes = await readFile(path);
	if (bytes.length !== info.size) throw new Error("The recording changed. Attach it again.");
	return { bytes, hash: createHash("sha256").update(bytes).digest("hex") };
}

function label(clip: Clip) {
	return `[Audio: ${basename(clip.path)} #${clip.hash.slice(0, 12)}]`;
}

function audioPath(ctx: ExtensionContext, path: string) {
	if (!Object.hasOwn(MIME, extname(path).slice(1).toLowerCase())) throw new Error("Select a WAV, MP3, M4A, OGG or WebM file.");
	return resolve(ctx.cwd, path.replace(/^~(?=[\\/])/, homedir()));
}

function wireOf(model: Model<Api>): Wire | undefined {
	switch (model.api) {
		case "openai-codex-responses":
		case "openai-responses":
		case "azure-openai-responses": return "responses";
		case "openai-completions": return "chat";
		case "google-generative-ai":
		case "google-vertex": return "google";
		case "antigravity": return "acp";
	}
}

// Preserve the publisher. A model on another provider can have the same short name.
function catalogId(model: Model<Api>) {
	if (model.api === "openai-codex-responses" || model.provider === "openai") return `openai/${model.id}`;
	if (wireOf(model) === "google") return `google/${model.id}`;
	return model.id;
}

function acceptsFormat(model: Model<Api>, clip: Clip) {
	// Chat endpoints differ. Some reject every format except WAV and MP3.
	return wireOf(model) !== "chat" || catalogId(model).startsWith("google/") || ["wav", "mp3"].includes(clip.format);
}

function audioPart(wire: Wire, clip: Clip, bytes: Buffer) {
	const data = bytes.toString("base64");
	const mimeType = MIME[clip.format];
	switch (wire) {
		case "responses": return { type: "input_audio", audio_url: `data:${mimeType};base64,${data}` };
		case "chat": return { type: "input_audio", input_audio: { data, format: clip.format } };
		case "google": return { inlineData: { mimeType, data } };
		case "acp": return { type: "audio", mimeType, data };
	}
}

function textPart(wire: Wire | undefined, text: string) {
	return wire === "google" ? { text } : { type: wire === "responses" ? "input_text" : "text", text };
}

// The provider payload is opaque to Pi. Only touch user content, never instructions or tool results.
function userItems(payload: any, wire: Wire): any[] {
	if (wire === "acp") return Array.isArray(payload?.prompt) ? [payload] : [];
	const items = wire === "responses" ? payload?.input : wire === "google" ? payload?.contents : payload?.messages;
	return Array.isArray(items) ? items.filter(item => item?.role === "user") : [];
}

function contentKey(wire?: Wire) {
	return wire === "acp" ? "prompt" : wire === "google" ? "parts" : "content";
}

function append(item: any, wire: Wire | undefined, part: unknown) {
	const key = contentKey(wire);
	const content = item[key];
	item[key] = [...(typeof content === "string" ? [textPart(wire, content)] : content), part];
}

// Pi 1.10 does not list audio input. Cache only the public catalog, not credentials or requests.
async function catalog(options: Options): Promise<Set<string>> {
	const file = join(options.dir, "audio-models.json");
	let ids: string[] = [];
	try {
		const saved = JSON.parse(await readFile(file, "utf8"));
		if (Array.isArray(saved.ids)) {
			ids = saved.ids;
			if (Date.now() - saved.time < 7 * 86400_000) return new Set(ids);
		}
	} catch { /* First run or invalid cache. */ }
	try {
		const response = await (options.fetch ?? fetch)("https://openrouter.ai/api/v1/models", { signal: AbortSignal.timeout(8000) });
		if (!response.ok) return new Set(ids);
		const models = (await response.json() as { data: { id: string; architecture?: { input_modalities?: string[] } }[] }).data;
		ids = models.filter(m => m.architecture?.input_modalities?.includes("audio")).map(m => m.id);
		await mkdir(options.dir, { recursive: true });
		await writeFile(file, JSON.stringify({ time: Date.now(), ids }));
	} catch { /* Offline: use the last catalog. */ }
	return new Set(ids);
}

export function registerAudioInput(pi: ExtensionAPI, options: Options) {
	const clips = new Map<string, Clip>();
	const shutdown = new AbortController();
	pi.on("session_shutdown", () => shutdown.abort());
	const transcripts = new Map<string, string>();
	const failed = new Set<string>();
	const rejected = new Set<string>();
	let nativeRequest: string | undefined;
	let models: Promise<Set<string>> | undefined;

	pi.on("session_start", (_, ctx) => {
		for (const entry of ctx.sessionManager.getEntries()) {
			if (entry.type !== "custom" || entry.customType !== ENTRY) continue;
			const clip = entry.data as Clip;
			if (typeof clip?.path !== "string" || !isAbsolute(clip.path) || !/^[a-f0-9]{64}$/.test(clip.hash)) continue;
			if (Object.hasOwn(MIME, clip.format) && extname(clip.path).toLowerCase() === `.${clip.format}`) clips.set(label(clip), clip);
		}
	});

	pi.on("input", async (event, ctx) => {
		let text = "";
		let cursor = 0;
		const pending: Clip[] = [];
		for (const ref of attachments(event.text)) {
			const path = audioPath(ctx, ref.path);
			try {
				// WebM can contain a screen recording. Never send that whole file as microphone audio.
				if (/\.webm$/i.test(path)) {
					if (/^[\\/]{2}/.test(path)) throw new Error("Select a local file.");
					const { stdout } = await promisify(execFile)("ffprobe", ["-v", "error", "-protocol_whitelist", "file",
						"-format_whitelist", "matroska,webm", "-select_streams", "V", "-show_entries", "stream=index", "-of", "csv=p=0", path],
					{ cwd: ctx.cwd, windowsHide: true, timeout: 10000 });
					if (stdout.trim()) continue;
				}
				const { hash } = await load(path);
				const clip = { path, hash, format: extname(path).slice(1).toLowerCase() as Clip["format"] };
				pending.push(clip);
				text += event.text.slice(cursor, ref.start) + label(clip);
				cursor = ref.start + ref.token.length;
			} catch (error) {
				// Prose that ends in an audio filename is not an explicit attachment.
				if (!ref.token.startsWith("@") && !isAbsolute(ref.path) && /\s/.test(ref.path)) continue;
				ctx.ui.notify(`Audio: ${error instanceof Error ? error.message : error}`, "error");
				// Companion has already received a delivery receipt. Keep the text and any readable clips.
				if (event.source === "extension") {
					text += event.text.slice(cursor, ref.start) + `[Audio unavailable: ${basename(path)}]`;
					cursor = ref.start + ref.token.length;
					continue;
				}
				if (event.source === "interactive" && ctx.hasUI && ctx.ui.getEditorText() !== event.text) appendDraft(ctx, event.text);
				return { action: "handled" };
			}
		}
		if (!cursor) return;
		for (const clip of pending) {
			failed.delete(label(clip));
			clips.set(label(clip), clip);
			pi.appendEntry(ENTRY, clip);
		}
		return { action: "transform", text: text + event.text.slice(cursor), images: event.images };
	});

	async function accepts(model: Model<Api>, clip: Clip) {
		const wire = wireOf(model);
		if (!wire || wire === "acp" || !acceptsFormat(model, clip)) return false;
		if ((model.input as string[] | undefined)?.includes("audio")) return true;
		return (await (models ??= catalog(options))).has(catalogId(model));
	}

	async function readOriginal(clip: Clip) {
		const { bytes, hash } = await load(clip.path);
		if (hash !== clip.hash) throw new Error("The recording changed. Attach it again.");
		return bytes;
	}

	const folder = join(options.dir, "transcripts", "whisper-q4");
	async function cachedText(hash: string) {
		return transcripts.get(hash) ?? await readFile(join(folder, `${hash}.txt`), "utf8").catch(() => undefined);
	}

	async function transcribe(ctx: ExtensionContext, hash: string, bytes: () => Promise<Buffer>, signal?: AbortSignal) {
		const cached = await cachedText(hash);
		if (cached) return cached;
		const cancel = signal ? AbortSignal.any([signal, shutdown.signal]) : shutdown.signal;
		if (ctx.hasUI) ctx.ui.setStatus(ENTRY, "Transcribing locally…");
		try {
			const text = await (options.transcribe ?? whisper)(options.dir, ctx.cwd, await bytes(), cancel);
			transcripts.set(hash, text);
			try {
				await mkdir(folder, { recursive: true, mode: 0o700 });
				await writeFile(join(folder, `${hash}.txt`), text, { mode: 0o600 });
			} catch { /* The transcript is still available in this session. */ }
			return text;
		} finally {
			if (ctx.hasUI) ctx.ui.setStatus(ENTRY, undefined);
		}
	}

	async function transcribeFile(ctx: ExtensionContext, path: string, signal?: AbortSignal) {
		const { hash, bytes } = await load(audioPath(ctx, path));
		return transcribe(ctx, hash, async () => bytes, signal);
	}

	pi.registerTool({
		name: "transcribe",
		label: "Transcribe",
		description: "Transcribe speech in a local audio file with Whisper. Audio attachments already include audio or a transcript. Do not transcribe them again unless the user asks. This tool cannot identify music or sounds.",
		parameters: Type.Object({ path: Type.String({ description: "Local WAV, MP3, M4A, OGG or WebM file (up to 15 MiB)." }) }),
		executionMode: "sequential",
		async execute(_id, { path }, signal, _update, ctx) {
			return { content: [{ type: "text", text: await transcribeFile(ctx, path, signal) }], details: {} };
		},
	});

	pi.registerCommand("transcribe", {
		description: "Replace audio attachments with editable text, or transcribe a file or the last recording",
		async handler(args, ctx) {
			// Pi clears the submitted command before running it. Its arguments can be a whole draft.
			const draft = ctx.ui.getEditorText();
			const source = args.trim() || draft || options.lastRecording?.() || "";
			const refs = attachments(source);
			try {
				if (!refs.length) throw new Error("Use /transcribe followed by an audio file or a draft with @attachments.");
				let text = "";
				let cursor = 0;
				for (const ref of refs) {
					text += source.slice(cursor, ref.start) + await transcribeFile(ctx, ref.path);
					cursor = ref.start + ref.token.length;
				}
				if (shutdown.signal.aborted) return;
				text += source.slice(cursor);
				if (!args.trim() && ctx.ui.getEditorText() === draft) ctx.ui.setEditorText(text);
				else appendDraft(ctx, text);
			} catch (error) {
				if (shutdown.signal.aborted) return;
				if (args.trim()) appendDraft(ctx, `/transcribe ${args}`);
				ctx.ui.notify(String(error), "error");
			}
		},
	});

	async function attach(ctx: ExtensionContext, item: any, wire?: Wire, supportsAudio?: boolean) {
		const content = item[contentKey(wire)];
		const text: string = Array.isArray(content) ? content.map(part => part?.text).join("\n") : content;
		if (typeof text !== "string" || !text.includes("[Audio: ")) return;
		for (const marker of new Set(text.match(/\[Audio: [^\r\n]*? #[a-f0-9]{12}\]/g))) {
			const clip = clips.get(marker);
			if (!clip) continue;
			let block: string;
			try {
				const key = `${ctx.model!.provider}/${ctx.model!.id}`;
				if (wire && !rejected.has(key) && (wire === "acp" ? supportsAudio : await accepts(ctx.model!, clip))) {
					try {
						append(item, wire, audioPart(wire, clip, await readOriginal(clip)));
						nativeRequest = key;
					} catch (error) {
						const cached = await cachedText(clip.hash);
						if (!cached) throw error;
						append(item, wire, textPart(wire, `[Transcript of ${basename(clip.path)}]\n${cached}`));
					}
					continue;
				}
				if (failed.has(marker)) {
					block = `[Audio unavailable: ${basename(clip.path)}]`;
				} else {
					const text = await transcribe(ctx, clip.hash, () => readOriginal(clip), ctx.signal);
					block = `[Transcript of ${basename(clip.path)}]\n${text}`;
				}
			} catch (error) {
				block = `[Audio unavailable: ${basename(clip.path)}]`;
				if (!failed.has(marker) && !ctx.signal?.aborted) {
					failed.add(marker);
					ctx.ui.notify(`${block} ${error instanceof Error ? error.message : error}`, "warning");
				}
			}
			if (!wire && typeof item.content === "string") item.content += `\n\n${block}`;
			else append(item, wire, textPart(wire, block));
		}
	}

	// Bridges without an audio payload, including Claude, need text before serialization.
	pi.on("context", async (event, ctx) => {
		if (!clips.size || !ctx.model || wireOf(ctx.model)) return;
		for (const message of event.messages) if (message.role === "user") await attach(ctx, message);
		return { messages: event.messages };
	});

	pi.on("before_provider_request", async (event, ctx) => {
		nativeRequest = undefined;
		if (!clips.size || !ctx.model) return;
		const wire = wireOf(ctx.model);
		const payload = event.payload as { model?: string; supportsAudio?: boolean };
		if (!wire || (wire !== "acp" && payload?.model !== ctx.model.id)) return;
		for (const item of userItems(payload, wire)) await attach(ctx, item, wire, payload.supportsAudio);
		return payload;
	});

	// Do not retry a paid turn. Change only later requests to the model that refused the audio.
	pi.on("message_end", ({ message }, ctx) => {
		if (message.role !== "assistant" || nativeRequest !== `${message.provider}/${message.model}`) return;
		const key = nativeRequest;
		nativeRequest = undefined;
		const error = message.errorMessage ?? "";
		if (message.stopReason !== "error" || !/audio/i.test(error) || !/invalid|unsupported|not support|not allowed|unknown|only accepts|unrecognized/i.test(error)) return;
		rejected.add(key);
		ctx.ui.notify("The model refused audio. Retry to use a local transcript instead.", "warning");
	});
}
