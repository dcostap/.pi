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

function setup(mode = "fullscreen", branch: object[] = []) {
	const chat = new Container();
	const document = new Container();
	document.addChild(new Container());
	document.addChild(new Container());
	document.addChild(chat);
	const tui = Object.assign(Object.create({ handleViewportInput(this: { dispatch?(): void }) { this.dispatch?.(); } }), {
		children: [document], mode, renders: 0, requestRender() { this.renders++; },
	});
	const theme = {
		fg: (_color: string, text: string) => text,
		bold: (text: string) => text,
		underline: (text: string) => `\x1b[4m${text}\x1b[24m`,
	};
	const handlers: Record<string, Function> = {};
	install({ on: (name: string, fn: Function) => { handlers[name] = fn; } } as never);
	handlers.session_start!({}, {
		mode: "tui",
		sessionManager: { getBranch: () => branch },
		ui: {
			setWidget: (_key: string, factory?: Function) => factory?.(tui, theme),
			notify: () => {},
		},
	});
	cleanups.push(() => handlers.session_shutdown!());
	return { chat, tui, theme, handlers };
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
function tool(chat: Container, tui: unknown, name: string, args: object, result?: { isError: boolean; details?: unknown }) {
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
	tool(chat, tui, "bash", { command: "npm   test" }, ok);
	assistant(chat, [{ type: "text", text: "Done reading" }]);
	tool(chat, tui, "bash", { command: "ls" }, ok);
	tool(chat, tui, "custom", { count: 2, name: "first string" }, ok);
	tool(chat, tui, "empty", {}, ok);

	const rendered = lines(chat);
	expect(rendered.slice(-9)).toEqual([
		"",
		" ✓ read a.ts, src/b.ts, D:/other/c.ts",
		" ✓ bash npm test",
		"",
		" Done reading",
		"",
		" ✓ bash ls",
		" ✓ custom first string",
		" ✓ empty",
	]);
	expect(rendered.join("\n")).not.toContain("output of");
});

test("a failed call does not join a row of calls that did not fail", () => {
	const { chat, tui } = setup();
	tool(chat, tui, "read", { path: "a.ts" }, ok);
	tool(chat, tui, "read", { path: "b.ts" }, { isError: true });
	tool(chat, tui, "read", { path: "c.ts" }, { isError: true });
	tool(chat, tui, "read", { path: "d.ts" }, ok);
	const pending = tool(chat, tui, "read", { path: "e.ts" });
	expect(lines(chat)).toEqual(["", " ✓ read a.ts", " ✗ read b.ts, c.ts", " · read d.ts, e.ts"]);
	pending.updateResult({ content: [], isError: true } as never);
	expect(lines(chat).slice(3)).toEqual([" ✓ read d.ts", " ✗ read e.ts"]);
});

test("Anvil sends show the recipient and message, one expandable row per send", () => {
	const { chat, tui } = setup();
	const name = "mcp__anvil__agent_send";
	const terminal = "850ed034b2580f242559a1aad3d0b877";
	const args = { project: "D:/repo", terminal, request_id: "release-1" };
	const first = tool(chat, tui, name, args);
	expect(lines(chat)[1]).toBe(" · send bubbly-eagle");
	first.updateArgs({ ...args, text: "Check\nthe release\tbuild." });
	first.updateResult({ content: [{ type: "text", text: "first receipt" }], ...ok });
	tool(chat, tui, name, { agent: "reviewer", text: "Ready?" }, ok);
	tool(chat, tui, name, { terminal, text: "Try again" }, { isError: true });
	expect(lines(chat)).toEqual([
		"",
		" ✓ send bubbly-eagle: Check the release build.",
		" ✓ send reviewer: Ready?",
		" ✗ send bubbly-eagle: Try again",
	]);
	click(chat, 1);
	const open = lines(chat).join("\n");
	expect(open).toContain("first receipt");
	expect(open).not.toContain(`output of ${name}`);
});

