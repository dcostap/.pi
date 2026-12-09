import { afterAll, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "move-session-test-"));
const destination = join(dir, "session.jsonl");
writeFileSync(destination, '{"type":"session"}\n');
afterAll(() => rmSync(dir, { recursive: true, force: true }));
mock.module("@earendil-works/pi-coding-agent", () => ({ SessionManager: {
    open: () => ({ getEntries: () => [] }),
    findById: () => undefined,
    forkFrom: () => ({ getSessionFile: () => destination }),
} }));
mock.module("typebox", () => ({ Type: { String: () => ({}), Object: () => ({}) } }));
mock.module("node:child_process", () => ({ execFile: (_cmd, _args, _options, done) => done(null) }));
const { default: register } = await import("../move-session.ts");

for (const cancelled of [false, true]) {
    test(`clears the move wait once when the switch ${cancelled ? "is cancelled" : "succeeds"}`, async () => {
        const hooks = new Map();
        const waits: unknown[] = [];
        const sendMessage = mock(async () => {});
        let stale = false;
        let tool: any, command: any;
        register({
            on: (name, fn) => hooks.set(name, fn),
            registerTool: definition => { tool = definition; },
            registerCommand: (_name, definition) => { command = definition; },
            sendUserMessage() {},
            events: { emit: (_name, data) => {
                if (stale) throw new Error("Used old session after switch");
                waits.push(data.waiting);
            } },
        } as any);
        const ctx = {
            cwd: import.meta.dir,
            sessionManager: { getSessionFile: () => "mock-source", getSessionId: () => "id", getLeafId: () => null },
            waitForIdle: async () => {},
            ui: { notify() {} },
            switchSession: async (_file, { withSession }) => {
                if (!cancelled) {
                    await hooks.get("session_shutdown")?.();
                    stale = true;
                    await withSession({ sendMessage });
                }
                return { cancelled };
            },
        };
        await tool.execute("id", { path: ".." }, undefined, undefined, ctx);
        await command.handler("..", ctx);
        expect(waits).toEqual(["the session move", null]);
        expect(sendMessage).toHaveBeenCalledTimes(cancelled ? 0 : 1);
    });
}
