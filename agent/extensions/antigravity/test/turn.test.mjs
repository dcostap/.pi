// Unit tests for Turn, with a scripted host and a recording stream. Run: node test/turn.test.mjs

import assert from "node:assert/strict";
import { AcpError } from "../acp.ts";
import { Turn } from "../turn.ts";

const MODEL = { id: "gemini-4-hydrogen", api: "antigravity", provider: "antigravity" };

function host(overrides = {}) {
	const prompts = [];
	const value = {
		conversationId: "conv1",
		relayMs: 200,
		prompts,
		tips: [],
		cancelled: 0,
		wakes: [],
		notices: [],
		quietMs: 50,
		wake(text) {
			value.wakes.push(text);
		},
		settled: () => true,
		notify(text) {
			value.notices.push(text);
		},
		log: () => {},
		prompt(blocks) {
			return new Promise((resolve, reject) => prompts.push({ blocks, resolve, reject }));
		},
		waitForSteerRetry: async () => true,
		cancel() {
			value.cancelled++;
		},
		stopProcess() {},
		tip(token) {
			value.tips.push(token);
		},
		...overrides,
	};
	return value;
}

function stream() {
	const events = [];
	let ended;
	const done = new Promise((resolve) => (ended = resolve));
	return {
		events,
		done,
		push(event) {
			events.push(event);
		},
		end() {
			ended();
		},
		final() {
			return events.find((event) => event.type === "done" || event.type === "error");
		},
	};
}

