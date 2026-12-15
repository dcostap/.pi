// A scripted stand-in for `agy acp`, for tests that must not use the real program.
//
// It speaks the ACP subset the bridge uses and records every message it receives as
// JSON lines in FAKE_AGY_LOG. FAKE_AGY_SCRIPT names a JSON file:
//   { "rules": [{ "match": "regex", "steps": [...], "stop": "end_turn", "usage": {...} }] }
// The first rule whose regex matches the prompt text runs. Steps:
//   { "text": "…" } { "thought": "…" } { "context": 1234 } { "waitMs": 100 }
//   { "native": { "name", "kind", "title", "input", "output", "status", "delayMs", "noFinish" } }
//       `permissionSteerRejections`: hold a second permission open until this many steers fail
//   { "mcp": { "tool": "name", "args": {}, "awaitOnRelay": true, "parallel": 2 } }
//   { "exit": 3 }               the program dies mid-turn
//   { "waitForCancel": true }    the turn ends only on session/cancel
//   { "waitForSteer": true }     waits for a second session/prompt (a steer)
//   { "echoSteer": true }        says the text of the steers received so far
//   { "switchModel": "claude-x" } reports a model change
//   { "rejectNextSteer": true }  the next steer prompt is refused
//   { "afterEnd": { "delayMs": 200 } } sends text on its own after the turn ends
//   { "afterEnd": { "sameChunk": true } } writes the answer and a permission request at once
//   { "timer": { "ms", "seconds", "prompt", "replyMs", "fire": [steps] } }  like agy's
//       `schedule`: an in_progress tool call; once the steps end, the prompt stays open until
//       the timer fires (a steer meanwhile gets "reply: <text>" after replyMs), then the call
//       completes and `fire` runs
// Conversations persist as files in FAKE_AGY_STATE, so session/resume works across runs.

import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const LOG = process.env.FAKE_AGY_LOG;
const STATE = process.env.FAKE_AGY_STATE;
const script = process.env.FAKE_AGY_SCRIPT ? JSON.parse(readFileSync(process.env.FAKE_AGY_SCRIPT, "utf8")) : { rules: [] };
if (STATE) mkdirSync(STATE, { recursive: true });

const record = (entry) => {
	if (LOG) appendFileSync(LOG, `${JSON.stringify({ pid: process.pid, at: Date.now(), ...entry })}\n`);
};
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const notify = (sessionId, update) => send({ method: "session/update", params: { sessionId, update } });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let nextId = 1000;
const waiting = new Map();
const request = (method, params) =>
	new Promise((resolve) => {
		const id = nextId++;
		waiting.set(id, resolve);
		send({ id, method, params });
	});

const sessions = new Map(); // id -> { mcp, model, thought }
let running; // { sessionId, promptIds: [], cancelled, steers: [], onSteer, onCancel }

// The models the fake offers; a script can change it, like a new Gemini release.
const CATALOG = script.catalog ?? ["gemini-4-neon", "gemini-4-hydrogen", "gemini-4-carbon", "claude-x"];

function configOptions(session) {
	return [
		{ id: "model", category: "model", type: "select", currentValue: session.model, options: CATALOG.map((value) => ({ value })) },
		{ id: "thought_level", category: "thought_level", type: "select", currentValue: session.thought, options: (script.levels ?? ["low", "medium", "high", "xhigh"]).map((value) => ({ value })) },
	];
}

async function mcpCall(session, method, params) {
	const server = session.mcp;
	if (!server) throw new Error("no MCP server");
	const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
	for (const header of server.headers ?? []) headers[header.name] = header.value;
	const response = await fetch(server.url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }) });
	const body = await response.json();
	return body.result ?? body.error;
}