test("Anvil replies match the request's sender in saved and live messages, not the most recent sender", () => {
	const saved = { type: "custom_message", customType: "anvil-task", details: { requestId: "one", sender: { name: "ready-fox" } } };
	const { chat, tui, handlers } = setup("fullscreen", [saved]);
	handlers.message_start!({ message: { role: "custom", customType: "anvil-steering",
		details: { requestId: "two", sender: { name: "bubbly-eagle" } } } }, { mode: "tui" });
	tool(chat, tui, "anvil_reply", { request: "one", text: "Build passed." }, ok);
	tool(chat, tui, "anvil_reply", { request: "two", text: "Still testing." }, ok);
	tool(chat, tui, "anvil_reply", { request: "unknown", text: "Done." }, ok);
	expect(lines(chat)).toEqual(["", " ✓ reply ready-fox: Build passed.", " ✓ reply bubbly-eagle: Still testing.", " ✓ reply Done."]);
	handlers.session_tree!({}, { mode: "tui", sessionManager: { getBranch: () => [saved] } });
	expect(lines(chat)[2]).toBe(" ✓ reply Still testing.");
});

test("agent checks show the target and outcome without exposing routing IDs", () => {
	const { chat, tui } = setup();
	const args = { terminal: "850ed034b2580f242559a1aad3d0b877", task: "task-1" };
	const result = (data: object) => ({ content: [{ type: "text", text: JSON.stringify(data) }], ...ok });
	tool(chat, tui, "mcp__anvil__agent_read", args, result({ status: "completed", result: "Build\npassed" }));
	tool(chat, tui, "mcp__anvil__agent_wait", args, result({ status: "working", wait_timed_out: true }));
	tool(chat, tui, "mcp__anvil__agent_wait", args, result({ status: "failed", error: "Build failed" }));
	tool(chat, tui, "mcp__anvil__agent_read", args, ok);
	tool(chat, tui, "mcp__anvil__agent_transcript", { ...args, query: "release" }, ok);
	tool(chat, tui, "mcp__anvil__agent_interrupt", args, ok);
	expect(lines(chat)).toEqual([
		"",
		" ✓ status bubbly-eagle: completed · Build passed",
		" ! wait bubbly-eagle: working · wait timed out",
		" ✗ wait bubbly-eagle: failed · Build failed",
		" ✓ status bubbly-eagle",
		" ✓ transcript bubbly-eagle: release",
		" ✓ interrupt bubbly-eagle",
	]);
});

test("subagent sends keep the message alongside the selector", () => {
	const { chat, tui } = setup();
	tool(chat, tui, "subagent_send", { id: "sa-123", message: "Check\nlogs" }, ok);
	tool(chat, tui, "subagent_send", { ids: ["sa-1", "sa-2"], message: "Stop" }, ok);
	tool(chat, tui, "subagent_send", { batch_id: "batch-1", message: "Stop" }, {
		...ok, details: { deliveries: [{ ok: true }, { ok: false }] },
	});
	expect(lines(chat)).toEqual([
		"", " ✓ subagent_send sa-123: Check logs", " ✓ subagent_send 2 agents: Stop", " ! subagent_send batch-1: 1/2 delivered · Stop",
	]);
});

