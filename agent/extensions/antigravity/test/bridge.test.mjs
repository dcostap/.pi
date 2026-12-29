// Integration tests: real pi in RPC mode, the bridge, and the fake `agy`. No quota used.
// Run: node test/bridge.test.mjs [name filter]

import assert from "node:assert/strict";
import { chmodSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agyReceived, ECHO, EXTENSION, HYDROGEN, Pi, promptTexts, readJsonl, sleep, textOf, waitFor, world } from "./harness.mjs";

const answer = (word) => ({ match: `^${word}$`, steps: [{ text: `answer ${word}` }, { context: 4000 }] });
const assistants = (messages) => messages.filter((message) => message.role === "assistant");
const lastAssistant = (messages) => assistants(messages).at(-1);
const prompts = (w) => agyReceived(w, "session/prompt");
const lastBlock = (entry) => promptTexts(entry).at(-1);

async function withPi(w, options, body) {
	const pi = new Pi(w, options);
	try {
		return await body(pi);
	} finally {
		const started = Date.now();
		await pi.close();
		if (Date.now() - started > 3_000) console.log(`  (pi took ${Date.now() - started}ms to exit)`);
	}
}

const tests = {
	async "a turn streams text, thinking and usage, and the guide holds no pi base prompt"() {
		const w = world("basic", [{ match: "^one$", steps: [{ thought: "hmm" }, { text: "hello" }, { context: 5000 }] }, answer("two")]);
		await withPi(w, {}, async (pi) => {
			await pi.prompt("one");
			await pi.prompt("two");
			const messages = await pi.messages();
			const first = assistants(messages)[0];
			assert.equal(first.stopReason, "stop");
			assert.deepEqual(first.content.map((part) => part.type), ["thinking", "text"]);
			assert.equal(first.usage.input, 200);
			assert.equal(first.usage.cacheRead, 800);
			assert.equal(first.usage.totalTokens, 5000);
			const system = messages[0];
			const guide = agyReceived(w, "session/new")[0].params._meta.antigravity.systemPrompt.append;
			for (const name of ["preamble", "tools", "rules", "docs"]) {
				const text = system.sections?.[name];
				if (text) assert.ok(!guide.includes(text.trim().slice(0, 200)), `guide holds pi's ${name} section`);
			}
			assert.ok(!/inside pi/i.test(guide));
			assert.doesNotMatch(guide, /<cwd>/);
			assert.equal(agyReceived(w, "initialize")[0].params.clientInfo.name, "pi");
			assert.equal(agyReceived(w, "session/new").length, 1);
			assert.deepEqual(promptTexts(prompts(w)[1]), ["two"]);
			const tools = readJsonl(w.agyLog).find((entry) => entry.event === "tools").tools;
			assert.deepEqual(tools.sort(), ["await_result", "probe_tool", "slow_tool"]);
			const config = agyReceived(w, "session/set_config_option").map((entry) => [entry.params.configId, entry.params.value]);
			assert.deepEqual(config, [["model", "gemini-4-hydrogen"], ["thought_level", "medium"]]);
		});
	},

	async "native actions and pi tools become pi tool rows with real results"() {
		const w = world("tools", [
			{
				match: "^work$",
				steps: [
					{ text: "looking" },
					{ native: { name: "view_file", title: "Read a.txt", output: "FILE CONTENTS", locations: [{ path: "a.txt" }] } },
					{ native: { name: "run_command", kind: "execute", title: "Run false", output: "exit 1", status: "failed" } },
					{ mcp: { tool: "probe_tool", args: { word: "zeta" }, say: true } },
					{ text: " done" },
				],
			},
		]);
		await withPi(w, {}, async (pi) => {
			await pi.prompt("work");
			const messages = (await pi.messages()).filter((message) => message.role !== "system");
			const shape = messages.map((message) => (message.role === "assistant" ? `A:${message.content.filter((part) => part.type === "toolCall").map((part) => part.name).join(",")}:${message.stopReason}` : message.role === "toolResult" ? `R:${message.toolName}:${message.isError ? "err" : "ok"}:${textOf(message.content)}` : `U:${textOf(message.content)}`));
			assert.deepEqual(shape, [
				"U:work",
				"A:agy_action:toolUse",
				"R:agy_action:ok:FILE CONTENTS",
				"A:agy_action:toolUse",
				"R:agy_action:err:exit 1",
				"A:probe_tool:toolUse",
				"R:probe_tool:ok:probe ok: zeta",
				"A::stop",
			]);
			const all = assistants(messages);
			for (const message of all.slice(0, -1)) assert.equal(message.usage.input + message.usage.cacheRead + message.usage.cacheWrite, 0, "intermediate messages carry no prompt tokens");
			assert.equal(all.at(-1).usage.cacheRead, 800);
			assert.match(textOf(all.at(-1).content), /tool said: probe ok: zeta done/);
			assert.deepEqual(all[0].content.find((part) => part.type === "toolCall").arguments.paths, ["a.txt"]);
			const permissions = readJsonl(w.agyLog).filter((entry) => entry.event === "permission");
			assert.equal(permissions.length, 2);
			assert.ok(permissions.every((entry) => entry.outcome.optionId === "allow"));
		});
	},

	async "a long pi tool relays 'still running' and await_result gets its result"() {
		const w = world("relay", [{ match: "^slow$", steps: [{ mcp: { tool: "slow_tool", args: { ms: 1200 }, awaitOnRelay: true, parallelAwait: true, say: true } }] }]);
		await withPi(w, { envMore: { AGY_BRIDGE_RELAY_MS: "300" } }, async (pi) => {
			await pi.prompt("slow");
			const log = readJsonl(w.agyLog);
			assert.match(log.find((entry) => entry.event === "mcp_result").result.content[0].text, /^still running: call_id=/);
			const waits = log.filter((entry) => entry.event === "await_result");
			const final = waits.at(-1).results;
			assert.equal(final[0].content[0].text, "slow done after 1200ms");
			assert.deepEqual(final[0], final[1]);
			assert.match(textOf(lastAssistant(await pi.messages()).content), /tool said: slow done after 1200ms/);
		});
	},

	async "a steer joins the running agy turn"() {
		const w = world("steer", [{ match: "^go$", steps: [{ native: { delayMs: 400 } }, { waitForSteer: true }, { echoSteer: true }] }]);
		await withPi(w, {}, async (pi) => {
			const from = pi.events.length;
			await pi.command({ type: "prompt", message: "go" });
			const steer = await pi.command({ type: "steer", message: "EXTRA" });
			assert.equal(steer.success, true);
			await pi.waitEvent((event) => event.type === "agent_settled", { from });
			assert.match(textOf(lastAssistant(await pi.messages()).content), /steer received: EXTRA/);
			assert.equal(lastAssistant(await pi.messages()).stopReason, "stop");
			assert.deepEqual(prompts(w).map(lastBlock), ["go", "EXTRA"]);
		});
	},

	async "a steer refused during a second permission is retried once"() {
		const w = world("steer-permission", [{ match: "^go$", steps: [{ native: { permissionSteerRejections: 1 } }, { waitForSteer: true }, { echoSteer: true }] }]);
		await withPi(w, {}, async (pi) => {
			const from = pi.events.length;
			await pi.command({ type: "prompt", message: "go" });
			assert.equal((await pi.command({ type: "steer", message: "EXTRA" })).success, true);
			await pi.waitEvent((event) => event.type === "agent_settled", { from });
			const last = lastAssistant(await pi.messages());
			assert.equal(last.stopReason, "stop", last.errorMessage);
			assert.equal(textOf(last.content), "steer received: EXTRA");
			assert.deepEqual(prompts(w).map(lastBlock), ["go", "EXTRA", "EXTRA"]);
			const order = readJsonl(w.agyLog).filter((entry) => ["permission", "steer"].includes(entry.event));
			assert.deepEqual(order.map((entry) => entry.event), ["permission", "steer", "permission", "steer"]);
			assert.ok(order.filter((entry) => entry.event === "permission").every((entry) => entry.outcome.optionId === "allow"));
		});
	},

	async "a steer still refused after retry does not replace the original answer or tip"() {
		const w = world("steer-permission-refused", [{ match: "^go$", steps: [{ native: { permissionSteerRejections: 2 } }, { text: "original answer" }] }, answer("next")]);
		let session;
		await withPi(w, {}, async (pi) => {
			const from = pi.events.length;
			await pi.command({ type: "prompt", message: "go" });
			assert.equal((await pi.command({ type: "steer", message: "EXTRA" })).success, true);
			await pi.waitEvent((event) => event.type === "agent_settled", { from });
			const last = lastAssistant(await pi.messages());
			assert.equal(last.stopReason, "stop", last.errorMessage);
			assert.equal(textOf(last.content), "original answer");
			assert.equal(last.usage.cacheRead, 800);
			assert.deepEqual(prompts(w).map(lastBlock), ["go", "EXTRA", "EXTRA"]);
			assert.ok(pi.events.slice(from).some((event) => event.type === "extension_ui_request" && event.method === "notify" && /did not accept your message/.test(event.message)));
			session = (await pi.state()).sessionFile;
		});
		await withPi(w, { session }, (pi) => pi.prompt("next"));
		assert.equal(agyReceived(w, "session/resume").length, 1);
		assert.deepEqual(promptTexts(prompts(w).at(-1)), ["next"]);
	},

	async "abort cancels the agy turn, and the next turn continues the conversation"() {
		const w = world("abort", [{ match: "^hang$", steps: [{ text: "working" }, { waitForCancel: true }] }, answer("after")]);
		await withPi(w, {}, async (pi) => {
			const from = pi.events.length;
			await pi.command({ type: "prompt", message: "hang" });
			await pi.waitEvent((event) => event.type === "message_update" && event.assistantMessageEvent?.type === "text_delta", { from });
			await pi.command({ type: "abort" });
			await waitFor(() => agyReceived(w, "session/cancel").length === 1, 5_000, "session/cancel");
			assert.equal(lastAssistant(await pi.messages()).stopReason, "aborted");
			await pi.prompt("after");
			assert.equal(lastAssistant(await pi.messages()).stopReason, "stop");
			assert.equal(agyReceived(w, "session/new").length, 1);
			assert.deepEqual(prompts(w).map(lastBlock), ["hang", "after"]);
		});
	},

	async "a program that dies after accepting a prompt gives an uncertain error and nothing is resent"() {
		const w = world("disconnect", [{ match: "^die now$", steps: [{ text: "partial" }, { native: { name: "run_command", title: "Run deploy", noFinish: true } }, { waitMs: 100 }, { exit: 3 }] }, answer("next")]);
		await withPi(w, {}, async (pi) => {
			await pi.prompt("die now", { timeoutMs: 60_000 });
			await sleep(3_000);
			const messages = await pi.messages();
			const action = messages.find((message) => message.role === "toolResult" && message.toolName === "agy_action");
			assert.ok(action?.isError);
			assert.match(textOf(action.content), /may or may not have run/);
			const last = lastAssistant(messages);
			assert.equal(last.stopReason, "error");
			assert.match(last.errorMessage, /Nothing was sent again/);
			assert.equal(prompts(w).filter((entry) => lastBlock(entry) === "die now").length, 1, "the lost prompt was sent again");
			await pi.prompt("next");
			assert.equal(lastAssistant(await pi.messages()).stopReason, "stop");
			assert.equal(prompts(w).filter((entry) => lastBlock(entry) === "die now").length, 1);
			assert.equal(lastBlock(prompts(w).at(-1)), "next");
			assert.match(promptTexts(prompts(w).at(-1)).join("\n"), /result is unknown/);
		});
	},

	async "pi's automatic retry never sends a failed turn to agy again"() {
		const w = world("retry", [
			{ match: "^limit$", noUsage: true, steps: [{ text: "Error: 429 RESOURCE_EXHAUSTED" }] },
			{ match: "^crash$", steps: [{ text: "partial" }, { exit: 3, stderr: "socket hang up: connection reset by peer" }] },
			answer("next"),
		]);
		await withPi(w, {}, async (pi) => {
			for (const word of ["limit", "crash"]) {
				await pi.prompt(word, { timeoutMs: 60_000 });
				await sleep(3_000);
				assert.equal(prompts(w).filter((entry) => lastBlock(entry) === word).length, 1, `${word} was sent again`);
				const messages = await pi.messages();
				assert.equal(lastAssistant(messages).stopReason, "error", JSON.stringify(messages.map((message) => [message.role, message.stopReason, textOf(message.content).slice(0, 80)])));
			}
			const retries = pi.events.filter((event) => event.type === "auto_retry_start").length;
			console.log(`  (pi attempted ${retries} automatic retries; the bridge refused them)`);
			await pi.prompt("next");
			assert.equal(lastAssistant(await pi.messages()).stopReason, "stop");
		});
	},

	async "a restarted pi resumes the same native conversation without a handoff"() {
		const w = world("restart", [answer("one"), answer("two")]);
		const file = await withPi(w, {}, async (pi) => {
			await pi.prompt("one");
			return (await pi.state()).sessionFile;
		});
		await withPi(w, { session: file }, async (pi) => {
			await pi.prompt("two");
			assert.equal(lastAssistant(await pi.messages()).stopReason, "stop");
		});
		const opened = agyReceived(w, "session/new");
		const resumed = agyReceived(w, "session/resume");
		assert.equal(opened.length, 1);
		assert.equal(resumed.length, 1);
		assert.equal(resumed[0].params.sessionId, opened[0].params ? prompts(w)[0].params.sessionId : undefined);
		assert.deepEqual(promptTexts(prompts(w)[1]), ["two"]);
	},

	async "a rewind in the session tree starts a new conversation with only the branch's history"() {
		const w = world("rewind", [answer("A"), answer("B"), answer("C"), answer("D")]);
		await withPi(w, {}, async (pi) => {
			await pi.prompt("A");
			await pi.prompt("B");
			const entries = (await pi.command({ type: "get_entries" })).data.entries;
			const answerA = entries.find((entry) => entry.type === "message" && entry.message.role === "assistant" && textOf(entry.message.content) === "answer A");
			const answerB = entries.find((entry) => entry.type === "message" && entry.message.role === "assistant" && textOf(entry.message.content) === "answer B");
			await pi.prompt(`/test-goto ${answerA.id}`);
			await pi.prompt("C");
			const opened = agyReceived(w, "session/new");
			assert.equal(opened.length, 2);
			const c = prompts(w).at(-1);
			assert.notEqual(c.params.sessionId, prompts(w)[0].params.sessionId);
			const handoff = promptTexts(c)[0];
			assert.match(handoff, /answer A/);
			assert.doesNotMatch(handoff, /answer B/);
			assert.equal(lastBlock(c), "C");
			// Back on B's branch, the first conversation is still at its tip.
			await pi.prompt(`/test-goto ${answerB.id}`);
			await pi.prompt("D");
			const d = prompts(w).at(-1);
			assert.equal(d.params.sessionId, prompts(w)[0].params.sessionId);
			assert.deepEqual(promptTexts(d), ["D"]);
		});
	},

	async "a forked session file starts a new conversation with only the branch's history"() {
		const w = world("fork", [answer("A"), answer("B"), answer("C")]);
		await withPi(w, {}, async (pi) => {
			await pi.prompt("A");
			await pi.prompt("B");
			const entries = (await pi.command({ type: "get_entries" })).data.entries;
			const userB = entries.find((entry) => entry.type === "message" && entry.message.role === "user" && textOf(entry.message.content) === "B");
			const forked = await pi.command({ type: "fork", entryId: userB.id });
			assert.equal(forked.success, true);
			await pi.prompt("C");
			const c = prompts(w).at(-1);
			assert.notEqual(c.params.sessionId, prompts(w)[0].params.sessionId);
			assert.match(promptTexts(c)[0], /answer A/);
			assert.doesNotMatch(promptTexts(c)[0], /answer B/);
		});
	},

	async "a crash during a turn makes the next pi start a new conversation"() {
		const w = world("crash", [answer("A"), { match: "^slow$", steps: [{ text: "native B started" }, { waitMs: 4_000 }, { text: "late" }] }, answer("C")]);
		const pi = new Pi(w);
		await pi.prompt("A");
		const file = (await pi.state()).sessionFile;
		await pi.command({ type: "prompt", message: "slow" });
		await waitFor(() => prompts(w).length === 2, 10_000, "the second prompt");
		await pi.kill();
		await withPi(w, { session: file }, async (next) => {
			await next.prompt("C", { timeoutMs: 60_000 });
			const c = prompts(w).at(-1);
			assert.equal(agyReceived(w, "session/resume").length, 0, "resumed a conversation that moved on");
			assert.notEqual(c.params.sessionId, prompts(w)[0].params.sessionId);
			assert.match(promptTexts(c)[0], /answer A/);
		});
	},

	async "switching to another model and back keeps a real transcript and hands over the news"() {
		const w = world("switch", [{ match: "^A$", steps: [{ native: { name: "view_file", title: "Read a.txt", output: "FILE CONTENTS" } }, { text: "answer A" }] }, answer("back")]);
		await withPi(w, {}, async (pi) => {
			await pi.prompt("A");
			await pi.command({ type: "set_model", ...ECHO });
			await pi.prompt("hello echo");
			await pi.prompt('FAKE_CALL probe_tool {"word":"w"}');
			const seen = readJsonl(w.modelLog);
			const first = seen[0];
			assert.ok(!first.tools.includes("agy_action"), "agy_action reached another model's tool list");
			assert.ok(first.messages.some((message) => message.role === "toolResult" && message.toolName === "agy_action" && message.text === "FILE CONTENTS"));
			assert.ok(first.messages.some((message) => message.provider === "antigravity" && message.text === "answer A"));
			await pi.command({ type: "set_model", ...HYDROGEN });
			await pi.prompt("back");
			const back = prompts(w).at(-1);
			assert.equal(back.params.sessionId, prompts(w)[0].params.sessionId);
			const [handoff, words] = promptTexts(back);
			assert.match(handoff, /did not see/);
			assert.match(handoff, /fake: hello echo/);
			assert.match(handoff, /probe ok: w/);
			assert.doesNotMatch(handoff, /answer A/);
			assert.equal(words, "back");
			assert.equal(lastAssistant(await pi.messages()).stopReason, "stop");
		});
	},

	async "compaction with an Antigravity model is refused and never reaches agy"() {
		const w = world("compact", [answer("A"), answer("B"), answer("C")]);
		writeFileSync(join(w.agentDir, "settings.json"), JSON.stringify({ compaction: { keepRecentTokens: 1 } }));
		await withPi(w, {}, async (pi) => {
			for (const word of ["A", "B", "C"]) await pi.prompt(word);
			const result = await pi.command({ type: "compact" }, 60_000);
			assert.equal(result.success, false, JSON.stringify(result));
			assert.match(result.error, /only as the session's agent/);
			assert.match(result.error, /\/compact-with-model/);
			assert.equal(prompts(w).length, 3);
			const entries = (await pi.command({ type: "get_entries" })).data.entries;
			assert.ok(!entries.some((entry) => entry.type === "compaction"), "the session changed");
			console.log(`  (pi said: ${result.error})`);
		});
	},

	async "a turn that agy moves to another model, Gemini or not, stops"() {
		const w = world("guard", [{ match: "^go$", steps: [{ text: "x" }, { switchModel: "claude-x" }, { waitMs: 300 }, { text: "more" }] }]);
		await withPi(w, {}, async (pi) => {
			await pi.prompt("go");
			const last = lastAssistant(await pi.messages());
			assert.equal(last.stopReason, "error");
			assert.match(last.errorMessage, /only the Gemini model you chose/);
		});
		const neon = world("guard3", [{ match: "^go$", steps: [{ text: "x" }, { switchModel: "gemini-4-neon" }, { waitMs: 300 }, { text: "more" }] }]);
		await withPi(neon, {}, async (pi) => {
			await pi.prompt("go");
			const last = lastAssistant(await pi.messages());
			assert.equal(last.stopReason, "error");
			assert.match(last.errorMessage, /from gemini-4-hydrogen to gemini-4-neon/);
			assert.doesNotMatch(textOf(last.content), /more/);
		});
		const forced = world("guard2", [answer("go")], { forceModel: "claude-x" });
		await withPi(forced, {}, async (pi) => {
			await pi.prompt("go");
			const last = lastAssistant(await pi.messages());
			assert.equal(last.stopReason, "error");
			assert.match(last.errorMessage, /did not switch/);
			assert.equal(prompts(forced).length, 0);
		});
	},

	async "work agy starts on its own between turns is cancelled and the program stops"() {
		const w = world("idle", [{ match: "^idle$", steps: [{ text: "ok" }, { afterEnd: { delayMs: 300 } }] }, answer("next")]);
		await withPi(w, {}, async (pi) => {
			await pi.prompt("idle");
			await waitFor(() => agyReceived(w, "session/cancel").length === 1, 5_000, "session/cancel");
			const before = assistants(await pi.messages()).length;
			await pi.prompt("next");
			const messages = await pi.messages();
			assert.equal(assistants(messages).length, before + 1, "the check-in reached the session");
			assert.ok(!messages.some((message) => textOf(message.content).includes("checking in")));
			assert.equal(agyReceived(w, "session/resume").length, 1, "the next turn should resume in a new program");
		});
	},

	async "a timer frees pi when the model stops, and its firing wakes pi with the agent's work"() {
		// agy's step after the timer call starts late: no park while the model has not spoken.
		const arm = { match: "^arm$", steps: [{ timer: { ms: 3_000, seconds: 420, prompt: "check sunny", fire: [{ text: "PONG" }, { context: 6000 }] } }, { waitMs: 800 }, { text: "ARMED" }, { context: 5000 }] };
		const w = world("timer", [arm]);
		await withPi(w, { envMore: { AGY_BRIDGE_QUIET_MS: "300" } }, async (pi) => {
			const started = Date.now();
			await pi.prompt("arm");
			assert.ok(Date.now() - started < 2_800, "pi was free before the timer fired");
			let messages = await pi.messages();
			const row = messages.find((message) => message.role === "toolResult" && message.toolName === "agy_action");
			assert.equal(textOf(row.content), "Timer requested: 7 min. Antigravity continues when it fires.");
			assert.equal(row.isError, false);
			assert.equal(textOf(lastAssistant(messages).content), "ARMED");
			assert.equal(lastAssistant(messages).stopReason, "stop");
			const from = pi.events.length;
			await pi.waitEvent((event) => event.type === "agent_settled", { from, timeoutMs: 10_000 });
			messages = await pi.messages();
			const wake = messages.find((message) => message.role === "custom");
			assert.equal(wake.customType, "antigravity-timer");
			assert.equal(textOf(wake.content), "Antigravity timer fired: check sunny");
			assert.equal(textOf(lastAssistant(messages).content), "PONG");
			assert.equal(lastAssistant(messages).stopReason, "stop");
			assert.equal(lastAssistant(messages).usage.totalTokens, 6000);
			assert.equal(prompts(w).length, 1, "the wake message never goes to agy");
			assert.equal(agyReceived(w, "session/cancel").length, 0);
			// The next message is a normal turn.
			await pi.prompt("after");
			assert.equal(lastBlock(prompts(w).at(-1)), "after");
			assert.equal(textOf(lastAssistant(await pi.messages()).content), "ok");
		});
	},

	async "a message while a timer waits goes to agy as a steer, and the timer still fires"() {
		// The reply starts later than the quiet time: the step that ended before the steer does not count.
		const arm = { match: "^arm$", steps: [{ timer: { ms: 4_000, prompt: "check", replyMs: 800, fire: [{ text: "PONG" }, { context: 6000 }] } }, { text: "ARMED" }, { context: 5000 }] };
		const w = world("timer-steer", [arm]);
		await withPi(w, { envMore: { AGY_BRIDGE_QUIET_MS: "300" } }, async (pi) => {
			await pi.prompt("arm");
			await pi.prompt("hello");
			let messages = await pi.messages();
			assert.equal(textOf(lastAssistant(messages).content), "reply: hello");
			assert.ok(!messages.some((message) => message.role === "custom"), "the reply to the steer needed no wake");
			assert.deepEqual(readJsonl(w.agyLog).filter((entry) => entry.event === "steer").map((entry) => entry.text), ["hello"]);
			const from = pi.events.length;
			await pi.waitEvent((event) => event.type === "agent_settled", { from, timeoutMs: 10_000 });
			messages = await pi.messages();
			assert.equal(textOf(lastAssistant(messages).content), "PONG");
			assert.ok(readJsonl(w.agyLog).some((entry) => entry.event === "timer_fired"));
			assert.equal(agyReceived(w, "session/cancel").length, 0);
		});
	},

	async "a rewind while a timer waits never joins the parked turn, and the new branch starts fresh"() {
		const arm = { match: "^arm$", steps: [{ timer: { ms: 5_000, prompt: "check" } }, { text: "ARMED" }, { context: 5000 }] };
		const w = world("timer-rewind", [answer("A"), arm, answer("C")]);
		await withPi(w, { envMore: { AGY_BRIDGE_QUIET_MS: "300" } }, async (pi) => {
			await pi.prompt("A");
			await pi.prompt("arm");
			const entries = (await pi.command({ type: "get_entries" })).data.entries;
			const answerA = entries.find((entry) => entry.type === "message" && entry.message.role === "assistant" && textOf(entry.message.content) === "answer A");
			await pi.prompt(`/test-goto ${answerA.id}`);
			await waitFor(() => agyReceived(w, "session/cancel").length === 1, 2_000, "cancel before the next prompt");
			await pi.prompt("C");
			assert.equal(readJsonl(w.agyLog).filter((entry) => entry.event === "steer").length, 0);
			assert.equal(agyReceived(w, "session/cancel").length, 1, "the parked turn is stopped");
			const c = prompts(w).at(-1);
			assert.notEqual(c.params.sessionId, prompts(w)[0].params.sessionId);
			assert.doesNotMatch(promptTexts(c).join("\n"), /ARMED/);
			assert.equal(textOf(lastAssistant(await pi.messages()).content), "answer C");
		});
	},

	async "changed instructions while a timer waits stop the old prompt"() {
		const arm = { match: "^arm$", steps: [{ timer: { ms: 10_000 } }, { text: "ARMED" }, { context: 5000 }] };
		const w = world("timer-setup", [arm, answer("new")]);
		await withPi(w, { args: ["-nc", "-ns", "-np"], envMore: { AGY_BRIDGE_QUIET_MS: "300", FAKE_MARKER: "1" } }, async (pi) => {
			await pi.prompt("arm");
			await pi.prompt("/test-marker-off");
			await pi.prompt("new");
			assert.equal(agyReceived(w, "session/cancel").length, 1);
			assert.notEqual(prompts(w)[0].params.sessionId, prompts(w).at(-1).params.sessionId);
			assert.equal(textOf(lastAssistant(await pi.messages()).content), "answer new");
		});
	},

	async "a wake is known by its type: the person's copy of its text goes to agy, and a handoff leaves wakes out"() {
		const arm = { match: "^arm$", steps: [{ timer: { ms: 1_500, prompt: "check", fire: [{ text: "PONG" }, { context: 6000 }] } }, { text: "ARMED" }, { context: 5000 }] };
		const w = world("timer-wake-type", [arm]);
		await withPi(w, { args: ["-nc", "-ns", "-np"], envMore: { AGY_BRIDGE_QUIET_MS: "300", FAKE_MARKER: "1" } }, async (pi) => {
			await pi.prompt("arm");
			await pi.waitEvent((event) => event.type === "agent_settled", { from: pi.events.length, timeoutMs: 10_000 });
			assert.equal(textOf(lastAssistant(await pi.messages()).content), "PONG");
			await pi.prompt("Antigravity timer fired: check");
			assert.equal(lastBlock(prompts(w).at(-1)), "Antigravity timer fired: check");
			// Changed instructions start a new conversation with the branch's history.
			await pi.prompt("/test-marker-off");
			await pi.prompt("three");
			const handoff = promptTexts(prompts(w).at(-1)).join("\n");
			assert.match(handoff, /PONG/);
			assert.equal(handoff.split("Antigravity timer fired: check").length - 1, 1, "only the person's own copy is in the handoff");
		});
	},

	async "a slow stream observer does not park a turn in the middle of a step"() {
		const arm = {
			match: "^arm$",
			steps: [{ timer: { ms: 4_000, prompt: "check" } }, { text: "working" }, { context: 5000 }, { native: { name: "view_file", output: "FILE" } }, { text: "ARMED" }, { context: 5000 }],
		};
		const w = world("timer-observer", [arm]);
		await withPi(w, { envMore: { AGY_BRIDGE_QUIET_MS: "100", FAKE_OBSERVER: "1" } }, async (pi) => {
			await pi.prompt("arm");
			const messages = await pi.messages();
			assert.ok(!messages.some((message) => message.role === "custom"), "no wake in the middle of the step");
			assert.equal(textOf(lastAssistant(messages).content), "ARMED");
			assert.ok(messages.some((message) => message.role === "toolResult" && textOf(message.content) === "FILE"));
		});
	},

	async "a message whose join hook outlasts the parked turn is not sent and not recorded"() {
		// The hook waits 3 s; the timer fires meanwhile and agy ends the prompt with no new work.
		const arm = { match: "^arm$", steps: [{ timer: { ms: 1_500, prompt: "check" } }, { text: "ARMED" }, { context: 5000 }] };
		const w = world("timer-hook", [arm, answer("again")]);
		await withPi(w, { envMore: { AGY_BRIDGE_QUIET_MS: "300", FAKE_PAYLOAD: "slow" } }, async (pi) => {
			await pi.prompt("arm");
			await pi.prompt("hello");
			assert.match(lastAssistant(await pi.messages()).errorMessage, /Nothing was sent/);
			assert.ok(!prompts(w).some((entry) => promptTexts(entry).includes("hello")));
			const sent = JSON.parse(readFileSync(join(w.root, "tips", readdirSync(join(w.root, "tips")).find((name) => name.startsWith("sent-"))), "utf8"));
			assert.equal(sent.sent.length, 1, "only arm is recorded");
			await pi.prompt("again");
			assert.equal(textOf(lastAssistant(await pi.messages()).content), "answer again");
		});
	},

	async "permissions: one-time grants inside a turn only, never persistent, nothing when idle"() {
		const w = world("permission", [
			{
				match: "^go$",
				steps: [
					{ native: { name: "run_command", title: "Run once", output: "ran" } },
					{ native: { name: "run_command", title: "Run always", output: "ran", options: [{ optionId: "always", name: "Always allow", kind: "allow_always" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] } },
					{ native: { name: "run_command", title: "Run only always", output: "ran", options: [{ optionId: "always", name: "Always allow", kind: "allow_always" }] } },
					{ text: "done" },
					{ afterEnd: { delayMs: 300, permission: true } },
				],
			},
		]);
		await withPi(w, {}, async (pi) => {
			await pi.prompt("go");
			await waitFor(() => readJsonl(w.agyLog).filter((entry) => entry.event === "permission").length === 4, 5_000, "four permission answers");
			const outcomes = readJsonl(w.agyLog).filter((entry) => entry.event === "permission").map((entry) => entry.outcome.outcome === "selected" ? entry.outcome.optionId : entry.outcome.outcome);
			assert.deepEqual(outcomes, ["allow", "deny", "cancelled", "cancelled"]);
			await waitFor(() => agyReceived(w, "session/cancel").length === 1, 5_000, "session/cancel for the idle request");
		});
	},

	async "an abort while the bridge configures agy sends no prompt and keeps the conversation"() {
		const w = world("configabort", [answer("A"), answer("B"), answer("after")], { configDelayMs: 1_500 });
		await withPi(w, {}, async (pi) => {
			await pi.prompt("A", { timeoutMs: 60_000 });
			await pi.command({ type: "set_thinking_level", level: "high" });
			const from = pi.events.length;
			await pi.command({ type: "prompt", message: "B" });
			await waitFor(() => agyReceived(w, "session/set_config_option").length === 3, 10_000, "the delayed thought_level change");
			await pi.command({ type: "abort" });
			await pi.waitEvent((event) => event.type === "agent_settled", { from });
			await sleep(2_000);
			assert.deepEqual(prompts(w).map(lastBlock), ["A"]);
			assert.equal(lastAssistant(await pi.messages()).stopReason, "aborted");
			await pi.prompt("after", { timeoutMs: 60_000 });
			assert.equal(agyReceived(w, "session/new").length, 1, "the abort lost the conversation");
			assert.equal(lastBlock(prompts(w).at(-1)), "after");
		});
	},

	async "a tip that cannot be claimed starts a new conversation"() {
		const w = world("readonly", [answer("A"), answer("B")]);
		await withPi(w, {}, async (pi) => {
			await pi.prompt("A");
			const tips = join(w.root, "tips");
			for (const name of readdirSync(tips).filter((file) => /^[0-9a-f]{24}$/.test(file))) chmodSync(join(tips, name), 0o444);
			await pi.prompt("B");
			assert.equal(agyReceived(w, "session/new").length, 2);
			assert.match(promptTexts(prompts(w).at(-1))[0], /answer A/);
			for (const name of readdirSync(tips)) chmodSync(join(tips, name), 0o666);
		});
	},

	async "a bare pi sends no section of its own to agy"() {
		// With no extensions, context files, skills or templates, every section is pi's own.
		const w = world("bare", [answer("hi")]);
		await withPi(w, { args: ["-nc", "-ns", "-np"] }, async (pi) => {
			await pi.prompt("hi");
			const system = (await pi.messages())[0];
			const guide = agyReceived(w, "session/new")[0].params._meta.antigravity.systemPrompt.append;
			for (const [name, text] of Object.entries(system.sections ?? {})) {
				assert.ok(!guide.includes(String(text).trim()), `pi's own section "${name}" reached agy; add it to PI_OWN_SECTIONS`);
			}
			assert.match(guide, /^<host_tools>/, `the guide holds more than the bridge note:
${guide.slice(0, 300)}`);
		});
	},

	async "a pi restart with changed instructions starts a new conversation"() {
		const w = world("restartsetup", [answer("one"), answer("two")]);
		const file = await withPi(w, { args: ["-nc", "-ns", "-np"], envMore: { FAKE_MARKER: "1" } }, async (pi) => {
			await pi.prompt("one");
			return (await pi.state()).sessionFile;
		});
		await withPi(w, { session: file, args: ["-nc", "-ns", "-np"] }, async (pi) => {
			await pi.prompt("two");
		});
		assert.equal(agyReceived(w, "session/resume").length, 0);
		assert.equal(agyReceived(w, "session/new").length, 2);
		assert.match(promptTexts(prompts(w).at(-1))[0], /answer one/);
	},

	async "changed instructions start a new conversation; a removed tool alone resumes"() {
		const w = world("marker", [answer("one"), answer("two"), answer("three")]);
		await withPi(w, { args: ["-nc", "-ns", "-np"], envMore: { FAKE_MARKER: "1" } }, async (pi) => {
			await pi.prompt("one");
			const first = agyReceived(w, "session/new")[0].params._meta.antigravity.systemPrompt.append;
			assert.match(first, /house word is BLUE/);
			assert.match(first, /pet is a CAT/);
			assert.ok(readJsonl(w.agyLog).find((entry) => entry.event === "tools").tools.includes("marker_tool"));
			// A tool change alone: agy replaces tools on resume, so the conversation goes on.
			await pi.prompt("/test-tool-off");
			await pi.prompt("two");
			assert.equal(agyReceived(w, "session/resume").length, 1);
			assert.ok(!readJsonl(w.agyLog).filter((entry) => entry.event === "tools").at(-1).tools.includes("marker_tool"));
			assert.deepEqual(promptTexts(prompts(w).at(-1)), ["two"]);
			// Changed instructions: agy would keep the old guide, so a new conversation starts.
			await pi.prompt("/test-marker-off");
			await pi.prompt("three");
			const opened = agyReceived(w, "session/new");
			assert.equal(opened.length, 2);
			const second = opened[1].params._meta.antigravity.systemPrompt.append;
			assert.match(second, /house word is GREEN/);
			assert.doesNotMatch(second, /BLUE|CAT/);
			const three = prompts(w).at(-1);
			assert.notEqual(three.params.sessionId, prompts(w)[0].params.sessionId);
			assert.match(promptTexts(three)[0], /answer two/);
			assert.equal(lastBlock(three), "three");
		});
	},

	async "the person's agy settings reach the bridge's data folder before agy starts"() {
		const w = world("usersettings", [answer("hi")]);
		writeFileSync(join(w.root, "user-config.json"), JSON.stringify({ userSettings: { permissionPreset: "AGENT_PERMISSION_PRESET_TURBO", fontSize: 16 } }));
		const copied = () => JSON.parse(readFileSync(join(w.root, "gemini", "config", "config.json"), "utf8")).userSettings;
		await withPi(w, {}, async (pi) => {
			await pi.prompt("hi");
			assert.deepEqual(copied(), { permissionPreset: "AGENT_PERMISSION_PRESET_TURBO" });
		});
		// The person resets the app by deleting its config; the next start drops the copy.
		rmSync(join(w.root, "user-config.json"));
		await withPi(w, {}, async (pi) => {
			await pi.prompt("hi");
			assert.deepEqual(copied(), {});
		});
	},

	async "unreadable agy settings stop the start: no program, no prompt, the old copy kept"() {
		const w = world("badsettings", [answer("hi"), answer("again")]);
		const source = join(w.root, "user-config.json");
		const target = join(w.root, "gemini", "config", "config.json");
		writeFileSync(source, JSON.stringify({ userSettings: { permissionPreset: "AGENT_PERMISSION_PRESET_TURBO", enableTerminalSandbox: false } }));
		await withPi(w, {}, async (pi) => {
			await pi.prompt("hi");
		});
		const copy = readFileSync(target, "utf8");
		const starts = readJsonl(w.agyLog).filter((entry) => entry.event === "start").length;
		writeFileSync(source, "{ not json");
		await withPi(w, {}, async (pi) => {
			await pi.prompt("again");
			const last = lastAssistant(await pi.messages());
			assert.equal(last.stopReason, "error");
			assert.match(last.errorMessage, /could not read your agy settings/);
		});
		assert.equal(readJsonl(w.agyLog).filter((entry) => entry.event === "start").length, starts, "agy started");
		assert.deepEqual(prompts(w).map(lastBlock), ["hi"]);
		assert.equal(readFileSync(target, "utf8"), copy);
	},

	async "a version agy no longer offers runs the newest of its family, and pi lists the new one"() {
		const w = world("catalog", [answer("hi")], { catalog: ["gemini-5-hydrogen", "gemini-6-hydrogen-preview", "gemini-7-neon"] });
		await withPi(w, {}, async (pi) => {
			const ids = async () => (await pi.command({ type: "get_available_models" })).data.models.filter((model) => model.provider === "antigravity").map((model) => `${model.id} ${model.name}`);
			assert.deepEqual(await ids(), ["gemini-4-neon Gemini 4 Neon", "gemini-4-hydrogen Gemini 4 Hydrogen"]);
			await pi.prompt("hi");
			assert.equal(lastAssistant(await pi.messages()).stopReason, "stop");
			assert.deepEqual(await ids(), ["gemini-7-neon Gemini 7 Neon", "gemini-5-hydrogen Gemini 5 Hydrogen"]);
		});
		assert.deepEqual(agyReceived(w, "session/set_config_option")[0].params, { sessionId: prompts(w)[0].params.sessionId, configId: "model", value: "gemini-5-hydrogen" });
		// The next start lists the saved catalog's models.
		await withPi(w, {}, async (pi) => {
			const listed = (await pi.command({ type: "get_available_models" })).data.models.filter((model) => model.provider === "antigravity").map((model) => model.id);
			assert.deepEqual(listed, ["gemini-7-neon", "gemini-5-hydrogen"]);
		});
	},

	async "pi offers only medium and high thinking"() {
		const w = world("levels", []);
		await withPi(w, {}, async (pi) => {
			assert.deepEqual((await pi.command({ type: "get_available_thinking_levels" })).data.levels, ["medium", "high"]);
		});
	},

	async "a model that agy offers runs as named"() {
		const w = world("exact", [answer("hi")], { catalog: ["gemini-4-hydrogen", "gemini-5-hydrogen", "gemini-4-neon"] });
		await withPi(w, {}, async (pi) => {
			await pi.prompt("hi");
		});
		assert.equal(agyReceived(w, "session/set_config_option")[0].params.value, "gemini-4-hydrogen");
	},

	async "an unclear or missing family fails before any prompt"() {
		for (const [name, catalog, words] of [
			["ambiguous", ["gemini-5-hydrogen", "gemini-5.0-hydrogen"], /more than one newest/],
			["missing", ["gemini-5-neon"], /offers no Gemini hydrogen model/],
		]) {
			const w = world(name, [answer("hi")], { catalog });
			await withPi(w, {}, async (pi) => {
				await pi.prompt("hi");
				const last = lastAssistant(await pi.messages());
				assert.equal(last.stopReason, "error");
				assert.match(last.errorMessage, words);
			});
			assert.equal(prompts(w).length, 0);
			assert.equal(agyReceived(w, "session/set_config_option").length, 0);
		}
	},

	async "a resume that reports no catalog uses the last one agy reported"() {
		const w = world("nocatalog", [answer("one"), answer("two")], { resumeWithoutOptions: true });
		const file = await withPi(w, {}, async (pi) => {
			await pi.prompt("one");
			return (await pi.state()).sessionFile;
		});
		await withPi(w, { session: file }, async (pi) => {
			await pi.prompt("two");
			assert.equal(lastAssistant(await pi.messages()).stopReason, "stop");
		});
		assert.equal(agyReceived(w, "session/resume").length, 1);
		assert.deepEqual(prompts(w).map(lastBlock), ["one", "two"]);
	},

	async "after a compaction removed every Antigravity message, a new conversation starts from the summary"() {
		const w = world("compacted", [answer("A"), answer("C")]);
		writeFileSync(join(w.agentDir, "settings.json"), JSON.stringify({ compaction: { keepRecentTokens: 1 } }));
		await withPi(w, {}, async (pi) => {
			await pi.prompt("A");
			await pi.command({ type: "set_model", ...ECHO });
			await pi.prompt("B");
			await pi.prompt("B2");
			const compacted = await pi.command({ type: "compact" }, 60_000);
			assert.equal(compacted.success, true, JSON.stringify(compacted));
			const context = (await pi.messages()).filter((message) => message.role !== "system");
			assert.ok(!context.some((message) => message.provider === "antigravity"), "the compaction kept the Antigravity answer");
			await pi.command({ type: "set_model", ...HYDROGEN });
			await pi.prompt("C");
		});
		assert.equal(agyReceived(w, "session/new").length, 2);
		assert.equal(agyReceived(w, "session/resume").length, 0);
		const c = prompts(w).at(-1);
		assert.notEqual(c.params.sessionId, prompts(w)[0].params.sessionId);
		assert.match(promptTexts(c)[0], /Earlier conversation/);
		assert.equal(lastBlock(c), "C");
	},

	async "a one-off call with the session's id never reaches agy"() {
		const w = world("oneoff", [answer("hi")]);
		await withPi(w, {}, async (pi) => {
			await pi.prompt("hi");
			await pi.prompt("/test-oneoff");
			const result = await waitFor(() => readJsonl(w.modelLog).find((entry) => entry.oneoff), 10_000, "the one-off answer");
			assert.equal(result.oneoff, "error");
			assert.match(result.error, /only as the session's agent/);
		});
		assert.deepEqual(prompts(w).map(lastBlock), ["hi"]);
	},

	async "pi's retry after a tool result never sends the turn again"() {
		const w = world("retrytool", [{ match: "^work$", noUsage: true, steps: [{ native: { name: "view_file", output: "x" } }, { text: "Error: 429 RESOURCE_EXHAUSTED" }] }, answer("next")]);
		await withPi(w, {}, async (pi) => {
			await pi.prompt("work", { timeoutMs: 60_000 });
			await sleep(3_000);
			assert.equal(prompts(w).length, 1, "agy got another prompt");
			assert.equal(lastAssistant(await pi.messages()).stopReason, "error");
			await pi.prompt("next");
			assert.deepEqual(prompts(w).map(lastBlock), ["work", "next"]);
		});
	},

	async "after a crash, the message agy already got goes back only as history"() {
		const w = world("crashreplay", [answer("A"), { match: "^slow$", steps: [{ text: "started" }, { waitMs: 4_000 }] }, answer("C")]);
		const pi = new Pi(w);
		await pi.prompt("A");
		const file = (await pi.state()).sessionFile;
		await pi.command({ type: "prompt", message: "slow" });
		await waitFor(() => prompts(w).length === 2, 10_000, "the second prompt");
		await pi.kill();
		await withPi(w, { session: file }, async (next) => {
			await next.prompt("C", { timeoutMs: 60_000 });
		});
		const c = prompts(w).at(-1);
		const [handoff, ...rest] = promptTexts(c);
		assert.deepEqual(rest, ["C"], "slow went out again as an instruction");
		assert.match(handoff, /slow[\s\S]*result is unknown/);
		assert.equal(prompts(w).filter((entry) => lastBlock(entry) === "slow").length, 1);
	},

	async "no permission or tool call counts once agy's prompt is over, even while pi still drains it"() {
		const w = world("drain", [{ match: "^go$", steps: [{ mcp: { tool: "slow_tool", args: { ms: 1_500 } } }, { text: "done" }, { afterEnd: { delayMs: 100, permission: true } }] }]);
		await withPi(w, { envMore: { AGY_BRIDGE_RELAY_MS: "300" } }, async (pi) => {
			await pi.prompt("go");
			const permission = await waitFor(() => readJsonl(w.agyLog).find((entry) => entry.event === "permission"), 5_000, "the permission answer");
			assert.equal(permission.outcome.outcome, "cancelled");
		});
	},

	async "a new message right after an abort waits for agy to settle and never becomes a steer"() {
		const w = world("abortsteer", [{ match: "^hang$", steps: [{ text: "working" }, { waitForCancel: true }] }, answer("B")], { cancelDelayMs: 1_500 });
		await withPi(w, {}, async (pi) => {
			const from = pi.events.length;
			await pi.command({ type: "prompt", message: "hang" });
			await pi.waitEvent((event) => event.type === "message_update" && event.assistantMessageEvent?.type === "text_delta", { from });
			await pi.command({ type: "abort" });
			await pi.prompt("B", { timeoutMs: 60_000 });
			assert.equal(lastAssistant(await pi.messages()).stopReason, "stop");
		});
		assert.equal(readJsonl(w.agyLog).filter((entry) => entry.event === "steer").length, 0, "B joined the aborted turn");
		assert.deepEqual(prompts(w).map(lastBlock), ["hang", "B"]);
	},

	async "the model is checked after every setting and after updates between turns"() {
		const thought = world("thoughtmodel", [answer("hi")], { thoughtSwitchesModel: "claude-x" });
		await withPi(thought, {}, async (pi) => {
			await pi.prompt("hi");
			assert.match(lastAssistant(await pi.messages()).errorMessage, /runs claude-x instead of gemini-4-hydrogen/);
		});
		assert.equal(prompts(thought).length, 0);
		const idle = world("idlemodel", [{ match: "^one$", steps: [{ text: "ok" }, { afterEnd: { delayMs: 100, switchModel: "claude-x" } }] }, answer("two")]);
		await withPi(idle, {}, async (pi) => {
			await pi.prompt("one");
			await sleep(500);
			await pi.prompt("two");
			assert.equal(lastAssistant(await pi.messages()).stopReason, "stop");
		});
		const modelSets = agyReceived(idle, "session/set_config_option").filter((entry) => entry.params.configId === "model");
		assert.equal(modelSets.length, 2, "the bridge trusted its old model check");
	},

	async "agy gets no Google or OAuth variables, and keeps the others"() {
		const w = world("env", [answer("hi")]);
		await withPi(w, { envMore: { CLOUDSDK_AUTH_ACCESS_TOKEN: "x", GOOGLE_OAUTH_ACCESS_TOKEN: "x", MY_OAUTH_TOKEN: "x", GEMINI_API_KEY: "x", MY_TOOL_HOME: "kept" } }, async (pi) => {
			await pi.prompt("hi");
		});
		const keys = readJsonl(w.agyLog).find((entry) => entry.event === "start").envKeys;
		for (const name of ["CLOUDSDK_AUTH_ACCESS_TOKEN", "GOOGLE_OAUTH_ACCESS_TOKEN", "MY_OAUTH_TOKEN", "GEMINI_API_KEY"]) assert.ok(!keys.includes(name), `${name} reached agy`);
		assert.ok(keys.includes("MY_TOOL_HOME"));
	},

	async "without the agy_action tool the turn fails before anything is sent"() {
		const w = world("notools", [answer("hi")]);
		await withPi(w, { args: ["--tools", "read"] }, async (pi) => {
			await pi.prompt("hi");
			assert.match(lastAssistant(await pi.messages()).errorMessage, /needs pi's agy_action tool/);
		});
		assert.equal(prompts(w).length, 0);
	},

	async "extensions see each request and may replace the prompt with valid blocks"() {
		const w = world("payload", [answer("hi"), { match: "^REPLACED$", steps: [{ text: "replaced ok" }] }]);
		await withPi(w, {}, async (pi) => {
			await pi.prompt("hi");
		});
		const seen = readJsonl(w.payloadLog);
		assert.deepEqual(seen.at(-1).prompt.map((block) => block.text), ["hi"]);
		const replaced = world("payload2", [{ match: "^REPLACED$", steps: [{ text: "replaced ok" }] }]);
		await withPi(replaced, { envMore: { FAKE_PAYLOAD: "replace" } }, async (pi) => {
			await pi.prompt("hi");
			assert.match(textOf(lastAssistant(await pi.messages()).content), /replaced ok/);
		});
		const invalid = world("payload3", [answer("hi")]);
		await withPi(invalid, { envMore: { FAKE_PAYLOAD: "invalid" } }, async (pi) => {
			await pi.prompt("hi");
			assert.match(lastAssistant(await pi.messages()).errorMessage, /cannot send/);
		});
		assert.equal(prompts(invalid).length, 0);
	},

	async "audio blocks require ACP audio support"() {
		const supported = world("audio", [answer("hi")], { audio: true });
		await withPi(supported, { envMore: { FAKE_PAYLOAD: "audio" } }, (pi) => pi.prompt("hi"));
		assert.equal(readJsonl(supported.payloadLog).at(-1).supportsAudio, true);
		assert.deepEqual(prompts(supported)[0].params.prompt.at(-1), { type: "audio", mimeType: "audio/wav", data: "UklGRg==" });
		const other = world("noaudio", [answer("hi")]);
		await withPi(other, { envMore: { FAKE_PAYLOAD: "audio" } }, async (pi) => {
			await pi.prompt("hi");
			assert.match(lastAssistant(await pi.messages()).errorMessage, /cannot send/);
		});
		assert.equal(prompts(other).length, 0);
	},

	async "a model change while a hook waits stops the prompt before it goes out"() {
		const w = world("hookmodel", [{ match: "^one$", steps: [{ text: "ok" }, { afterEnd: { delayMs: 1_000, switchModel: "claude-x" } }] }, answer("two")]);
		await withPi(w, { envMore: { FAKE_PAYLOAD: "slow" } }, async (pi) => {
			await pi.prompt("one", { timeoutMs: 30_000 });
			await pi.prompt("two", { timeoutMs: 30_000 });
			assert.match(lastAssistant(await pi.messages()).errorMessage, /runs claude-x instead of gemini-4-hydrogen/);
		});
		assert.deepEqual(prompts(w).map(lastBlock), ["one"]);
	},

	async "a steer never goes out after agy changed its model"() {
		const w = world("steermodel", [{ match: "^go$", steps: [{ mcp: { tool: "slow_tool", args: { ms: 2_000 } } }, { text: "done" }, { afterEnd: { delayMs: 100, switchModel: "claude-x" } }] }]);
		await withPi(w, { envMore: { AGY_BRIDGE_RELAY_MS: "300" } }, async (pi) => {
			const from = pi.events.length;
			await pi.command({ type: "prompt", message: "go" });
			await waitFor(() => readJsonl(w.agyLog).some((entry) => entry.event === "unrequested"), 10_000, "the model change");
			assert.equal((await pi.command({ type: "steer", message: "EXTRA" })).success, true);
			await pi.waitEvent((event) => event.type === "agent_end", { from, timeoutMs: 20_000 });
			assert.match(lastAssistant(await pi.messages()).errorMessage, /claude-x/);
		});
		assert.ok(!prompts(w).some((entry) => promptTexts(entry).includes("EXTRA")), "the steer reached claude-x");
	},

	async "a permission request in the same chunk as the prompt's answer is cancelled"() {
		const w = world("samechunk", [{ match: "^go$", steps: [{ text: "done" }, { afterEnd: { sameChunk: true } }] }]);
		await withPi(w, {}, async (pi) => {
			await pi.prompt("go");
			const permission = await waitFor(() => readJsonl(w.agyLog).find((entry) => entry.event === "permission"), 5_000, "the permission answer");
			assert.equal(permission.outcome.outcome, "cancelled");
		});
	},

	async "an unreadable record of sent messages stops sending"() {
		const w = world("sentrecord", [answer("A"), answer("B")]);
		let file;
		await withPi(w, {}, async (pi) => {
			await pi.prompt("A");
			file = (await pi.state()).sessionFile;
		});
		const records = readdirSync(join(w.root, "tips")).filter((name) => name.startsWith("sent-"));
		assert.equal(records.length, 1);
		writeFileSync(join(w.root, "tips", records[0]), '["half');
		await withPi(w, { session: file }, async (pi) => {
			await pi.prompt("B");
			assert.match(lastAssistant(await pi.messages()).errorMessage, /cannot read its record/);
		});
		assert.deepEqual(prompts(w).map(lastBlock), ["A"]);
	},

	async "after an abort, the conversation resumes only once agy confirmed the stop"() {
		const w = world("aborttip", [answer("A"), { match: "^hang$", steps: [{ text: "working" }, { waitForCancel: true }] }, answer("C")], { cancelDelayMs: 7_000 });
		const pi = new Pi(w);
		await pi.prompt("A");
		const file = (await pi.state()).sessionFile;
		const from = pi.events.length;
		await pi.command({ type: "prompt", message: "hang" });
		await pi.waitEvent((event) => event.type === "message_update" && event.assistantMessageEvent?.type === "text_delta", { from });
		await pi.command({ type: "abort" });
		await pi.waitEvent((event) => event.type === "agent_end", { from });
		await pi.kill();
		await withPi(w, { session: file }, async (next) => {
			await next.prompt("C", { timeoutMs: 30_000 });
		});
		assert.equal(agyReceived(w, "session/resume").length, 0, "resumed a conversation whose cancel was not confirmed");
	},

	async "the stopped turn's idle timer never stops the next turn"() {
		const w = world("idlerace", [{ match: "^hang$", steps: [{ text: "working" }, { waitForCancel: true }] }, { match: "^B$", steps: [{ waitMs: 1_500 }, { text: "B done" }] }], { cancelDelayMs: 750 });
		await withPi(w, { envMore: { AGY_BRIDGE_IDLE_MS: "500" } }, async (pi) => {
			const from = pi.events.length;
			await pi.command({ type: "prompt", message: "hang" });
			await pi.waitEvent((event) => event.type === "message_update" && event.assistantMessageEvent?.type === "text_delta", { from });
			await pi.command({ type: "abort" });
			await pi.prompt("B", { timeoutMs: 30_000 });
			const last = lastAssistant(await pi.messages());
			assert.equal(last.stopReason, "stop", last.errorMessage);
		});
	},

	async "a one-off call while pi prepares a turn neither reaches agy nor blocks the turn"() {
		const w = world("oneoffrace", [answer("hi")]);
		await withPi(w, { envMore: { FAKE_ONEOFF_IN_LOOP: "1" } }, async (pi) => {
			await pi.prompt("hi");
			const last = lastAssistant(await pi.messages());
			assert.equal(last.stopReason, "stop", last.errorMessage);
			const result = readJsonl(w.modelLog).find((entry) => entry.oneoff);
			assert.equal(result.oneoff, "error");
		});
		assert.deepEqual(prompts(w).map(lastBlock), ["hi"]);
	},

	async "a model switch during a tool call stops the native turn"() {
		const w = world("switchtool", [{ match: "^go$", steps: [{ mcp: { tool: "slow_tool", args: { ms: 1_500 } } }, { text: "done" }] }]);
		await withPi(w, { envMore: { AGY_BRIDGE_RELAY_MS: "300" } }, async (pi) => {
			const from = pi.events.length;
			await pi.command({ type: "prompt", message: "go" });
			await pi.waitEvent((event) => event.type === "tool_execution_start", { from });
			await pi.command({ type: "set_model", provider: "antigravity", modelId: "gemini-4-neon" });
			await pi.waitEvent((event) => event.type === "agent_settled", { from });
			const last = lastAssistant(await pi.messages());
			assert.equal(last.stopReason, "error");
			assert.match(last.errorMessage, /turn is over/);
		});
		assert.equal(agyReceived(w, "session/cancel").length, 1, "the native turn went on");
		assert.deepEqual(prompts(w).map(lastBlock), ["go"]);
	},

	async "extensions see and may replace a steer, and a replacement needs complete blocks"() {
		const w = world("steerpayload", [{ match: "^REPLACED$", steps: [{ native: { delayMs: 400 } }, { waitForSteer: true }, { echoSteer: true }] }]);
		await withPi(w, { envMore: { FAKE_PAYLOAD: "replace" } }, async (pi) => {
			const from = pi.events.length;
			await pi.command({ type: "prompt", message: "go" });
			assert.equal((await pi.command({ type: "steer", message: "EXTRA" })).success, true);
			await pi.waitEvent((event) => event.type === "agent_settled", { from });
		});
		assert.ok(!prompts(w).some((entry) => JSON.stringify(entry).includes("EXTRA")), "the steer skipped the hook");
		assert.ok(readJsonl(w.payloadLog).some((payload) => payload.toolResults && payload.prompt), "the hook never saw the steer");
		const bad = world("badimage", [answer("hi")]);
		await withPi(bad, { envMore: { FAKE_PAYLOAD: "badimage" } }, async (pi) => {
			await pi.prompt("hi");
			assert.match(lastAssistant(await pi.messages()).errorMessage, /cannot send/);
		});
		assert.equal(prompts(bad).length, 0);
	},

	async "after a crash during a tool call, the instruction goes back marked as unknown"() {
		const w = world("crashtool", [{ match: "^X$", steps: [{ mcp: { tool: "slow_tool", args: { ms: 5_000 } } }, { text: "done" }] }, answer("C")]);
		const pi = new Pi(w, { envMore: { AGY_BRIDGE_RELAY_MS: "300" } });
		const from = pi.events.length;
		await pi.command({ type: "prompt", message: "X" });
		await pi.waitEvent((event) => event.type === "tool_execution_start", { from });
		const file = (await pi.state()).sessionFile;
		await pi.kill();
		await withPi(w, { session: file }, async (next) => {
			await next.prompt("C", { timeoutMs: 30_000 });
		});
		const [handoff, ...rest] = promptTexts(prompts(w).at(-1));
		assert.deepEqual(rest, ["C"]);
		assert.match(handoff, /<user>\s*X\s*<\/user>\s*<note>[^<]*result is unknown/);
	},

	async "pi's stream observers finish before pi sees the turn end"() {
		const w = world("observer", [{ match: "^go$", steps: [{ thought: "hmm" }, { text: "one" }, { text: " two" }] }]);
		await withPi(w, { envMore: { FAKE_OBSERVER: "1" } }, async (pi) => {
			await pi.prompt("go");
			assert.equal(textOf(lastAssistant(await pi.messages()).content), "one two");
		});
		const log = readJsonl(w.modelLog);
		const observed = log.filter((entry) => entry.observed);
		const turnEnd = log.find((entry) => entry.turnEnd).turnEnd;
		assert.equal(observed.length, 3);
		assert.ok(observed.every((entry) => entry.at <= turnEnd), "an observer finished after the turn ended");
	},

	async "a quota error shows its reason and pi does not retry it"() {
		const w = world("quota", [{ match: "^go$", noUsage: true, steps: [{ text: "\n⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).\n" }] }]);
		await withPi(w, {}, async (pi) => {
			const from = pi.events.length;
			await pi.prompt("go");
			const last = lastAssistant(await pi.messages());
			assert.equal(last.stopReason, "error");
			assert.match(last.errorMessage, /quota exceeded/);
			assert.ok(!pi.events.slice(from).some((event) => /retry/i.test(event.type)), "pi retried the turn");
		});
		assert.equal(prompts(w).length, 1);
	},

	async "a model request that fails late, with usage, is an error with its reason, and the next message resumes"() {
		for (const [status, code] of [["NOT_FOUND", 404], ["UNAVAILABLE", 503], ["RESOURCE_EXHAUSTED", 429]]) {
			const w = world(`late-${code}`, [{ match: "^go$", steps: [{ text: "partial" }, { text: `\n⚠ ${status} (code ${code}): Google's words.\n` }] }, answer("next")]);
			await withPi(w, {}, async (pi) => {
				const from = pi.events.length;
				await pi.prompt("go");
				const last = lastAssistant(await pi.messages());
				assert.equal(last.stopReason, "error");
				assert.match(last.errorMessage, new RegExp(status));
				assert.equal(last.usage.cacheRead, 800);
				assert.ok(!pi.events.slice(from).some((event) => /retry/i.test(event.type)), "pi retried the turn");
				await pi.prompt("next");
				assert.equal(lastAssistant(await pi.messages()).stopReason, "stop");
			});
			assert.equal(agyReceived(w, "session/new").length, 1, "the next message should continue the same conversation");
			assert.deepEqual(prompts(w).map(lastBlock), ["go", "next"]);
		}
	},

	async "an answer that only quotes a failure notice is a normal answer"() {
		const w = world("quoted-notice", [{ match: "^go$", steps: [{ text: "The log says:\n⚠ NOT_FOUND (code 404): Requested entity was not found.\nTry again." }] }]);
		await withPi(w, {}, async (pi) => {
			await pi.prompt("go");
			assert.equal(lastAssistant(await pi.messages()).stopReason, "stop");
		});
	},

	async "a subagent-style launch works and its appended prompt reaches the guide"() {
		const w = world("subagent", [answer("task")]);
		const file = join(w.root, "role.md");
		writeFileSync(file, "ROLE-TEXT: you review code.");
		await withPi(w, { args: ["--append-system-prompt", file, "--no-context-files"] }, async (pi) => {
			await pi.prompt("task");
			assert.equal(lastAssistant(await pi.messages()).stopReason, "stop");
			assert.match(agyReceived(w, "session/new")[0].params._meta.antigravity.systemPrompt.append, /ROLE-TEXT/);
		});
	},

	async "a compacted handoff over budget preserves Pi's summary, omits middle turns, and warns the user"() {
		const w = world("handoff-summary", [answer("final")]);
		writeFileSync(join(w.agentDir, "settings.json"), JSON.stringify({ compaction: { keepRecentTokens: 1 } }));
		await withPi(w, { model: ECHO, envMore: { AGY_BRIDGE_HANDOFF_CHARS: "2600" } }, async (pi) => {
			await pi.prompt("INIT-REQ build widget");
			await pi.prompt("INIT-TWO refine details");
			const compacted = await pi.command({ type: "compact" }, 60_000);
			assert.equal(compacted.success, true, JSON.stringify(compacted));
			for (let i = 1; i <= 8; i++) await pi.prompt(`POST-${i} ${"x".repeat(220)}`);
			await pi.command({ type: "set_model", ...HYDROGEN });
			const from = pi.events.length;
			await pi.prompt("final");
			const handoff = promptTexts(prompts(w).at(-1))[0];
			assert.match(handoff, /<session_summary>[\s\S]*<\/session_summary>/);
			assert.match(handoff, /left out for length/);
			assert.match(handoff, /POST-8/);
			assert.doesNotMatch(handoff, /POST-1 /);
			const notices = pi.events.slice(from).filter((event) => event.type === "extension_ui_request" && event.method === "notify");
			assert.ok(notices.some((event) => event.notifyType === "warning" && /session summary/.test(event.message) && /\/compact-with-model/.test(event.message)), JSON.stringify(notices));
		});
	},

	async "an uncompacted fresh switch over budget pins the first request, keeps recent turns, and warns the user"() {
		const w = world("handoff-fresh", [answer("continue")]);
		await withPi(w, { model: ECHO, envMore: { AGY_BRIDGE_HANDOFF_CHARS: "2200" } }, async (pi) => {
			await pi.prompt("ORIGINAL-GOAL migrate the router");
			for (let i = 1; i <= 8; i++) await pi.prompt(`MID-${i} ${"y".repeat(220)}`);
			await pi.command({ type: "set_model", ...HYDROGEN });
			const from = pi.events.length;
			await pi.prompt("continue");
			const handoff = promptTexts(prompts(w).at(-1))[0];
			assert.match(handoff, /ORIGINAL-GOAL migrate the router/);
			assert.match(handoff, /MID-8/);
			assert.doesNotMatch(handoff, /MID-1 /);
			assert.match(handoff, /left out for length/);
			const notices = pi.events.slice(from).filter((event) => event.type === "extension_ui_request" && event.method === "notify");
			assert.ok(notices.some((event) => event.notifyType === "warning" && /omitted \d+ older/.test(event.message) && /\/compact-with-model/.test(event.message)), JSON.stringify(notices));
		});
	},

	async "Gemini council seats start, post, end their turn and answer a broadcast"() {
		const w = world("council", [
			{ match: "Council broadcast", steps: [{ text: "nothing to add" }, { context: 200 }] },
			{ match: "submit your opening", steps: [{ native: {} }, { mcp: { tool: "council_post", args: { text: "OPENING", reply_to: null }, awaitOnRelay: true } }, { context: 100 }] },
		]);
		// The seats are child pi processes: they load their extensions from the agent folder.
		const subagents = join(EXTENSION, "..", "..", "subagents", "index.ts");
		writeFileSync(join(w.agentDir, "settings.json"), JSON.stringify({ extensions: [EXTENSION, subagents] }));
		await withPi(w, { model: ECHO, args: ["-e", subagents], envMore: { AGY_BRIDGE_RELAY_MS: "1000" } }, async (pi) => {
			const seat = { model: "antigravity/gemini-4-hydrogen", thinking: "medium" };
			await pi.prompt(`FAKE_CALL council_open ${JSON.stringify({ title: "T", brief: "BRIEF", members: [seat, seat] })}`);
			const quiet = await waitFor(async () => (await pi.messages()).map((message) => textOf(message.content)).find((text) => /^The council is quiet|left the council/.test(text)), 60_000, "the council to go quiet");
			assert.match(quiet, /council is quiet.*#1 .*OPENING.*#2 .*OPENING/s);
			const guides = agyReceived(w, "session/new").map((entry) => entry.params._meta.antigravity.systemPrompt.append);
			assert.equal(guides.length, 2);
			for (const guide of guides) assert.match(guide, /Never edit files/);
			// Each seat got its brief and one broadcast, as two turns: no steer into an open one.
			assert.equal(prompts(w).length, 4);
			const log = readJsonl(w.agyLog);
			assert.deepEqual(log.filter((entry) => entry.event === "mcp_result").map((entry) => entry.result.content[0].text), ["Submitted. End your turn now.", "Submitted. End your turn now."]);
			assert.equal(log.filter((entry) => entry.event === "steer" || entry.event === "await_result").length, 0);
			await pi.prompt(`FAKE_CALL council_close ${JSON.stringify({ reason: "done" })}`);
		});
	},
};

const filter = process.argv[2];
let failed = 0;
for (const [name, test] of Object.entries(tests)) {
	if (filter && !name.includes(filter)) continue;
	const started = Date.now();
	try {
		await test();
		console.log(`ok   ${name} (${Date.now() - started}ms)`);
	} catch (error) {
		failed++;
		console.log(`FAIL ${name}\n${error.stack}`);
	}
}
process.exitCode = failed ? 1 : 0;