async function listTools(session) {
	if (!session.mcp) return;
	await mcpCall(session, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-agy", version: "1" } });
	const listed = await mcpCall(session, "tools/list", {});
	session.tools = (listed.tools ?? []).map((tool) => tool.name);
	record({ event: "tools", sessionId: session.id, tools: session.tools });
}

function saveSession(id, session) {
	if (STATE) writeFileSync(join(STATE, `${id}.json`), JSON.stringify({ model: session.model, thought: session.thought }));
}

// Rules match the last text block: the user's words, not an earlier handoff.
function promptText(prompt) {
	const texts = (prompt ?? []).filter((block) => block.type === "text").map((block) => block.text);
	return texts[texts.length - 1] ?? "";
}

async function runStep(sessionId, step, turn) {
	const session = sessions.get(sessionId);
	if (step.text !== undefined) notify(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: step.text } });
	else if (step.thought !== undefined) notify(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: step.thought } });
	else if (step.context !== undefined) notify(sessionId, { sessionUpdate: "usage_update", used: step.context, size: 1048576 });
	else if (step.waitMs !== undefined) await sleep(step.waitMs);
	else if (step.afterEnd !== undefined) turn.afterEnd = step.afterEnd;
	else if (step.exit !== undefined) {
		if (step.stderr) process.stderr.write(`${step.stderr}\n`);
		record({ event: "exit", code: step.exit });
		process.exit(step.exit);
	} else if (step.switchModel) {
		session.model = step.switchModel;
		notify(sessionId, { sessionUpdate: "config_option_update", configOptions: configOptions(session) });
	} else if (step.timer) {
		const base = { toolCallId: `call_${randomUUID()}`, name: "schedule", kind: "other", title: "Run schedule", rawInput: { DurationSeconds: step.timer.seconds ?? 60, Prompt: step.timer.prompt ?? "check" } };
		notify(sessionId, { sessionUpdate: "tool_call", status: "in_progress", ...base });
		turn.timer = { at: Date.now() + (step.timer.ms ?? 1000), base, replyMs: step.timer.replyMs, fire: step.timer.fire ?? [] };
	} else if (step.rejectNextSteer) turn.rejectNextSteer = true;
	else if (step.echoSteer) notify(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `steer received: ${turn.steers.join(" | ")}` } });
	else if (step.waitForSteer) {
		if (turn.steers.length === 0) await new Promise((resolve) => (turn.onSteer = resolve));
	} else if (step.waitForCancel) {
		if (!turn.cancelled) await new Promise((resolve) => (turn.onCancel = resolve));
	} else if (step.native) {
		const native = step.native;
		const toolCallId = `call_${randomUUID()}`;
		const base = { toolCallId, name: native.name ?? "view_file", kind: native.kind ?? "read", title: native.title ?? "Read file", rawInput: native.input ?? {} };
		notify(sessionId, { sessionUpdate: "tool_call", status: "pending", ...base, ...(native.locations ? { locations: native.locations } : {}) });
		const options = native.options ?? [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "always", name: "Always allow", kind: "allow_always" }, { optionId: "deny", name: "Deny", kind: "reject_once" }];
		const permission = await request("session/request_permission", { sessionId, toolCall: { ...base, status: "pending" }, options });
		record({ event: "permission", toolCallId, outcome: permission?.outcome });
		let sibling;
		if (native.permissionSteerRejections) {
			const siblingId = `${toolCallId}_sibling`;
			turn.permissionSteerRejections = native.permissionSteerRejections;
			const applied = new Promise((resolve) => (turn.onPermissionSteer = resolve));
			const reply = request("session/request_permission", { sessionId, toolCall: { ...base, toolCallId: siblingId, status: "pending" }, options });
			sibling = Promise.all([applied, reply]).then(([, result]) => record({ event: "permission", toolCallId: siblingId, outcome: result?.outcome }));
		}
		notify(sessionId, { sessionUpdate: "tool_call_update", ...base, status: "in_progress" });
		if (native.delayMs) await sleep(native.delayMs);
		if (!native.noFinish) {
			const content = native.diff ? [{ type: "diff", ...native.diff }] : [{ type: "content", content: { type: "text", text: native.output ?? "native output" } }];
			notify(sessionId, { sessionUpdate: "tool_call_update", ...base, status: native.status ?? "completed", content, rawOutput: native.output ?? "native output" });
		}
		if (sibling) await sibling;
	} else if (step.mcp) {
		const call = async () => {
			notify(sessionId, { sessionUpdate: "tool_call", toolCallId: `call_${randomUUID()}`, name: `mcp_pi_${step.mcp.tool}`, status: "pending", kind: "other", title: `Run mcp_pi_${step.mcp.tool}` });
			let result = await mcpCall(session, "tools/call", { name: step.mcp.tool, arguments: step.mcp.args ?? {} });
			record({ event: "mcp_result", tool: step.mcp.tool, result });
			let text = result?.content?.[0]?.text ?? "";
			const relayed = /still running: call_id=(\S+?)\./.exec(text);
			if (relayed && step.mcp.awaitOnRelay) {
				const callId = relayed[1];
				for (let i = 0; i < 20; i++) {
					const waits = step.mcp.parallelAwait ? await Promise.all([1, 2].map(() => mcpCall(session, "tools/call", { name: "await_result", arguments: { call_id: callId } }))) : [await mcpCall(session, "tools/call", { name: "await_result", arguments: { call_id: callId } })];
					record({ event: "await_result", callId, results: waits });
					result = waits[0];
					text = result?.content?.[0]?.text ?? "";
					if (!text.startsWith("still running")) break;
				}
			}
			return text;
		};
		const texts = [];
		for (let i = 0; i < (step.mcp.repeat ?? 1); i++) texts.push(await call());
		if (step.mcp.say) notify(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `tool said: ${texts.join(" / ")}` } });
	}
}