const tests = {
	async "concurrent MCP calls share a message and keep separate results"() {
		const turn = new Turn(host(), MODEL);
		const first = stream();
		turn.attach(first, MODEL);
		const a = turn.toolCall("a", {}), b = turn.toolCall("b", {});
		await first.done;
		const calls = first.final().message.content;
		assert.deepEqual(calls.map((call) => call.name), ["a", "b"]);
		for (const call of calls.toReversed()) turn.deliver(call.id, { content: [{ type: "text", text: call.name }] });
		assert.deepEqual((await Promise.all([a, b])).map((r) => r.content[0].text), ["a", "b"]);
	},

	async "an earlier message about 429 cannot turn a later empty failure into a quota error"() {
		const h = host();
		const turn = new Turn(h, MODEL);
		const first = stream(), second = stream();
		turn.attach(first, MODEL);
		turn.send([]);
		turn.text("text", "Check HTTP 429 handling.");
		turn.actionStarted({ toolCallId: "n1", name: "read_file", status: "completed" });
		turn.attach(second, MODEL);
		h.prompts[0].resolve({ stopReason: "end_turn" });
		await second.done;
		assert.match(second.final().error.errorMessage, /without an answer/);
	},

	async "a rejected quota request has the same message as a streamed quota failure"() {
		const h = host();
		const turn = new Turn(h, MODEL), first = stream();
		turn.attach(first, MODEL);
		turn.send([]);
		h.prompts[0].reject(new Error("RESOURCE_EXHAUSTED"));
		await first.done;
		assert.match(first.final().error.errorMessage, /quota exceeded/);
	},

	async "an action without a final update is released when agy ends the turn"() {
		const h = host();
		const turn = new Turn(h, MODEL);
		const first = stream();
		turn.attach(first, MODEL, undefined);
		turn.send([{ type: "text", text: "go" }]);
		turn.actionStarted({ toolCallId: "n1", name: "run_command", title: "Run", status: "pending" });
		await first.done;
		const call = first.final().message.content.find((part) => part.type === "toolCall");
		assert.equal(call.name, "agy_action");
		const waiting = turn.waitAction(call.id, undefined);
		h.prompts[0].resolve({ stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 1 } });
		const action = await waiting;
		assert.equal(action.done, true);
		assert.equal(action.isError, true);
		assert.match(action.output, /may or may not have run/);
		// pi comes back with the result; the queued end drains.
		const second = stream();
		turn.attach(second, MODEL, undefined);
		await second.done;
		assert.equal(second.final().type, "done");
		assert.equal(second.final().reason, "stop");
	},

	async "two waits for one relayed call share the result"() {
		const h = host({ relayMs: 50 });
		const turn = new Turn(h, MODEL);
		const first = stream();
		turn.attach(first, MODEL, undefined);
		turn.send([{ type: "text", text: "go" }]);
		const call = turn.toolCall("slow_tool", { ms: 1 });
		await first.done;
		const id = first.final().message.content.find((part) => part.type === "toolCall").id;
		const relayed = await call;
		assert.match(relayed.content[0].text, /still running: call_id=/);
		const a = turn.awaitResult(id);
		const b = turn.awaitResult(id);
		turn.deliver(id, { content: [{ type: "text", text: "slow result" }] });
		const [ra, rb] = await Promise.all([a, b]);
		assert.equal(ra.content[0].text, "slow result");
		assert.equal(rb.content[0].text, "slow result");
	},

	async "a rejected steer is not hidden by the superseded prompt's answer"() {
		const h = host();
		const turn = new Turn(h, MODEL);
		const first = stream();
		turn.attach(first, MODEL, undefined);
		turn.send([{ type: "text", text: "go" }]);
		turn.send([{ type: "text", text: "steer" }]);
		h.prompts[0].resolve({ stopReason: "end_turn" });
		h.prompts[1].reject(new Error("steer refused"));
		await first.done;
		assert.equal(first.final().type, "error");
		assert.match(first.final().error.errorMessage, /steer refused/);
	},

	async "a steer that fails after the first prompt finished fails the turn"() {
		const h = host();
		const turn = new Turn(h, MODEL);
		const first = stream();
		turn.attach(first, MODEL, undefined);
		turn.send([{ type: "text", text: "go" }]);
		turn.actionStarted({ toolCallId: "n1", name: "view_file", title: "Read", status: "completed" });
		await first.done;
		h.prompts[0].resolve({ stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 1 } });
		await new Promise((resolve) => setTimeout(resolve, 10));
		turn.send([{ type: "text", text: "late steer" }]);
		h.prompts[1].reject(new Error("steer refused"));
		const second = stream();
		turn.attach(second, MODEL, undefined);
		await second.done;
		assert.equal(second.final().type, "error");
		assert.match(second.final().error.errorMessage, /steer refused/);
	},

	async "a successful steer ends the turn with the steer's usage"() {
		const h = host();
		const turn = new Turn(h, MODEL);
		const first = stream();
		turn.attach(first, MODEL, undefined);
		turn.send([{ type: "text", text: "go" }]);
		turn.send([{ type: "text", text: "steer" }]);
		turn.text("text", "answer");
		h.prompts[0].resolve({ stopReason: "end_turn" });
		h.prompts[1].resolve({ stopReason: "end_turn", usage: { inputTokens: 100, cachedReadTokens: 60, outputTokens: 5 } });
		await first.done;
		const final = first.final();
		assert.equal(final.type, "done");
		assert.equal(final.message.usage.input, 40);
		assert.equal(final.message.usage.cacheRead, 60);
	},

	async "a lost program ends the turn as uncertain and never prompts again"() {
		const h = host();
		const turn = new Turn(h, MODEL);
		const first = stream();
		turn.attach(first, MODEL, undefined);
		turn.send([{ type: "text", text: "go" }]);
		turn.text("text", "partial");
		turn.lost("Antigravity stopped.");
		h.prompts[0].reject(new Error("Antigravity stopped."));
		await first.done;
		assert.equal(first.final().type, "error");
		assert.match(first.final().error.errorMessage, /Nothing was sent again/);
		assert.equal(h.prompts.length, 1);
	},

	async "the tip is written only when the turn's last message ends"() {
		const h = host();
		const turn = new Turn(h, MODEL);
		const first = stream();
		turn.attach(first, MODEL, undefined);
		turn.send([{ type: "text", text: "go" }]);
		turn.actionStarted({ toolCallId: "n1", name: "view_file", title: "Read", status: "pending" });
		await first.done;
		assert.deepEqual(h.tips, []);
		turn.actionUpdated({ toolCallId: "n1", status: "completed", content: [{ type: "content", content: { type: "text", text: "x" } }] });
		const second = stream();
		turn.attach(second, MODEL, undefined);
		h.prompts[0].resolve({ stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 } });
		await second.done;
		assert.equal(h.tips.length, 1);
		assert.equal(second.final().message.responseId, `agy:conv1:${h.tips[0]}`);
	},

	async "an abort between messages tips the last message pi received"() {
		const h = host();
		const turn = new Turn(h, MODEL);
		const first = stream();
		turn.attach(first, MODEL, undefined);
		turn.send([{ type: "text", text: "go" }]);
		turn.actionStarted({ toolCallId: "n1", name: "view_file", title: "Read", status: "pending" });
		await first.done;
		turn.abort();
		assert.equal(h.cancelled, 1);
		assert.equal(h.tips.length, 0, "tipped before agy confirmed the cancel");
		h.prompts[0].resolve({ stopReason: "cancelled" });
		await turn.finished;
		assert.equal(first.final().message.responseId, `agy:conv1:${h.tips[0]}`);
	},

	async "a parked turn that agy ends without new work closes quietly, with the parked message as tip"() {
		const h = host();
		const turn = new Turn(h, MODEL);
		const first = stream();
		turn.attach(first, MODEL, undefined);
		turn.send([{ type: "text", text: "go" }]);
		turn.actionStarted({ toolCallId: "t1", name: "schedule", title: "Run schedule", status: "in_progress", rawInput: { DurationSeconds: 90, Prompt: "check" } });
		await first.done;
		const call = first.final().message.content.find((part) => part.type === "toolCall");
		const action = await turn.waitAction(call.id, undefined);
		assert.equal(action.output, "Timer requested: 90 s. Antigravity continues when it fires.");
		const second = stream();
		turn.attach(second, MODEL, undefined);
		turn.text("text", "ARMED");
		turn.touch("usage_update");
		await second.done;
		assert.equal(second.final().message.stopReason, "stop");
		assert.equal(turn.parked, true);
		assert.deepEqual(h.tips, [], "the tip stays claimed while agy keeps the prompt open");
		h.prompts[0].resolve({ stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 } });
		await turn.finished;
		assert.deepEqual(h.wakes, []);
		assert.deepEqual(h.notices, []);
		assert.equal(second.final().message.responseId, `agy:conv1:${h.tips.at(-1)}`);
	},

	async "a parked turn whose program stops closes and says that the timer will not fire"() {
		const h = host();
		const turn = new Turn(h, MODEL);
		const first = stream();
		turn.attach(first, MODEL, undefined);
		turn.send([{ type: "text", text: "go" }]);
		turn.actionStarted({ toolCallId: "t1", name: "schedule", title: "Run schedule", status: "in_progress", rawInput: {} });
		await first.done;
		const second = stream();
		turn.attach(second, MODEL, undefined);
		turn.touch("usage_update");
		await new Promise((resolve) => setTimeout(resolve, h.quietMs * 2));
		assert.equal(turn.parked, false, "the timer tool's step is not the answer");
		turn.text("text", "armed");
		turn.touch("usage_update");
		await second.done;
		turn.lost("Antigravity stopped.");
		h.prompts[0].reject(new Error("Antigravity stopped."));
		await turn.finished;
		assert.equal(turn.over, true);
		assert.deepEqual(h.wakes, []);
		assert.equal(h.notices.length, 1);
		assert.match(h.notices[0], /will not fire/);
		assert.deepEqual(h.tips, [], "a lost program cannot confirm a resumable tip");
	},

	async "a permission-blocked steer is not retried after the original prompt ends or is cancelled"() {
		for (const abort of [false, true]) {
			const retryReady = Promise.withResolvers();
			const waiting = Promise.withResolvers();
			const h = host({
				waitForSteerRetry: () => {
					waiting.resolve();
					return retryReady.promise;
				},
			});
			const turn = new Turn(h, MODEL), first = stream();
			turn.attach(first, MODEL);
			turn.send([]);
			turn.send([{ type: "text", text: "steer" }]);
			h.prompts[1].reject(new AcpError(-32603, "Can't add this prompt to session conv1: the running prompt is waiting for a permission or question answer"));
			await waiting.promise;
			if (abort) turn.abort();
			else {
				h.prompts[0].resolve({ stopReason: "end_turn", usage: { outputTokens: 1 } });
				await Promise.resolve();
				assert.equal(turn.nativeActive, false, "a pending retry is not a running prompt");
			}
			retryReady.resolve(true);
			if (abort) {
				await Promise.resolve();
				assert.equal(h.prompts.length, 2, "retried before agy confirmed the cancel");
				assert.equal(h.tips.length, 0);
				h.prompts[0].resolve({ stopReason: "cancelled" });
			}
			await turn.finished;
			assert.equal(h.prompts.length, 2);
			assert.equal(h.cancelled, abort ? 1 : 0);
			assert.equal(first.final().reason, abort ? "aborted" : "stop");
			assert.equal(h.tips.length, 1);
			assert.equal(turn.resultKnown, true);
		}
	},

	async "a timer failure reports its diagnostic without starting a new turn"() {
		const h = host();
		const turn = new Turn(h, MODEL);
		turn.actionStarted({ toolCallId: "t1", name: "schedule", status: "in_progress" });
		turn.actionUpdated({ toolCallId: "t1", status: "failed", rawOutput: "Invalid duration" });
		assert.deepEqual(h.notices, ["Antigravity timer failed: Invalid duration"]);
		assert.deepEqual(h.wakes, []);
	},

	async "an abort whose prompt then fails leaves the tip empty"() {
		const h = host();
		const turn = new Turn(h, MODEL);
		const first = stream();
		turn.attach(first, MODEL, undefined);
		turn.send([{ type: "text", text: "go" }]);
		turn.text("text", "working");
		turn.abort();
		h.prompts[0].reject(new Error("program stopped"));
		await turn.finished;
		assert.equal(h.tips.length, 0);
	},
};

// The bridge unrefs its timers; pi keeps the process alive, so the tests must too.
const keepAlive = setInterval(() => {}, 1_000);
let failed = 0;
for (const [name, test] of Object.entries(tests)) {
	try {
		await test();
		console.log(`ok   ${name}`);
	} catch (error) {
		failed++;
		console.log(`FAIL ${name}\n${error.stack}`);
	}
}
clearInterval(keepAlive);
process.exitCode = failed ? 1 : 0;
