// Antigravity provider: Gemini models from the Google AI plan as pi models.
//
// `agy` owns every turn; pi mirrors it. pi starts the unmodified `agy acp` program the
// person installed and signed in, sends one ACP prompt per user turn (steers join the
// running turn), and shows what `agy` does as ordinary pi messages and tool rows:
// - `agy` keeps its own system prompt and tools. pi adds a short guide through `agy`'s
//   supported prompt extension, and its other tools as a loopback MCP server.
// - pi never sends its own system prompt, never replays its transcript step by step,
//   and never uses `agy` for one-off completions such as summaries.
// - pi never reads the sign-in and never calls Google. Gemini models only.
// It follows the published terms as read on 2026-12-05
// (https://antigravity.google/terms, section 6); Google has not reviewed this extension.
//
// See README.md for how resume, model switches, compaction and subagents work.

import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createAssistantMessageEventStream, type AssistantMessage, type AssistantMessageEventStream, type Model, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { Conversation, findAgy, type BridgeSettings, type SessionEnv } from "./conversation.ts";
import { ACTION_TOOL } from "./guide.ts";
import { PROVIDER } from "./history.ts";

const ROOT = join(getAgentDir(), "antigravity");
const LOG = process.env.AGY_BRIDGE_LOG ?? (process.env.AGY_BRIDGE_DEBUG ? join(ROOT, "bridge.log") : undefined);
const ONE_OFF_REFUSAL =
	"Antigravity models run only as the session's agent. Use another model for summaries, compaction and other one-off requests (for example with /compaction-model).";

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const TO_XHIGH = { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null };
const TO_HIGH = { ...TO_XHIGH, xhigh: null };
const MODELS = [
	{ id: "gemini-4-neon", name: "Gemini 4 Neon", thinkingLevelMap: TO_XHIGH },
	{ id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", thinkingLevelMap: TO_XHIGH },
	{ id: "gemini-4-carbon", name: "Gemini 4 Carbon", thinkingLevelMap: TO_HIGH },
].map((model) => ({
	...model,
	reasoning: true,
	input: ["text", "image"] as ("text" | "image")[],
	contextWindow: 1_048_576,
	maxTokens: 65_536,
	cost: ZERO_COST,
}));

function log(text: string): void {
	if (!LOG) return;
	try {
		mkdirSync(join(LOG, ".."), { recursive: true });
		appendFileSync(LOG, `${new Date().toISOString()} [${process.pid}] ${text}\n`);
	} catch {}
}

const settings: BridgeSettings = {
	geminiDir: process.env.AGY_BRIDGE_GEMINI_DIR ?? join(ROOT, "gemini"),
	tipsDir: process.env.AGY_BRIDGE_TIPS_DIR ?? join(ROOT, "tips"),
	command: findAgy,
	relayMs: Number(process.env.AGY_BRIDGE_RELAY_MS) || 150_000,
	idleMs: Number(process.env.AGY_BRIDGE_IDLE_MS) || 10 * 60_000,
	log,
};

const conversations = new Map<string, Conversation>();
const sessions = new Map<string, SessionEnv>();

function failed(model: Model<any>, reason: "error" | "aborted", text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { ...ZERO_COST, total: 0 } },
		stopReason: reason,
		errorMessage: text,
		timestamp: Date.now(),
	};
}