async function runPrompt(id, params) {
	const sessionId = params.sessionId;
	const text = promptText(params.prompt);
	if (running && running.sessionId === sessionId) {
		// A second prompt while one runs is a steer: the earlier prompt ends now, without usage.
		record({ event: "steer", text });
		if (running.permissionSteerRejections > 0) {
			send({ id, error: { code: -32603, message: `Can't add this prompt to session ${sessionId}: the running prompt is waiting for a permission or question answer; answer it or send session/cancel, then send this prompt again` } });
			if (--running.permissionSteerRejections === 0) running.onPermissionSteer();
			return;
		}
		if (running.rejectNextSteer) {
			running.rejectNextSteer = false;
			send({ id, error: { code: -32603, message: "steer refused" } });
			return;
		}
		const earlier = running.promptIds[running.promptIds.length - 1];
		running.promptIds.push(id);
		running.steers.push(text);
		send({ id: earlier, result: { stopReason: "end_turn" } });
		running.onSteer?.();
		return;
	}
	const rule = (script.rules ?? []).find((candidate) => new RegExp(candidate.match ?? ".", "s").test(text)) ?? { steps: [{ text: "ok" }] };
	const turn = { sessionId, promptIds: [id], cancelled: false, steers: [] };
	running = turn;
	try {
		for (const step of rule.steps ?? []) {
			if (turn.cancelled && !step.waitForCancel) break;
			await runStep(sessionId, step, turn);
		}
		// Like agy: the prompt stays open until the timer fires. A steer meanwhile gets an
		// answer and keeps the timer; a cancel deletes it.
		if (turn.timer) {
			let answered = 0;
			while (!turn.cancelled && Date.now() < turn.timer.at) {
				while (answered < turn.steers.length) {
					const text = turn.steers[answered++];
					await sleep(turn.timer.replyMs ?? 0);
					notify(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `reply: ${text}` } });
					notify(sessionId, { sessionUpdate: "usage_update", used: 5000, size: 1048576 });
				}
				await sleep(20);
			}
			if (turn.cancelled) record({ event: "timer_deleted" });
			else {
				record({ event: "timer_fired" });
				notify(sessionId, { sessionUpdate: "tool_call_update", ...turn.timer.base, status: "completed" });
				for (const step of turn.timer.fire) await runStep(sessionId, step, turn);
			}
		}
	} catch (error) {
		record({ event: "step_error", message: String(error) });
	}
	running = undefined;
	const answerId = turn.promptIds[turn.promptIds.length - 1];
	// The answer and a permission request in one write, as one stdout chunk.
	if (turn.afterEnd?.sameChunk) {
		const line = (message) => `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`;
		const permissionId = nextId++;
		const answered = new Promise((resolve) => waiting.set(permissionId, resolve));
		process.stdout.write(
			line({ id: answerId, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 1 } } }) +
				line({ id: permissionId, method: "session/request_permission", params: { sessionId, toolCall: { toolCallId: "idle_call", title: "Run on idle", status: "pending" }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }] } }),
		);
		const permission = await answered;
		record({ event: "permission", toolCallId: "idle_call", outcome: permission?.outcome });
		return;
	}
	if (turn.cancelled) send({ id: answerId, result: { stopReason: "cancelled" } });
	else if (rule.noUsage) send({ id: answerId, result: { stopReason: rule.stop ?? "end_turn" } });
	else send({ id: answerId, result: { stopReason: rule.stop ?? "end_turn", usage: rule.usage ?? { inputTokens: 1000, outputTokens: 50, cachedReadTokens: 800, cachedWriteTokens: 0, thoughtTokens: 10, totalTokens: 1050 } } });
	// Work the program starts on its own after the turn (like an idle check-in).
	if (turn.afterEnd) {
		await sleep(turn.afterEnd.delayMs ?? 200);
		record({ event: "unrequested" });
		if (turn.afterEnd.switchModel) {
			const session = sessions.get(sessionId);
			session.model = turn.afterEnd.switchModel;
			notify(sessionId, { sessionUpdate: "config_option_update", configOptions: configOptions(session) });
			return;
		}
		if (turn.afterEnd.permission) {
			const permission = await request("session/request_permission", { sessionId, toolCall: { toolCallId: "idle_call", title: "Run on idle", status: "pending" }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "always", name: "Always allow", kind: "allow_always" }] });
			record({ event: "permission", toolCallId: "idle_call", outcome: permission?.outcome });
			return;
		}
		notify(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "checking in" } });
	}
}