test("Antigravity actions show as the pi tool that does the same job", () => {
	const { chat, tui } = setup();
	const agy = (args: object, result = ok) => tool(chat, tui, "agy_action", args, result);
	const shell = process.platform === "win32" ? "powershell" : "bash";
	agy({ tool: "run_command", title: "Get-ChildItem C:/repo | Select-Object Name", kind: "execute",
		input: { CommandLine: "Get-ChildItem C:/repo | Select-Object Name", WaitMsBeforeAsync: 5000, toolSummary: "List files" } });
	agy({ tool: "read_file", title: "File a.ts", kind: "read", input: { Path: "C:/repo/a.ts" }, paths: ["C:/repo/a.ts"] });
	agy({ tool: "manage_task", title: "Run manage_task", kind: "other", input: { Action: "status", TaskId: "t-1" } });
	agy({ tool: "read_file", title: "File src/b.ts", kind: "read", input: { Path: "C:/repo/src/b.ts", StartLine: 1, EndLine: 50 } });
	agy({ tool: "replace_file_content", title: "Edit a.ts", kind: "edit", paths: ["C:/repo/a.ts"],
		input: { TargetFile: "C:/repo/a.ts", ReplacementChunks: [{ TargetContent: "a\n", ReplacementContent: "b\nc\n" }] } });
	agy({ tool: "write_to_file", title: "Write c.ts", kind: "edit", input: { TargetFile: "C:/repo/c.ts", CodeContent: "x\ny\n" } });
	agy({ tool: "grep_search", title: "Search", kind: "search", input: { Query: "TODO", SearchPath: "C:/repo" } });
	agy({ tool: "search_web", kind: "search", input: { query: "release notes" } });
	agy({ tool: "edit_file", kind: "edit", input: { Path: "d.ts", Target: "a", Replacement: "" } });
	agy({ tool: "edit_file", kind: "edit", input: { Path: "e.ts", Edits: [{ Target: "a", Replacement: "b\nc" }] } });
	agy({ tool: "write_file", kind: "edit", input: { Path: "empty.ts", Content: "" } });
	agy({ tool: "manage_task", title: "Run manage_task", kind: "other", input: { Action: "kill", TaskId: "t-1" } });
	expect(lines(chat)).toEqual([
		"",
		` ✓ ${shell} List files`,
		`${" ".repeat(shell.length + 4)}Get-ChildItem C:/repo | Select-Object Name`,
		" ✓ read a.ts, src/b.ts",
		" ✓ edit a.ts +2 -1",
		" ✓ write c.ts (2 lines)",
		" ✓ grep TODO",
		" ✓ search_web release notes",
		" ✓ edit d.ts -1, e.ts +2 -1",
		" ✓ write empty.ts (0 lines)",
		" ✓ manage_task kill",
	]);
});

test("an Antigravity step list shows its progress and current step", () => {
	const { chat, tui } = setup();
	const steps = (input: object) => tool(chat, tui, "agy_action", { tool: "update_steps", title: "Run update_steps", kind: "other", input }, ok);
	steps({ steps: [{ status: "done", title: "Read code" }, { status: "in_progress", title: "Split\nfields" }, { status: "pending", title: "Test" }] });
	tool(chat, tui, "read", { path: "C:/repo/a.ts" }, ok);
	steps({ steps: [{ status: "done", title: "Read code" }, { status: "done", title: "Split fields" }, { status: "pending", title: "Test" }] });
	tool(chat, tui, "read", { path: "C:/repo/a.ts" }, ok);
	steps({ steps: [{ status: "done", title: "Read code" }] });
	expect(lines(chat)).toEqual([
		"",
		" ✓ steps 1/3 Split fields",
		" ✓ read a.ts",
		" ✓ steps 2/3 Test",
		" ✓ read a.ts",
		" ✓ steps 1/1 done",
	]);
});

test("a failed Antigravity status check shows", () => {
	const { chat, tui } = setup();
	tool(chat, tui, "agy_action", { tool: "manage_task", title: "Run manage_task", kind: "other", input: { Action: "status" } }, { isError: true });
	expect(lines(chat)).toEqual(["", " ✗ manage_task status"]);
});

test("bash rows show one line for each command part and do not group", () => {
	const { chat, tui } = setup();
	tool(chat, tui, "bash", { command: "cd C:/repo && rg -n x src | head -5; git status" }, ok);
	tool(chat, tui, "bash", { command: "a; b; c; d; e" }, ok);
	expect(lines(chat)).toEqual([
		"",
		" ✓ bash rg -n x src | head -5",
		"        git status",
		" ✓ bash a",
		"        b",
		"        c",
		"        d",
		"        e",
	]);
	// Each line of the row opens it.
	click(chat, 2);
	expect(lines(chat).join("\n")).toContain("output of bash");
});