function streamAntigravity(model: Model<any>, context: any, options?: SimpleStreamOptions): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();
	const sessionId = options?.sessionId;
	if (!sessionId || options?.cacheRetention === "none" || options?.disableContinuation === true) {
		log(`refused a one-off request (session=${sessionId ?? "none"}, cacheRetention=${options?.cacheRetention ?? "default"})`);
		stream.push({ type: "error", reason: "error", error: failed(model, "error", ONE_OFF_REFUSAL) });
		stream.end();
		return stream;
	}
	// The session's folder comes from pi's context hook. Without it the bridge does not
	// know where the session works, so it does not guess.
	const env = sessions.get(sessionId);
	if (!env) {
		log(`refused a request for unknown session ${sessionId}`);
		stream.push({ type: "error", reason: "error", error: failed(model, "error", ONE_OFF_REFUSAL) });
		stream.end();
		return stream;
	}
	let conversation = conversations.get(sessionId);
	if (!conversation) {
		conversation = new Conversation(sessionId, settings);
		conversations.set(sessionId, conversation);
	}
	conversation.run(model, context, options, stream, env).catch((error) => {
		const aborted = options?.signal?.aborted === true;
		const text = aborted ? "Operation aborted" : error instanceof Error ? error.message : String(error);
		log(`turn failed: ${text}`);
		stream.push({ type: "error", reason: aborted ? "aborted" : "error", error: failed(model, aborted ? "aborted" : "error", text) });
		stream.end();
	});
	return stream;
}

process.once("exit", () => {
	for (const conversation of conversations.values()) conversation.kill();
});

export default function (pi: ExtensionAPI) {
	pi.registerProvider(PROVIDER, {
		name: "Antigravity",
		baseUrl: "acp://agy",
		apiKey: "not-used",
		api: PROVIDER,
		models: MODELS,
		streamSimple: streamAntigravity as any,
	} as any);

	// The mirror of a native `agy` action. `agy` already ran it; pi only waits for its
	// result. Hidden from every model's tool list, so it changes no prompt or cache.
	pi.registerTool({
		name: ACTION_TOOL,
		label: "Antigravity",
		description: "An action Antigravity ran itself. Shown for the record; never call it.",
		parameters: Type.Object(
			{
				tool: Type.String(),
				title: Type.String(),
				kind: Type.Optional(Type.String()),
				paths: Type.Optional(Type.Array(Type.String())),
				input: Type.Optional(Type.Any()),
			},
			{ additionalProperties: true },
		),
		exposure: "model-only",
		executionMode: "sequential",
		prepareLoadout: () => ({ hiddenDeclarations: [ACTION_TOOL] }),
		async execute(toolCallId: string, _params: unknown, signal?: AbortSignal) {
			for (const conversation of conversations.values()) {
				if (!conversation.ownsAction(toolCallId)) continue;
				const action = await conversation.turn!.waitAction(toolCallId, signal);
				if (!action) break;
				if (!action.done) return { content: [{ type: "text", text: "Stopped before Antigravity reported a result." }], details: {}, isError: true };
				if (action.isError) throw new Error(action.output);
				return { content: [{ type: "text", text: action.output }], details: {} };
			}
			throw new Error("Antigravity ran this action in a turn that is over. Its result is not available here.");
		},
		renderCall(args: any, theme: any) {
			const title = String(args?.title ?? args?.tool ?? "action");
			return new Text(`${theme.fg("toolTitle", theme.bold("agy "))}${theme.fg("muted", title)}`, 0, 0);
		},
	} as any);

	// The provider needs each session's directory and branch; pi gives them to hooks only.
	pi.on("context", (_event, ctx) => {
		const id = ctx.sessionManager.getSessionId();
		sessions.set(id, {
			cwd: ctx.cwd,
			branch: () => ctx.sessionManager.getBranch(),
			notify: ctx.hasUI ? (text, kind) => ctx.ui.notify(text, kind) : undefined,
		});
	});

	pi.on("session_shutdown", (_event, ctx) => {
		const id = ctx.sessionManager.getSessionId();
		conversations.get(id)?.stop();
		conversations.delete(id);
		sessions.delete(id);
	});

	pi.registerCommand("agy-status", {
		description: "Show the Antigravity bridge state",
		handler: async (_args, ctx) => {
			const command = findAgy();
			const id = ctx.sessionManager.getSessionId();
			ctx.ui.notify(
				[`agy: ${command ? command.join(" ") : "not found"}`, `data: ${settings.geminiDir}`, `this session: ${conversations.has(id) ? "linked" : "not started"}`].join("\n"),
				"info",
			);
		},
	});
}
