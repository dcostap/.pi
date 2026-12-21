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

for (const outcome of ["success", "cancelled", "aborted"]) {
    test(`moves only at settlement and clears the move wait once (${outcome})`, async () => {
        const cancelled = outcome === "cancelled";
        const hooks = new Map();
        const waits: unknown[] = [];
        const sendUserMessage = mock((_text: string, _options: unknown) => {});
        const sendMessage = mock(async () => {});
        let stale = false;
        let tool: any, command: any;
        register({
            on: (name, fn) => hooks.set(name, fn),
            registerTool: definition => { tool = definition; },
            registerCommand: (_name, definition) => { command = definition; },
            sendUserMessage,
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
        const result = await tool.execute("id", { path: ".." }, undefined, undefined, ctx);
        expect(result.terminate).toBe(true);
        await hooks.get("agent_end")();
        expect(sendUserMessage).not.toHaveBeenCalled();
        await hooks.get("agent_settled")({ aborted: outcome === "aborted" }, ctx);
        if (outcome === "aborted") {
            await hooks.get("agent_settled")({ aborted: false }, ctx);
            expect(sendUserMessage).not.toHaveBeenCalled();
        } else {
            expect(sendUserMessage.mock.calls).toEqual([[`/move-session ${result.details.targetCwd}`, { expandPromptTemplates: true }]]);
            await command.handler(result.details.targetCwd, ctx);
        }
        expect(waits).toEqual(["the session move", null]);
        expect(sendMessage).toHaveBeenCalledTimes(outcome === "success" ? 1 : 0);
    });
}