test("bash handoffs show the interrupted or timed-out wait instead of a successful command", () => {
	const { chat, tui } = setup();
	const command = "python - <<'EOF'\nprint(1)\nEOF\nuv run compare.py";
	const bash = tool(chat, tui, "bash", { command });
	bash.markExecutionStarted();
	const background = { id: "bg-1", reason: "steer", timeoutSeconds: 480 };
	bash.updateResult({ content: [], ...ok, details: { background } });
	tool(chat, tui, "bash", { command: "bun test" }, { ...ok, details: { background: { ...background, reason: "timeout" } } });
	tool(chat, tui, "bash", { command: "false" }, { isError: true });
	expect(lines(chat)[1]).toEndWith(" — still running (wait interrupted)");
	expect(chat.render(100).map((line) => stripTerminalSequences(line).trimEnd())).toEqual([
		"",
		" ! bash python - <<'EOF' ⋯ 1 line — still running (wait interrupted)",
		"        uv run compare.py",
		" ! bash bun test — still running after 8m",
		" ✗ bash false",
	]);
});

test("background wait rows show the saved job title and outcome, not the wait arguments", () => {
	const { chat, tui } = setup();
	const args = { ids: ["bg-4"], timeout_seconds: 480 };
	tool(chat, tui, "bash_bg_wait", args, {
		...ok, details: { processes: [{ id: "bg-4", title: "Darner release build", status: "done", elapsedMs: 134_000 }] },
	});
	tool(chat, tui, "bash_bg_wait", args, {
		...ok, details: { processes: [{ id: "bg-4", title: "Release tests", status: "failed", exitCode: 2, elapsedMs: 3000 }] },
	});
	expect(lines(chat)).toEqual([
		"",
		" ✓ bash_bg_wait Darner release build — passed in 2m 14s",
		" ✗ bash_bg_wait Release tests — failed (exit 2) in 3s",
	]);
	const narrow = chat.render(36).map((line) => stripTerminalSequences(line).trimEnd());
	expect(narrow[1]).toEndWith("passed in 2m 14s");
});

test("background wait rows show live progress and do not mark a timeout as success", () => {
	const { chat, tui } = setup();
	const wait = tool(chat, tui, "bash_bg_wait", { ids: ["bg-4"], timeout_seconds: 480 });
	expect(lines(chat)[1]).toBe(" · bash_bg_wait bg-4");
	wait.markExecutionStarted();
	const processes = [{ id: "bg-4", title: "Build", status: "running", elapsedMs: 500_000 }];
	wait.updateResult({ content: [], ...ok, details: { processes } }, true);
	const active = lines(chat)[1]!;
	expect(SPINNER_FRAMES).toContain(active.slice(1, 2));
	expect(active.slice(2)).toBe(" bash_bg_wait Build — running · 8m 20s");
	wait.updateResult({ content: [], ...ok, details: { processes, timedOut: true, timeoutSeconds: 480 } });
	expect(lines(chat)[1]).toBe(" ! bash_bg_wait Build — still running after 8m");
});

test("background wait rows distinguish a stopped job from an interrupted wait", () => {
	const { chat, tui } = setup();
	tool(chat, tui, "bash_bg_wait", { ids: ["bg-1", "bg-2"] }, {
		...ok, details: { interruptedBySteer: true, processes: [
			{ id: "bg-1", title: "Build", status: "running", elapsedMs: 2000 },
			{ id: "bg-2", title: "Tests", status: "killed", elapsedMs: 1000 },
		] },
	});
	expect(lines(chat)).toEqual([
		"",
		" ! bash_bg_wait Build — still running (wait interrupted)",
		"                Tests — stopped after 1s",
	]);
});

test("background waits without job details do not imply success", () => {
	const { chat, tui } = setup();
	tool(chat, tui, "bash_bg_wait", { ids: ["bg-1"] }, ok);
	tool(chat, tui, "bash_bg_wait", { ids: ["bg-2"] }, { isError: true });
	expect(lines(chat)).toEqual(["", " · bash_bg_wait bg-1", " ✗ bash_bg_wait bg-2"]);
});

