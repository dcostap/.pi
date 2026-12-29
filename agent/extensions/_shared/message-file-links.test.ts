import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { AssistantMessageComponent, initTheme } from "@earendil-works/pi-coding-agent";
import { resetCapabilitiesCache, setCapabilities, stripTerminalSequences } from "@earendil-works/pi-tui";
import messageFileLinks from "../message-file-links.ts";

let root: string;
let cwd: string;
let transform: (markdown: string, context: object) => string;
const live = { messageType: "assistant", isStreaming: false };
const url = (...parts: string[]) => pathToFileURL(join(...parts)).href;

function load() {
	const handlers = new Map<string, Function>();
	let transformer: typeof transform;
	messageFileLinks({
		on: (name: string, handler: Function) => handlers.set(name, handler),
		registerMarkdownTransformer: (fn: typeof transform) => { transformer = fn; },
	} as never);
	return { transform: transformer!, start: (ctx: object) => handlers.get("session_start")!({}, ctx) };
}

beforeAll(() => {
	initTheme("dark");
	root = mkdtempSync(join(tmpdir(), "message-links-"));
	cwd = join(root, "garden");
	mkdirSync(join(cwd, "src"), { recursive: true });
	mkdirSync(join(root, "garden-worktree"));
	writeFileSync(join(cwd, "AGENTS.md"), "");
	writeFileSync(join(cwd, "src", "rose_bed_1.ts"), "");
	writeFileSync(join(cwd, "src", "day rain (1).png"), "");
	writeFileSync(join(root, "garden-worktree", "demo.mp4"), "");
	const extension = load();
	transform = extension.transform;
	extension.start({ cwd });
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => setCapabilities({ images: null, trueColor: true, hyperlinks: true }));
afterEach(() => resetCapabilitiesCache());

test("links existing paths in prose and in inline code", () => {
	const video = join(root, "garden-worktree", "demo.mp4");
	const target = url(root, "garden-worktree", "demo.mp4");
	expect(transform(`Open ${video}. Or \`${video}\`, **${video}**`, live))
		.toBe(`Open [${video}](${target}). Or [\`${video}\`](${target}), **[${video}](${target})**`);
	expect(transform("the two `AGENTS.md` additions", live)).toBe(`the two [\`AGENTS.md\`](${url(cwd, "AGENTS.md")}) additions`);
	expect(transform("`src/day rain (1).png`", live))
		.toBe(`[\`src/day rain (1).png\`](${url(cwd, "src", "day rain (1).png").replace("(", "%28").replace(")", "%29")})`);
});

test("keeps the line or range that a path names", () => {
	const file = url(cwd, "src", "rose_bed_1.ts");
	expect(transform("src/rose_bed_1.ts:42:7", live)).toBe(`[src/rose_bed_1.ts:42:7](${file}#L42)`);
	expect(transform("`src/rose_bed_1.ts:3-9`", live)).toBe(`[\`src/rose_bed_1.ts:3-9\`](${file}#L3-L9)`);
});

test("leaves other text as it is", () => {
	for (const text of [
		"missing.md, and/or, src, A / B, . and ..",
		"[notes](AGENTS.md) and ![x](AGENTS.md) and https://example.com/AGENTS.md",
		"```\nAGENTS.md\n```",
		"- item\n  ~~~~\n  AGENTS.md\n  ~~~\n  AGENTS.md\n  ~~~~",
		"Code:\n\n    AGENTS.md\n    AGENTS.md",
		"[notes]: AGENTS.md",
		"\\\\server\\share\\AGENTS.md",
	]) expect(transform(text, live)).toBe(text);
});

test("links after a closed fence and in nested lists", () => {
	const link = `[AGENTS.md](${url(cwd, "AGENTS.md")})`;
	expect(transform("```\nx\n```\nAGENTS.md", live)).toBe(`\`\`\`\nx\n\`\`\`\n${link}`);
	expect(transform("- a\n\n    - AGENTS.md", live)).toBe(`- a\n\n    - ${link}`);
});

test("waits for the end of the stream, and needs a terminal with links", () => {
	expect(transform("AGENTS.md", { ...live, isStreaming: true })).toBe("AGENTS.md");
	setCapabilities({ images: null, trueColor: true, hyperlinks: false });
	expect(transform("AGENTS.md", live)).toBe("AGENTS.md");
});

test("Pi shows the same text, with the link", () => {
	const video = join(root, "garden-worktree", "demo.mp4");
	const message = { role: "assistant", content: [{ type: "text", text: `Video: \`${video}\` and ${video}` }] };
	const lines = (transformers: unknown[]) =>
		new AssistantMessageComponent(message as never, false, undefined, undefined, 1, transformers as never).render(400).join("\n");
	const linked = lines([transform]);
	expect(linked.split(`\x1b]8;;${url(root, "garden-worktree", "demo.mp4")}`).length).toBe(3);
	expect(stripTerminalSequences(linked)).toBe(stripTerminalSequences(lines([])));
});

test("draws a resumed session again when Pi drew it before the session started", () => {
	const extension = load();
	const message = { role: "assistant", content: [{ type: "text", text: "AGENTS.md" }] };
	const component = new AssistantMessageComponent(message as never, false, undefined, undefined, 1, [extension.transform] as never);
	const link = `\x1b]8;;${url(cwd, "AGENTS.md")}`;
	expect(component.render(80).join("\n")).not.toContain(link);
	const tui = { invalidate: () => component.invalidate(), requestRender() {} };
	extension.start({ cwd, mode: "tui", ui: { setWidget: (_key: string, widget?: Function) => widget?.(tui) } });
	expect(component.render(80).join("\n")).toContain(link);
});
