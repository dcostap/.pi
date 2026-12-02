import { afterEach, expect, test } from "bun:test";
import { Container, stripTerminalSequences } from "@earendil-works/pi-tui";
import {
	AssistantMessageComponent, ToolExecutionComponent, UserMessageComponent, getMarkdownTheme, initTheme,
} from "@earendil-works/pi-coding-agent";
import { SPINNER_FRAMES } from "../_shared/spinner.ts";
import install from "./index.ts";

initTheme("dark");

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function setup(mode = "fullscreen") {
	const chat = new Container();
	const document = new Container();
	document.addChild(new Container());
	document.addChild(new Container());
	document.addChild(chat);
	const tui = Object.assign(Object.create({ handleViewportInput: () => undefined }), {
		children: [document], mode, renders: 0, requestRender() { this.renders++; },
	});
	const handlers: Record<string, Function> = {};
	install({ on: (name: string, fn: Function) => { handlers[name] = fn; } } as never);
	handlers.session_start!({}, {
		mode: "tui",
		ui: {
			setWidget: (_key: string, factory?: Function) => factory?.(tui, {
				fg: (_color: string, text: string) => text,
				bold: (text: string) => text,
				underline: (text: string) => `\x1b[4m${text}\x1b[24m`,
			}),
			notify: () => {},
		},
	});
	cleanups.push(() => handlers.session_shutdown!());
	return { chat, tui };
}

function user(chat: Container, text: string) {
	chat.addChild(new UserMessageComponent(text, getMarkdownTheme()));
}
function assistant(chat: Container, content: unknown[], streaming = false) {
	const component = new AssistantMessageComponent(undefined, false, getMarkdownTheme());
	component.updateContent({ role: "assistant", content, stopReason: "toolUse" } as never, streaming);
	chat.addChild(component);
	return component;
}
function tool(chat: Container, tui: unknown, name: string, args: object, result?: { isError: boolean }) {
	const component = new ToolExecutionComponent(name, `${name}-${chat.children.length}`, args, {}, undefined, tui as never, "C:/repo");
	if (result) component.updateResult({ content: [{ type: "text", text: `output of ${name}` }], ...result } as never);
	chat.addChild(component);
	return component;
}
const lines = (chat: Container) => chat.render(60).map((line) => stripTerminalSequences(line).trimEnd());
const click = (chat: Container, y: number) => {
	for (const type of ["press", "click"]) {
		chat.handleMouse({
			type, button: "left", x: 2, y, screenX: 2, screenY: y, width: 60, height: 999, shift: false, alt: false, ctrl: false,
		} as never);
	}
};
const ok = { isError: false };

test("groups consecutive calls to the same tool into one row", () => {
	const { chat, tui } = setup();
	user(chat, "look");
	assistant(chat, [{ type: "toolCall", id: "1", name: "read", arguments: {} }]);
	tool(chat, tui, "read", { path: "C:/repo/a.ts" }, ok);
	tool(chat, tui, "read", { path: "C:/repo/src/b.ts" }, ok);
	assistant(chat, [{ type: "toolCall", id: "2", name: "read", arguments: {} }]);
	tool(chat, tui, "read", { path: "D:/other/c.ts" }, ok);
	tool(chat, tui, "bash", { command: "npm test\n  --watch" }, ok);
	assistant(chat, [{ type: "text", text: "Done reading" }]);
	tool(chat, tui, "bash", { command: "ls" }, ok);
	tool(chat, tui, "custom", { count: 2, name: "first string" }, ok);
	tool(chat, tui, "empty", {}, ok);

	const rendered = lines(chat);
	expect(rendered.slice(-9)).toEqual([
		"",
		" ✓ read a.ts, src/b.ts, D:/other/c.ts",
		" ✓ bash npm test --watch",
		"",
		" Done reading",
		"",
		" ✓ bash ls",
		" ✓ custom first string",
		" ✓ empty",
	]);
	expect(rendered.join("\n")).not.toContain("output of");
});

test("a click on a row shows the standard rendering and a second click hides it", () => {
	const { chat, tui } = setup();
	tool(chat, tui, "read", { path: "a.ts" }, ok);
	tool(chat, tui, "read", { path: "b.ts" }, ok);
	tool(chat, tui, "bash", { command: "ls" }, ok);

	expect(lines(chat)).toEqual(["", " ✓ read a.ts, b.ts", " ✓ bash ls"]);
	click(chat, 1);
	const open = lines(chat);
	expect(open[1]).toBe(" ✓ read a.ts, b.ts");
	expect(open.filter((line) => line.includes("output of read"))).toHaveLength(2);
	// The row after an open row gets a blank line.
	expect(open.slice(-2)).toEqual(["", " ✓ bash ls"]);

	click(chat, 1);
	expect(lines(chat)).toEqual(["", " ✓ read a.ts, b.ts", " ✓ bash ls"]);
});

test("rows show a spinner while a call runs and a cross after an error", () => {
	const { chat, tui } = setup();
	tool(chat, tui, "read", { path: "a.ts" }, ok);
	tool(chat, tui, "read", { path: "b.ts" }, { isError: true });
	const running = tool(chat, tui, "bash", { command: "sleep 9" });

	const [, failed, active] = lines(chat);
	expect(failed).toBe(" ✗ read a.ts, b.ts");
	expect(SPINNER_FRAMES).toContain(active!.slice(1, 2));
	expect(active!.slice(2)).toBe(" bash sleep 9");

	running.updateResult({ content: [], isError: false } as never);
	expect(lines(chat)[2]).toBe(" ✓ bash sleep 9");
});

test("thinking shows while it streams and collapses once it ends", () => {
	const { chat } = setup();
	const message = assistant(chat, [{ type: "thinking", thinking: "Deep thought" }], true);
	expect(lines(chat).join("\n")).toContain("Deep thought");

	message.updateContent({
		role: "assistant", stopReason: "toolUse",
		content: [{ type: "thinking", thinking: "Deep thought" }, { type: "text", text: "Answer" }],
	} as never, true);
	let rendered = lines(chat).join("\n");
	expect(rendered).not.toContain("Deep thought");
	expect(rendered).toContain("Thinking...");

	// Pi's own click on the thinking label shows it again, and the extension leaves it open.
	click(chat, 1);
	rendered = lines(chat).join("\n");
	expect(rendered).toContain("Deep thought");
});

test("outside fullscreen mode Pi renders tool calls and thinking as usual", () => {
	const { chat, tui } = setup("inline");
	assistant(chat, [{ type: "thinking", thinking: "Deep thought" }, { type: "text", text: "Answer" }]);
	tool(chat, tui, "read", { path: "a.ts" }, ok);
	const rendered = lines(chat).join("\n");
	expect(rendered).toContain("Deep thought");
	expect(rendered).toContain("output of read");
});