test("edit rows show each file once with its added and removed lines", () => {
	const { chat, tui } = setup();
	const patch = (body: string) => ({ diff: "", patch: `--- a.ts\n+++ a.ts\n@@ -1,3 +1,3 @@\n${body}`, firstChangedLine: 1 });
	const edit = (path: string, details?: object, isError = false) => {
		const component = tool(chat, tui, "edit", { path, edits: [] });
		component.updateResult({ content: [{ type: "text", text: "done" }], details, isError } as never);
	};
	edit("a.ts", patch(" keep\n-old\n+new\n+++plus\n"));
	edit("b.ts", patch("-gone\n"));
	edit("a.ts", patch("+more\n"));
	edit("c.ts", undefined, true);
	expect(lines(chat)).toEqual(["", " ✓ edit a.ts +3 -1, b.ts -1", " ✗ edit c.ts"]);
});

test("edit estimates follow replacement blocks until the result supplies the diff", () => {
	const { chat, tui } = setup();
	const edit = tool(chat, tui, "edit", { path: "a.ts", edits: [{ oldText: "same\r\nold\r\n" }] });
	expect(lines(chat)[1]).toBe(" · edit a.ts -2");
	edit.updateArgs({ path: "a.ts", edits: [{ oldText: "same\r\nold\r\n", newText: "same\r\nnew\r\n" }, { oldText: "gone" }] });
	expect(lines(chat)[1]).toBe(" · edit a.ts +2 -3");
	edit.updateResult({ content: [], details: { patch: "@@\n same\n-old\n+new\n-gone" }, isError: false } as never);
	expect(lines(chat)[1]).toBe(" ✓ edit a.ts +1 -2");
});

test("write rows count content lines while streaming without claiming a diff", () => {
	const { chat, tui } = setup();
	const write = tool(chat, tui, "write", { path: "a.ts", content: "" });
	expect(lines(chat)[1]).toBe(" · write a.ts (0 lines)");
	write.updateArgs({ path: "a.ts", content: "one\r\n" });
	expect(lines(chat)[1]).toBe(" · write a.ts (1 line)");
	write.updateArgs({ path: "a.ts", content: "one\r\n\r\nthree" });
	write.updateResult({ content: [], isError: false } as never);
	tool(chat, tui, "write", { path: "b.ts", content: "not written" }, { isError: true });
	expect(lines(chat).slice(1)).toEqual([" ✓ write a.ts (3 lines)", " ✗ write b.ts"]);
});

test("apply_patch rows show the patched files with their added and removed lines", () => {
	const { chat, tui } = setup();
	tool(chat, tui, "apply_patch", {
		input: "*** Begin Patch\r\n*** Update File: src/a.ts\r\n@@\n-x\n+y\n*** Add File: C:/repo/b.ts\n+z\n*** Delete File: c.ts\n"
			+ "*** Update File: d.ts\n*** Move to: e.ts\n*** End Patch",
	}, ok);
	tool(chat, tui, "apply_patch", { input: "*** Begin Patch\n" }, ok);
	expect(lines(chat)).toEqual(["", " ✓ apply_patch src/a.ts +1 -1, b.ts +1, c.ts, d.ts → e.ts"]);
	const failed = setup();
	tool(failed.chat, failed.tui, "apply_patch", { input: "*** Begin Patch\n*** Update File: a.ts\n@@\n-x\n+y\n*** End Patch" }, { isError: true });
	expect(lines(failed.chat)).toEqual(["", " ✗ apply_patch a.ts"]);
});

