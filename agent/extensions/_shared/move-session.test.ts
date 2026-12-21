import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeTargetCwd, withDiskCase } from "./normalize-target-cwd";

const dir = withDiskCase(mkdtempSync(join(tmpdir(), "move-session-test-")));
const target = join(dir, "Target dir");
const destination = join(dir, "session.jsonl");
beforeEach(() => {
    mkdirSync(target, { recursive: true });
    writeFileSync(destination, '{"type":"session"}\n');
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
mock.module("@earendil-works/pi-coding-agent", () => ({ SessionManager: {
    open: () => ({ getEntries: () => [] }),
    findById: () => undefined,
    forkFrom: () => ({ getSessionFile: () => destination }),
} }));
mock.module("typebox", () => ({ Type: { String: () => ({}), Object: () => ({}) } }));
mock.module("node:child_process", () => ({ execFile: (_cmd, _args, _options, done) => done(null) }));
const { default: register } = await import("../move-session.ts");

function setup({ cancelled = false } = {}) {
    const hooks = new Map<string, any>();
    const waits: unknown[] = [];
    const sendUserMessage = mock((_text: string, _options: unknown) => {});
    const oldMessage = mock((_message: any, _options: unknown) => {});
    const newMessage = mock(async (_message: any, _options: unknown) => {});
    let stale = false;
    let tool: any, command: any;
    const live = (fn: any) => (...args: any[]) => {
        if (stale) throw new Error("Used old session after switch");
        return fn(...args);
    };
    register({
        on: (name, fn) => hooks.set(name, fn),
        registerTool: definition => { tool = definition; },
        registerCommand: (_name, definition) => { command = definition; },
        sendUserMessage: live(sendUserMessage),
        sendMessage: live(oldMessage),
        events: { emit: live((_name, data) => waits.push(data.waiting)) },
    } as any);
    const ctx = {
        cwd: dir,
        sessionManager: { getSessionFile: () => "mock-source", getSessionId: () => "id", getLeafId: () => null },
        waitForIdle: async () => {},
        ui: { notify: mock(live((_text: string, _level: string) => {})) },
        switchSession: async (_file, { withSession }) => {
            if (!cancelled) {
                await hooks.get("session_shutdown")();
                stale = true;
                await withSession({ cwd: target, sendMessage: newMessage });
            }
            return { cancelled };
        },
    };
    const call = (toolName: string) => hooks.get("tool_call")({ toolName });
    const queueMove = async (path = "Target dir") => {
        expect(await call("move_session")).toBeUndefined();
        return tool.execute("id", { path }, undefined, undefined, ctx);
    };
    const settle = async (aborted = false) => {
        await hooks.get("agent_settled")({ aborted }, ctx);
        const text = sendUserMessage.mock.calls.at(-1)?.[0];
        if (text) await command.handler(text.slice("/move-session ".length), ctx);
    };
    return { hooks, waits, sendUserMessage, oldMessage, newMessage, ctx, call, queueMove, settle, tool: () => tool, command: () => command };
}

test("moves only at settlement and continues in the target", async () => {
    const s = setup();
    const result = await s.queueMove();
    expect(result).toMatchObject({ terminate: true, details: { targetCwd: target } });
    expect(s.sendUserMessage).not.toHaveBeenCalled();
    await s.settle();
    expect(s.sendUserMessage.mock.calls).toEqual([[`/move-session ${target}`, { expandPromptTemplates: true }]]);
    expect(s.newMessage.mock.calls[0]![0].content).toContain(`Your working directory is now ${target}.`);
    expect(s.oldMessage).not.toHaveBeenCalled();
    expect(s.waits).toEqual(["the session move", null]);
});

test("an aborted turn cancels the move", async () => {
    const s = setup();
    await s.queueMove();
    await s.settle(true);
    await s.settle();
    expect(s.sendUserMessage).not.toHaveBeenCalled();
    expect(s.waits).toEqual(["the session move", null]);
    expect(await s.call("bash")).toBeUndefined();
});

test("a queued message cannot use tools in the old directory", async () => {
    const s = setup();
    await s.queueMove();
    await s.hooks.get("tool_execution_end")({ toolName: "move_session", isError: false });
    await s.hooks.get("agent_end")?.(); // Pi now runs the queued message.
    expect(await s.call("bash")).toMatchObject({ block: true, terminate: true });
    await s.settle();
    expect(s.newMessage).toHaveBeenCalledTimes(1);
});

test("a rejected call does not block other tools", async () => {
    const s = setup();
    await expect(s.queueMove("missing")).rejects.toThrow("Path does not exist");
    await s.hooks.get("tool_execution_end")({ toolName: "move_session", isError: true });
    expect(await s.call("bash")).toBeUndefined();
    await expect(s.queueMove(".")).rejects.toThrow("already in");
});

test("a cancelled switch removes the copy and tells the agent", async () => {
    const s = setup({ cancelled: true });
    await s.queueMove();
    await s.settle();
    expect(existsSync(destination)).toBe(false);
    expect(s.newMessage).not.toHaveBeenCalled();
    expect(s.oldMessage.mock.calls).toEqual([[expect.objectContaining({ content: expect.stringContaining(`still ${dir}`) }), { triggerTurn: true }]]);
    expect(s.waits).toEqual(["the session move", null]);
});

test("a target that disappears before the move is reported to the agent", async () => {
    const s = setup();
    await s.queueMove();
    rmSync(target, { recursive: true });
    await s.settle();
    expect(s.oldMessage.mock.calls[0]![0].content).toContain("Path does not exist");
});

test("a failed command from the user does not start the agent", async () => {
    const s = setup();
    await s.command().handler("missing", s.ctx);
    expect(s.ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Path does not exist"), "error");
    expect(s.oldMessage).not.toHaveBeenCalled();
});

test("managed subagents do not get the tool", () => {
    process.env.PI_SUBAGENT_CURRENT_AGENT_ID = "sa-test";
    try {
        expect(setup().tool()).toBeUndefined();
    } finally {
        delete process.env.PI_SUBAGENT_CURRENT_AGENT_ID;
    }
});

test("accepts the path forms that agents and users write", () => {
    expect(normalizeTargetCwd("..", {}, target)).toBe(dir);
    expect(normalizeTargetCwd(` "${target}" `, {}, dir)).toBe(target);
    expect(normalizeTargetCwd("~/x", { HOME: homedir() }, dir)).toBe(join(homedir(), "x"));
    expect(normalizeTargetCwd("~other", {}, dir)).toBe(join(dir, "~other"));
    if (process.platform !== "win32") return;
    expect(normalizeTargetCwd("~\\x", { HOME: homedir() }, dir)).toBe(join(homedir(), "x"));
    expect(normalizeTargetCwd("/c/dev/x", {}, dir)).toBe("c:\\dev\\x");
    expect(normalizeTargetCwd("/tmp/x", {}, dir)).toBe(join(tmpdir(), "x"));
    expect(withDiskCase(target.toUpperCase())).toBe(target);
});
