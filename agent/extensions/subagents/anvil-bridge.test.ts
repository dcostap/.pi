import { expect, test } from "bun:test";
import { actOnAgent, agentRow, type ActRequest } from "./anvil-bridge.ts";
import { streamedText } from "./rpc-event-filter.ts";

const record = (extra: object = {}): any => ({
	id: "sa-1", title: "Grid sizing", task: "Size\nthe grid", modelRef: "openai-codex/gpt-5.5", thinking: "high", sessionFile: "child.jsonl",
	createdAt: 1000, startedAt: 2000, state: "running", lastOutcome: "none", activeTools: new Map(), recent: [],
	usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: 0.5, turns: 1 }, ...extra,
});

test("a row says what the agent does, and only the open agent has its live parts", () => {
	const working = record({
		activeTools: new Map([["call-1", { name: "bash", description: "bash — make", startedAt: 3000 }]]),
		contextWindow: 200000, contextTokens: 50000, liveText: "Half an ans", batchId: "batch-1",
	});
	const row = agentRow(working, { batch: { title: "Milestone" }, managed: true });
	expect(row).toMatchObject({
		id: "sa-1", title: "Grid sizing", status: "running", active: true, managed: true, batch: "batch-1", batch_title: "Milestone",
		model: { provider: "openai-codex", id: "gpt-5.5" }, thinking: "high", activity: "bash — make",
		started_at: 2000, cost: 0.5, context_tokens: 50000, context_window: 200000, session_file: "child.jsonl",
	});
	expect(row.text).toBeUndefined();
	expect(agentRow(working, { open: true })).toMatchObject({ text: "Half an ans", tools: [{ id: "call-1", name: "bash", since: 3000 }] });
});

test("a finished row has its outcome, and a failed one its error", () => {
	expect(agentRow(record({ state: "cold", lastOutcome: "completed", settledAt: 9000 }))).toMatchObject({ status: "completed", active: false, settled_at: 9000 });
	expect(agentRow(record({ state: "cold", lastOutcome: "failed", error: "No\ncredit" }))).toMatchObject({ status: "failed", activity: "No credit" });
});

test("a message or a stop reaches only an agent of this Pi, and reports a refusal", async () => {
	const calls: unknown[] = [];
	const manager: any = {
		list: () => [record(), record({ id: "sa-council", council: true })],
		send: async (id: string, text: string) => { calls.push(["send", id, text]); if (text === "bad") throw new Error("Not now"); },
		stop: async (ids: string[]) => { calls.push(["stop", ids]); },
	};
	const act = (request: Partial<ActRequest>) => new Promise<unknown>((resolve) => {
		const full = { accepted: false, done: resolve, ...request } as ActRequest;
		actOnAgent(manager, full);
		if (!full.accepted) resolve("not accepted");
	});
	expect(await act({ id: "sa-1", action: "send", text: "More" })).toBeUndefined();
	expect(String(await act({ id: "sa-1", action: "send", text: "bad" }))).toContain("Not now");
	expect(await act({ id: "sa-1", action: "stop" })).toBeUndefined();
	expect(await act({ id: "sa-council", action: "stop" })).toBe("not accepted");
	expect(await act({ id: "sa-other", action: "stop" })).toBe("not accepted");
	expect(calls).toEqual([["send", "sa-1", "More"], ["send", "sa-1", "bad"], ["stop", ["sa-1"]]]);
});

test("the text of a stream comes out of its raw lines", () => {
	const line = (type: string, delta: string) => JSON.stringify({ type: "message_update", usage: { input: 1 }, assistantMessageEvent: { type, contentIndex: 0, delta } });
	expect(streamedText(line("text_delta", 'say "delta":"x"\n✓'))).toBe('say "delta":"x"\n✓');
	expect(streamedText(line("thinking_delta", "hmm"))).toBeUndefined();
	expect(streamedText('{"type":"tool_execution_update","partialResult":"\\"delta\\":\\"x\\""}')).toBeUndefined();
});