test("grouped patch counts follow streamed input, and a failed call leaves the row without its estimate", () => {
	const { chat, tui } = setup();
	tool(chat, tui, "apply_patch", { input: "*** Begin Patch\n*** Add File: a.ts\n+one\n*** End Patch" }, ok);
	const pending = tool(chat, tui, "apply_patch", {});
	const input = "*** Begin Patch\n*** Update File: a.ts\n@@\n-old";
	pending.updateArgs({ input });
	expect(lines(chat)[1]).toBe(" · apply_patch a.ts +1 -1");
	pending.updateArgs({ input: input + "\n+two\n*** Add File: b.ts\n+three" });
	expect(lines(chat)[1]).toBe(" · apply_patch a.ts +2 -1, b.ts +1");
	pending.updateResult({ content: [], isError: true } as never);
	expect(lines(chat).slice(1)).toEqual([" ✓ apply_patch a.ts +1", " ✗ apply_patch a.ts, b.ts"]);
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
	// The first call's box starts on the next line. Its padding lines its text up with the tool name.
	expect(chat.render(60)[2]).toMatch(/^  \x1b\[/);
	expect(open.filter((line) => line.includes("output of read"))).toHaveLength(2);
	// The row after an open row gets a blank line.
	expect(open.slice(-2)).toEqual(["", " ✓ bash ls"]);

	click(chat, 1);
	expect(lines(chat)).toEqual(["", " ✓ read a.ts, b.ts", " ✓ bash ls"]);
});

test("closed rows show the images of their results", () => {
	const { chat, tui } = setup();
	const image = tool(chat, tui, "read", { path: "a.png" }, ok);
	// Pi builds image components only when the terminal can show images.
	(image as unknown as { imageComponents: unknown[] }).imageComponents = [{ render: () => ["", "<image>"], invalidate() {} }];
	tool(chat, tui, "bash", { command: "ls" }, ok);
	expect(lines(chat)).toEqual(["", " ✓ read a.png", "", "   <image>", "", " ✓ bash ls"]);
	click(chat, 1);
	expect(lines(chat)).not.toContain("   <image>");
});

test("rows show a spinner while a call runs and a cross after an error", () => {
	const { chat, tui } = setup();
	tool(chat, tui, "read", { path: "a.ts" }, { isError: true });
	tool(chat, tui, "read", { path: "b.ts" }, { isError: true });
	const running = tool(chat, tui, "bash", { command: "sleep 9" });
	// A call that has not started, or a saved call without a result, does not spin.
	expect(lines(chat)[2]).toBe(" · bash sleep 9");
	expect(tui.renders).toBe(0);
	running.markExecutionStarted();

	const [, failed, active] = lines(chat);
	expect(failed).toBe(" ✗ read a.ts, b.ts");
	expect(SPINNER_FRAMES).toContain(active!.slice(1, 2));
	expect(active!.slice(2)).toBe(" bash sleep 9");

	running.updateResult({ content: [], isError: false } as never);
	expect(lines(chat)[2]).toBe(" ✓ bash sleep 9");
});

test("an unchanged transcript keeps its lines, and finished rows follow new calls, results, widths and themes", () => {
	const { chat, tui, theme } = setup();
	tool(chat, tui, "read", { path: "a.ts" }, ok);
	const edit = tool(chat, tui, "edit", { path: "b.ts" }, { isError: false, details: { patch: "@@ -1 +1 @@\n+new\n" } });
	const before = chat.render(60);
	expect(chat.render(60)).toBe(before);
	expect(lines(chat)).toEqual(["", " ✓ read a.ts", " ✓ edit b.ts +1"]);

	edit.updateResult({ content: [], isError: false, details: { patch: "@@ -1 +1 @@\n+new\n+more\n" } } as never);
	expect(lines(chat)[2]).toBe(" ✓ edit b.ts +2");
	tool(chat, tui, "edit", { path: "c.ts" }, { isError: false, details: { patch: "@@ -1 +1 @@\n-old\n" } });
	expect(lines(chat)[2]).toBe(" ✓ edit b.ts +2, c.ts -1");
	expect(stripTerminalSequences(chat.render(12)[2]!).length).toBeLessThanOrEqual(12);

	theme.bold = (text) => `<${text}>`;
	chat.invalidate();
	expect(lines(chat)[1]).toBe(" ✓ <read> a.ts");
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

test("thinking that the user opened while it streamed stays open", () => {
	const { chat } = setup();
	const message = assistant(chat, [{ type: "thinking", thinking: "Deep thought" }], true);
	(message as unknown as { thinkingVisibilityOverrides: Map<number, boolean> }).thinkingVisibilityOverrides.set(0, false);
	message.updateContent({
		role: "assistant", stopReason: "toolUse",
		content: [{ type: "thinking", thinking: "Deep thought" }, { type: "text", text: "Answer" }],
	} as never, false);
	expect(lines(chat).join("\n")).toContain("Deep thought");
});

test("hover underlines a row until the mouse moves elsewhere, and shutdown removes the mouse wrapper", () => {
	const { chat, tui, handlers } = setup();
	user(chat, "look");
	tool(chat, tui, "read", { path: "a.ts" }, ok);
	const row = lines(chat).indexOf(" ✓ read a.ts");
	const height = lines(chat).length;
	// Like Pi's viewport: the chat gets only the moves over its lines.
	const move = (y: number, x = 2) => {
		tui.dispatch = () => y < height && chat.handleMouse({
			type: "move", button: "none", x, y, screenX: x, screenY: y, width: 60, height, shift: false, alt: false, ctrl: false,
		} as never);
		tui.handleViewportInput(`\x1b[<35;${x + 1};${y + 1}M`);
	};
	move(row);
	expect(chat.render(60)[row]).toContain("\x1b[4m");
	// The terminal sends no event when the mouse leaves it, so hover ends at the end of the text.
	move(row, " ✓ read a.ts".length);
	expect(chat.render(60)[row]).not.toContain("\x1b[4m");
	move(row);
	move(0);
	expect(chat.render(60)[row]).not.toContain("\x1b[4m");
	move(row);
	move(height + 5);
	expect(chat.render(60)[row]).not.toContain("\x1b[4m");
	move(row);
	tui.handleViewportInput("a");
	expect(chat.render(60)[row]).toContain("\x1b[4m");
	// After a press, Pi sends events to the press target until the release, also from below it.
	const press = chat.handleMouse({
		type: "press", button: "left", x: 2, y: row, screenX: 2, screenY: row, width: 60, height, shift: false, alt: false, ctrl: false,
	} as never) as { target: { component: { handleMouse(event: object): unknown }; height: number } };
	tui.dispatch = () => press.target.component.handleMouse({
		type: "move", button: "none", x: 2, y: press.target.height + 3, width: 60, height: press.target.height,
	});
	tui.handleViewportInput(`\x1b[<35;3;${height + 4}M`);
	expect(chat.render(60)[row]).not.toContain("\x1b[4m");
	expect(Object.hasOwn(tui, "handleViewportInput")).toBe(true);
	handlers.session_shutdown!();
	expect(Object.hasOwn(tui, "handleViewportInput")).toBe(false);
	expect(Object.hasOwn(chat, "render")).toBe(false);
	expect(Object.hasOwn(chat, "invalidate")).toBe(false);
});

test("summaries keep control characters out of the terminal", () => {
	const { chat, tui } = setup();
	tool(chat, tui, "custom", { name: "a\x1b[2Jb" }, ok);
	tool(chat, tui, "mcp__anvil__agent_send", { agent: "a\x1b[2Jb", text: "\x1b]0;test\x07" }, ok);
	tool(chat, tui, "bash", { command: "echo \x1b]0;x\x07hi" }, ok);
	const raw = chat.render(60).join("\n");
	expect(raw).not.toContain("\x1b[2J");
	expect(raw).not.toContain("\x1b]0;");
});

test("outside fullscreen mode Pi renders tool calls and thinking as usual", () => {
	const { chat, tui } = setup("inline");
	assistant(chat, [{ type: "thinking", thinking: "Deep thought" }, { type: "text", text: "Answer" }]);
	tool(chat, tui, "read", { path: "a.ts" }, ok);
	const rendered = lines(chat).join("\n");
	expect(rendered).toContain("Deep thought");
	expect(rendered).toContain("output of read");
});
