import { afterEach, expect, test } from "bun:test";
import { Container, Markdown, ScrollView, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import {
	AssistantMessageComponent, ToolExecutionComponent, UserMessageComponent, getMarkdownTheme, initTheme,
} from "@earendil-works/pi-coding-agent";
import { COPY_LABEL, installCodeBlockCopyButton } from "../_shared/code-block-copy-button.ts";
import install from "./index.ts";

initTheme("dark");

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function setup(mode = "fullscreen", input = (_data: string): unknown => undefined) {
	const chat = new Container();
	const document = new Container();
	document.addChild(new Container());
	document.addChild(new Container());
	document.addChild(chat);
	const tui = Object.assign(Object.create({ handleViewportInput: input }), {
		children: [document], mode, renders: 0, requestRender() { this.renders++; },
	});
	const viewport = new ScrollView(document, { follow: "end", primary: true });
	Object.defineProperty(tui, "isFollowingOutput", { get: () => viewport.isFollowingEnd });
	const renderViewport = () => {
		const lines = viewport.render(60).map((line) => stripTerminalSequences(line).trimEnd());
		viewport.updateLayout(lines.length, 24, () => tui.requestRender());
		return lines;
	};
	const handlers: Record<string, Function> = {};
	const shortcuts: Record<string, Function> = {};
	const notes: string[] = [];
	install({
		on: (name: string, fn: Function) => { handlers[name] = fn; },
		registerShortcut: (key: string, opts: { handler: Function }) => { shortcuts[key] = opts.handler; },
	} as never);
	handlers.session_start!({}, {
		mode: "tui",
		ui: {
			setWidget: (_key: string, factory?: Function) => factory?.(tui, {
				fg: (_c: string, t: string) => t,
				underline: (text: string) => `\x1b[4m${text}\x1b[24m`,
			}),
			notify: (text: string) => notes.push(text),
		},
	});
	cleanups.push(() => handlers.session_shutdown!());
	return { chat, tui, shortcuts, notes, handlers, viewport, renderViewport };
}

function user(chat: Container, text: string) {
	chat.addChild(new UserMessageComponent(text, getMarkdownTheme()));
}
function assistant(chat: Container, content: unknown[], stopReason: string, streaming = false, onEnd?: Function) {
	const message = { role: "assistant", content, stopReason };
	const component = new AssistantMessageComponent(undefined, false, getMarkdownTheme());
	if (!streaming) onEnd?.({ message });
	component.updateContent(message as never, streaming);
	chat.addChild(component);
	return component;
}
function tool(chat: Container, tui: unknown, id: string, path: string) {
	const component = new ToolExecutionComponent("read", id, { path }, {}, undefined, tui as never, "C:/x");
	component.updateResult({ content: [{ type: "text", text: `contents of ${path}` }], isError: false } as never);
	chat.addChild(component);
}
const lines = (chat: Container) => chat.render(60).map((line) => stripTerminalSequences(line).trimEnd());
const mouse = (chat: Container, y: number, type = "move", x = 2, width = 60, button = "left") => chat.handleMouse({
	type, button, x, y, screenX: x, screenY: y, width, height: 999,
	shift: false, alt: false, ctrl: false,
} as never);
const click = (chat: Container, y: number, x?: number) => mouse(chat, y, "click", x);

function finishedTurn(chat: Container, tui: unknown) {
	user(chat, "fix the bug");
	assistant(chat, [
		{ type: "thinking", thinking: "I should look around" },
		{ type: "text", text: "Let me check the token code" },
		{ type: "toolCall", id: "t1", name: "read", arguments: { path: "a.ts" } },
		{ type: "toolCall", id: "t2", name: "read", arguments: { path: "b.ts" } },
	], "toolUse");
	tool(chat, tui, "t1", "a.ts");
	tool(chat, tui, "t2", "b.ts");
	assistant(chat, [
		{ type: "thinking", thinking: "Found it" },
		{ type: "text", text: "Fixed. The token expired early." },
	], "stop");
}

function longRunningTurn(chat: Container, tui: unknown) {
	user(chat, "synthetic task");
	for (let i = 0; i < 30; i++) tool(chat, tui, `pending-${i}`, `pending-${i}.txt`);
	const message = [{ type: "text", text: "Synthetic final answer." }];
	const answer = assistant(chat, message, "stop", true);
	return () => answer.updateContent({ role: "assistant", content: message, stopReason: "stop" } as never, false);
}

function history(chat: Container) {
	chat.addChild({
		render: () => Array.from({ length: 100 }, (_, i) => `Earlier history row ${i}`),
		invalidate() {},
	});
}

test("defers new folds while scrolled up, then folds on return to the bottom", () => {
	const { chat, tui, viewport, renderViewport } = setup();
	history(chat);
	const finish = longRunningTurn(chat, tui);
	renderViewport();
	viewport.scrollBy(-10);
	const before = renderViewport();
	const top = viewport.scrollTop;
	expect(viewport.isFollowingEnd).toBe(false);

	finish();
	for (let i = 0; i < 3; i++) {
		const after = renderViewport();
		expect(after).toEqual(before);
		expect(viewport.scrollTop).toBe(top);
		expect(viewport.isFollowingEnd).toBe(false);
	}

	viewport.scrollToEnd();
	const folded = renderViewport();
	expect(folded.join("\n")).toContain("▸ 30 steps");
	expect(folded.join("\n")).not.toContain("contents of pending-0.txt");
	expect(viewport.scrollTop).toBe(folded.length - viewport.viewportHeight);
	expect(viewport.isFollowingEnd).toBe(true);

	viewport.scrollBy(-10);
	expect(renderViewport()).toEqual(folded);
	const row = folded.findIndex((line) => line.includes("▸ 30 steps"));
	click(chat, row);
	expect(renderViewport().join("\n")).toContain("contents of pending-0.txt");
	click(chat, row);
	expect(renderViewport()).toEqual(folded);
});

test("keeps existing folds while several new turns wait for the bottom", () => {
	const { chat, tui, viewport, renderViewport } = setup();
	history(chat);
	finishedTurn(chat, tui);
	renderViewport();
	viewport.scrollTo(20);
	for (let i = 0; i < 2; i++) {
		const finish = longRunningTurn(chat, tui);
		renderViewport();
		finish();
		const output = renderViewport().join("\n");
		expect(output).not.toContain("contents of a.ts");
		expect(output).toContain("contents of pending-0.txt");
		expect(viewport.scrollTop).toBe(20);
		expect(viewport.isFollowingEnd).toBe(false);
	}
	viewport.scrollToEnd();
	const folded = renderViewport();
	expect(folded.filter((line) => line.includes("▸ 30 steps"))).toHaveLength(2);
	expect(folded.join("\n")).not.toContain("contents of pending-0.txt");
});

test("folds immediately when the viewport follows output", () => {
	const { chat, tui, viewport, renderViewport } = setup();
	history(chat);
	const finish = longRunningTurn(chat, tui);
	const before = renderViewport();
	expect(viewport.isFollowingEnd).toBe(true);
	finish();
	const after = renderViewport();
	expect(after.length).toBeLessThan(before.length);
	expect(after.join("\n")).toContain("▸ 30 steps");
	expect(viewport.scrollTop).toBe(after.length - viewport.viewportHeight);
	expect(viewport.isFollowingEnd).toBe(true);
});

test("folds steps between texts of a finished turn and toggles on click", () => {
	const { chat, tui, notes } = setup();
	expect(notes).toEqual([]);
	finishedTurn(chat, tui);
	const folded = lines(chat);
	const text = folded.join("\n");
	expect(text).toContain("fix the bug");
	expect(text).toContain("Let me check the token code");
	expect(text).toContain("Fixed. The token expired early.");
	expect(text).not.toContain("contents of a.ts");
	expect(text).not.toContain("I should look around");
	expect(text).not.toContain("Found it");
	expect(folded.filter((line) => line.includes("▸ 1 step")).length).toBe(1);
	expect(folded.filter((line) => line.includes("▸ 3 steps")).length).toBe(1);

	const row = folded.findIndex((line) => line.includes("▸ 3 steps"));
	click(chat, row);
	const open = lines(chat);
	expect(open[row]).toContain("▾ 3 steps");
	expect(open.join("\n")).toContain("contents of a.ts");
	expect(open.join("\n")).toContain("Found it");
	expect(open.join("\n")).not.toContain("I should look around");

	const tail = open.findIndex((line) => line.includes("▴ Collapse steps"));
	expect(tail).toBeGreaterThan(open.findIndex((line) => line.includes("Found it")));
	click(chat, tail);
	expect(lines(chat)).toEqual(folded);

	const thinkingRow = folded.findIndex((line) => line.includes("▸ 1 step"));
	click(chat, thinkingRow);
	expect(lines(chat).join("\n")).toContain("I should look around");
});

test("clicks reach the answer below folded steps", async () => {
	const { chat, tui } = setup();
	const copied: string[] = [];
	const restore = installCodeBlockCopyButton(Markdown, (text) => { copied.push(text); }, () => {})!;
	cleanups.push(restore);
	user(chat, "run it");
	assistant(chat, [{ type: "toolCall", id: "t1", name: "read", arguments: { path: "a.ts" } }], "toolUse");
	tool(chat, tui, "t1", "a.ts");
	assistant(chat, [{ type: "text", text: "Run this:\n\n```sql\nSELECT 1;\n```" }], "stop");
	const folded = lines(chat);
	expect(folded.join("\n")).toContain("▸ 1 step");
	const row = folded.findIndex((line) => line.includes(COPY_LABEL));
	click(chat, row, folded[row]!.indexOf(COPY_LABEL));
	await Promise.resolve();
	expect(copied).toEqual(["SELECT 1;"]);
});

test("hover underlines only its summary and stays on the same step after renders and clicks", () => {
	const { chat, tui } = setup();
	finishedTurn(chat, tui);
	const folded = lines(chat);
	const first = folded.findIndex((line) => line.includes("▸ 1 step"));
	const second = folded.findIndex((line) => line.includes("▸ 3 steps"));
	mouse(chat, first);
	expect(chat.render(60)[first]).toContain("\x1b[4m▸ 1 step\x1b[24m");
	expect(chat.render(60)[second]).not.toContain("\x1b[4m");
	const renders = tui.renders;
	mouse(chat, first, "move", 3);
	expect(tui.renders).toBe(renders);
	mouse(chat, second);
	expect(chat.render(60)[first]).not.toContain("\x1b[4m");
	expect(chat.render(60)[second]).toContain("\x1b[4m▸ 3 steps\x1b[24m");
	expect(mouse(chat, second, "press")?.handled).toBe(true);
	expect(lines(chat)).toEqual(folded);
	click(chat, second);
	expect(chat.render(60)[second]).toContain("\x1b[4m▾ 3 steps\x1b[24m");
	click(chat, second);
	expect(chat.render(60)[second]).toContain("\x1b[4m▸ 3 steps\x1b[24m");
});

test("padding, blank rows, and space after a summary do not hover or toggle", () => {
	const { chat, tui } = setup();
	finishedTurn(chat, tui);
	const folded = lines(chat);
	const row = folded.findIndex((line) => line.includes("▸ 3 steps"));
	for (const [x, y] of [[0, row], [20, row], [2, row - 1]]) {
		mouse(chat, row);
		chat.render(60);
		mouse(chat, y!, "move", x!);
		expect(chat.render(60)[row]).not.toContain("\x1b[4m");
		expect(mouse(chat, y!, "click", x!)).toBeUndefined();
		expect(lines(chat)).toEqual(folded);
	}
	expect(mouse(chat, row, "click", 2, 60, "right")).toBeUndefined();
});

test("viewport input clears hover outside summaries, on scroll, and on focus loss", () => {
	let dispatch = (_data: string) => {};
	const originalInput = (data: string) => { dispatch(data); return { consume: true }; };
	const { chat, tui, handlers } = setup("fullscreen", originalInput);
	finishedTurn(chat, tui);
	const row = lines(chat).findIndex((line) => line.includes("▸ 3 steps"));
	for (const data of ["outside", "wheel", "\x1b[O", "page-up"]) {
		dispatch = () => { mouse(chat, row); };
		expect(tui.handleViewportInput("move")).toEqual({ consume: true });
		expect(chat.render(60)[row]).toContain("\x1b[4m");
		dispatch = data === "wheel" ? () => { mouse(chat, row, "wheel"); } : () => {};
		tui.handleViewportInput(data);
		expect(chat.render(60)[row]).not.toContain("\x1b[4m");
	}
	handlers.session_shutdown!();
	expect(Object.hasOwn(tui, "handleViewportInput")).toBe(false);
	expect(tui.handleViewportInput).toBe(originalInput);
});

test("hover stays within narrow widths", () => {
	const { chat, tui } = setup();
	finishedTurn(chat, tui);
	const row = lines(chat).findIndex((line) => line.includes("▸ 3 steps"));
	mouse(chat, row);
	expect(chat.render(60)[row]).toContain("\x1b[4m");
	for (const width of [1, 5, 10]) {
		const summaries = chat.render(width).filter((line) => line.includes("\x1b[4m"));
		expect(summaries.every((line) => visibleWidth(line) <= width)).toBe(true);
	}
});

test("keeps cancelled, failed, and running turns open", () => {
	for (const [stopReason, streaming] of [["aborted", false], ["error", false], ["stop", true], ["toolUse", false]] as const) {
		const { chat, tui } = setup();
		user(chat, "do it");
		assistant(chat, [
			{ type: "thinking", thinking: "plan" },
			{ type: "text", text: "Working" },
			{ type: "toolCall", id: "t1", name: "read", arguments: { path: "a.ts" } },
		], "toolUse");
		tool(chat, tui, "t1", "a.ts");
		assistant(chat, [{ type: "text", text: "partial" }], stopReason, streaming);
		const text = lines(chat).join("\n");
		expect(text).toContain("contents of a.ts");
		expect(text).toContain("plan");
		expect(text).not.toContain("step");
	}
});

function toolBatch(chat: Container, tui: unknown, path: string, onEnd?: Function) {
	assistant(chat, [
		{ type: "thinking", thinking: `Inspect ${path}` },
		{ type: "toolCall", id: path, name: "read", arguments: { path } },
	], "toolUse", false, onEnd);
	tool(chat, tui, path, path);
}

test("each delivered steer folds only the steps before it", () => {
	const { chat, tui, handlers } = setup();
	const steer = (text: string) => {
		handlers.message_start!({ message: { role: "user" } });
		user(chat, text);
	};
	handlers.agent_start!();
	user(chat, "start the task");
	toolBatch(chat, tui, "before.txt", handlers.message_end);
	expect(lines(chat).join("\n")).toContain("contents of before.txt");
	steer("first steer");
	toolBatch(chat, tui, "middle.txt", handlers.message_end);
	expect(lines(chat).join("\n")).not.toContain("contents of before.txt");
	expect(lines(chat).join("\n")).toContain("contents of middle.txt");
	steer("second steer");
	steer("one more detail");
	toolBatch(chat, tui, "after.txt", handlers.message_end);
	assistant(chat, [{ type: "text", text: "Final answer." }], "stop", false, handlers.message_end);

	const open = lines(chat).join("\n");
	expect(open.match(/▸ 2 steps/g)).toHaveLength(2);
	expect(open).toContain("contents of after.txt");

	// A low-level end can lead to another run, not idle.
	handlers.agent_end!({ messages: [] });
	handlers.agent_start!();
	expect(lines(chat).join("\n")).toBe(open);
	const renders = tui.renders;
	handlers.agent_settled!({ aborted: false });
	expect(tui.renders).toBeGreaterThan(renders);
	const folded = lines(chat).join("\n");
	expect(folded.match(/▸ 2 steps/g)).toHaveLength(3);
	expect(folded).toMatch(/▸ 2 steps[\s\S]*first steer[\s\S]*▸ 2 steps[\s\S]*second steer[\s\S]*one more detail[\s\S]*▸ 2 steps[\s\S]*Final answer\./);
	expect(folded).not.toContain("contents of");
});

test("the next prompt cannot fold an aborted run with no final assistant message", () => {
	const { chat, tui, handlers } = setup();
	handlers.agent_start!();
	user(chat, "start the task");
	toolBatch(chat, tui, "cancelled.txt", handlers.message_end);
	handlers.agent_settled!({ aborted: true });

	handlers.agent_start!();
	user(chat, "new task");
	toolBatch(chat, tui, "new.txt", handlers.message_end);
	assistant(chat, [{ type: "text", text: "New task complete." }], "stop", false, handlers.message_end);
	handlers.agent_settled!({ aborted: false });
	const text = lines(chat).join("\n");
	expect(text).toContain("contents of cancelled.txt");
	expect(text).not.toContain("contents of new.txt");
	expect(text).toContain("▸ 2 steps");
});

test("replayed transcripts fold across steering, but not past an aborted assistant response", () => {
	const { chat, tui } = setup();
	user(chat, "cancelled task");
	toolBatch(chat, tui, "cancelled.txt");
	assistant(chat, [{ type: "text", text: "Interrupted." }], "aborted");
	user(chat, "new task");
	toolBatch(chat, tui, "before.txt");
	user(chat, "successful steer");
	toolBatch(chat, tui, "after.txt");
	assistant(chat, [{ type: "text", text: "Final answer." }], "stop");

	const text = lines(chat).join("\n");
	expect(text).toContain("contents of cancelled.txt");
	expect(text).not.toContain("contents of before.txt");
	expect(text).not.toContain("contents of after.txt");
	expect(text).toMatch(/▸ 2 steps[\s\S]*successful steer[\s\S]*▸ 2 steps[\s\S]*Final answer\./);
});

test("a finished answer without text folds", () => {
	const { chat, tui } = setup();
	user(chat, "do it");
	assistant(chat, [{ type: "toolCall", id: "t1", name: "read", arguments: { path: "a.ts" } }], "toolUse");
	tool(chat, tui, "t1", "a.ts");
	assistant(chat, [{ type: "thinking", thinking: "done" }], "stop");
	expect(lines(chat).join("\n")).toContain("▸ 2 steps");
});

test("a steer without a visible row and a tool-only settlement both close their segments", () => {
	const { chat, tui, handlers } = setup();
	handlers.agent_start!();
	toolBatch(chat, tui, "before.txt", handlers.message_end);
	handlers.message_start!({ message: { role: "user" } });
	toolBatch(chat, tui, "after.txt", handlers.message_end);
	const open = lines(chat).join("\n");
	expect(open).not.toContain("contents of before.txt");
	expect(open).toContain("contents of after.txt");
	handlers.agent_settled!({ aborted: false });
	expect(lines(chat).join("\n").match(/▸ 2 steps/g)).toHaveLength(2);
});

test("a length stop folds steps but keeps the truncation warning visible", () => {
	const { chat, tui } = setup();
	toolBatch(chat, tui, "truncated.txt");
	assistant(chat, [{ type: "text", text: "Partial answer" }], "length");
	const text = lines(chat).join("\n");
	expect(text).toContain("▸ 2 steps");
	expect(text).toContain("Partial answer");
	expect(text).toContain("Response was truncated");
});

test("an aborted follow-up does not reopen steps before a custom steer", () => {
	const { chat, tui, handlers } = setup();
	handlers.agent_start!();
	const messages: unknown[] = [];
	toolBatch(chat, tui, "done.txt", ({ message }: { message: object }) => {
		// Another extension returned a replacement. turn_end carries Pi's canonical object.
		handlers.message_end!({ message: { ...message } });
		handlers.turn_end!({ message });
		messages.push(message);
	});
	handlers.message_start!({ message: { role: "custom" } });
	toolBatch(chat, tui, "unfinished.txt", handlers.message_end);
	handlers.agent_end!({ messages });
	handlers.agent_settled!({ aborted: true });
	const text = lines(chat).join("\n");
	expect(text).not.toContain("contents of done.txt");
	expect(text).toContain("contents of unfinished.txt");
});

test("older finished turns fold while the newest turn runs", () => {
	const { chat, tui } = setup();
	finishedTurn(chat, tui);
	user(chat, "next");
	assistant(chat, [{ type: "toolCall", id: "t9", name: "read", arguments: { path: "z.ts" } }], "toolUse");
	tool(chat, tui, "t9", "z.ts");
	const text = lines(chat).join("\n");
	expect(text).not.toContain("contents of a.ts");
	expect(text).toContain("contents of z.ts");
});

test("no folding shortcuts remain, regular mode never folds, shutdown restores", () => {
	const { chat, tui, shortcuts, handlers } = setup();
	finishedTurn(chat, tui);
	expect(shortcuts).toEqual({});
	expect(lines(chat).join("\n")).not.toContain("contents of a.ts");
	tui.mode = "regular";
	expect(lines(chat).join("\n")).toContain("contents of a.ts");
	tui.mode = "fullscreen";
	handlers.session_shutdown!();
	expect(lines(chat).join("\n")).toContain("contents of a.ts");
});