async function handle(message) {
	if (message.method === undefined) {
		waiting.get(message.id)?.(message.result);
		waiting.delete(message.id);
		return;
	}
	record({ event: "recv", method: message.method, params: message.params });
	const { id, method, params } = message;
	switch (method) {
		case "initialize":
			return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} }, promptCapabilities: { image: true, audio: script.audio }, _meta: { antigravity: { systemPrompt: { append: true } } } }, agentInfo: { name: "Fake Antigravity", version: "1.5.25" } } });
		case "session/new": {
			const sessionId = randomUUID();
			const session = { id: sessionId, mcp: params.mcpServers?.[0], model: "gemini-4-neon", thought: "high" };
			sessions.set(sessionId, session);
			saveSession(sessionId, session);
			await listTools(session);
			return send({ id, result: { sessionId, configOptions: configOptions(session) } });
		}
		case "session/resume": {
			const file = STATE ? join(STATE, `${params.sessionId}.json`) : "";
			if (!file || !existsSync(file)) return send({ id, error: { code: -32602, message: "Session not found" } });
			const saved = JSON.parse(readFileSync(file, "utf8"));
			const session = { id: params.sessionId, mcp: params.mcpServers?.[0], model: saved.model, thought: saved.thought };
			sessions.set(params.sessionId, session);
			await listTools(session);
			return send({ id, result: script.resumeWithoutOptions ? {} : { configOptions: configOptions(session) } });
		}
		case "session/set_config_option": {
			const session = sessions.get(params.sessionId);
			if (!session) return send({ id, error: { code: -32602, message: "no session" } });
			if (script.configDelayMs && params.configId === "thought_level") await sleep(script.configDelayMs);
			if (params.configId === "model") session.model = script.forceModel ?? params.value;
			if (params.configId === "thought_level") {
				session.thought = params.value;
				if (script.thoughtSwitchesModel) session.model = script.thoughtSwitchesModel;
			}
			saveSession(params.sessionId, session);
			return send({ id, result: { configOptions: configOptions(session) } });
		}
		case "session/prompt":
			return runPrompt(id, params);
		case "session/cancel":
			if (running && running.sessionId === params.sessionId) {
				const turn = running;
				// A slow program acknowledges the cancel late.
				if (script.cancelDelayMs) await sleep(script.cancelDelayMs);
				turn.cancelled = true;
				turn.onCancel?.();
			}
			return;
		default:
			if (id !== undefined) send({ id, error: { code: -32601, message: `unknown ${method}` } });
	}
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	let newline = buffer.indexOf("\n");
	while (newline >= 0) {
		const line = buffer.slice(0, newline).trim();
		buffer = buffer.slice(newline + 1);
		if (line) void handle(JSON.parse(line));
		newline = buffer.indexOf("\n");
	}
});
process.stdin.on("end", () => process.exit(0));
record({ event: "start", argv: process.argv.slice(2), envKeys: Object.keys(process.env) });
