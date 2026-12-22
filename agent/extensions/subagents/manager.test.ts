import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { RpcClient, SubagentManager } from "./index.ts";

const record = (extra: object = {}): any => ({
	id: "sa-test", title: "Test", task: "Test", modelRef: "p/m", thinking: "low", contextFiles: true, sessionFile: "unused.jsonl",
	createdAt: Date.now(), runNumber: 0, state: "cold", lastOutcome: "none", activeTools: new Map(), recent: [], finalAnswer: "",
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 }, settling: false, stopRequested: false, childPendingWork: false, attempt: 0,
	...extra,
});

function managerWithFailingAttempts(onSettled?: (manager: SubagentManager, agent: any) => void, error: string | undefined = "fetch failed") {
	const attempts: string[] = [];
	const manager = new SubagentManager(process.cwd(), { enabled: false, reserveTokens: 0 }, undefined, ((agent: any, _cwd: string, onEvent: (event: any) => void) => ({
		stderr: "",
		start() { attempts.push("start"); },
		waitForExit: () => new Promise(() => {}),
		async send(method: string) {
			if (method === "prompt") queueMicrotask(() => { agent.error = error; onEvent({ type: "agent_settled" }); onSettled?.(manager, agent); });
			return {};
		},
		async terminate() {},
		async terminateTree() {},
	})) as any);
	const agent = record();
	manager.addMany([{ record: agent, prompt: "work" }]);
	return { manager, agent, attempts };
}

test("a stop request during the retry delay ends the run at once", async () => {
	const { manager, agent, attempts } = managerWithFailingAttempts();
	while (!agent.cancelRetryDelay) await Bun.sleep(1);
	await expect(manager.send(agent.id, "more")).rejects.toThrow("restarting after a failed attempt");
	const started = Date.now();
	await manager.stop([agent.id]);
	expect(Date.now() - started).toBeLessThan(500);
	expect(agent).toMatchObject({ state: "cold", lastOutcome: "stopped" });
	await Bun.sleep(1200);
	expect(attempts).toEqual(["start"]);
});

test("a stop request at the moment an attempt fails prevents the retry", async () => {
	let stopping: Promise<unknown> | undefined;
	const { agent, attempts } = managerWithFailingAttempts((manager, record) => { stopping ??= manager.stop([record.id]); });
	while (!stopping) await Bun.sleep(1);
	await stopping;
	expect(agent).toMatchObject({ state: "cold", lastOutcome: "stopped" });
	await Bun.sleep(1200);
	expect(attempts).toEqual(["start"]);
});

test("a stop request at the moment a run succeeds keeps its result", async () => {
	let stopping: Promise<unknown> | undefined;
	const { agent } = managerWithFailingAttempts((manager, record) => { stopping ??= manager.stop([record.id]); }, "");
	while (!stopping) await Bun.sleep(1);
	await stopping;
	expect(agent).toMatchObject({ state: "cold", lastOutcome: "completed" });
});

test("a transient failure still starts another attempt", async () => {
	const { manager, agent, attempts } = managerWithFailingAttempts();
	while (attempts.length < 2) await Bun.sleep(10);
	await manager.dispose();
	expect(agent.state).toBe("cold");
});

test("RPC lines keep characters that span two pipe chunks", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "pi-rpc-"));
	const script = path.join(dir, "child.mjs");
	writeFileSync(script, `const line = Buffer.from(JSON.stringify({ type: "x", text: "café ✓" }) + "\\n");
for (const byte of line) { process.stdout.write(Buffer.from([byte])); await new Promise((r) => setTimeout(r, 2)); }`);
	try {
		const events: any[] = [];
		const client = new RpcClient(record(), dir, (event) => events.push(event), undefined, () => ({ command: process.execPath, args: [script] }));
		client.start();
		await client.waitForExit();
		while (!events.length) await Bun.sleep(5);
		expect(events[0].text).toBe("café ✓");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
