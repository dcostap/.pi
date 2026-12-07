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

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createAssistantMessageEventStream, type AssistantMessage, type AssistantMessageEventStream, type Model, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { convertToLlm, getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { agyEnv, Conversation, findAgy, type BridgeSettings, type SessionEnv } from "./conversation.ts";
import { ACTION_TOOL } from "./guide.ts";
import { findLink, PROVIDER } from "./history.ts";
import { listModels } from "./models.ts";
import { registerSteps, stepsOf, stepsSummary } from "./steps.ts";

const ROOT = join(getAgentDir(), "antigravity");
const LOG = process.env.AGY_BRIDGE_LOG ?? (process.env.AGY_BRIDGE_DEBUG ? join(ROOT, "bridge.log") : undefined);
const ONE_OFF_REFUSAL =
	"Antigravity models run only as the session's agent, so pi cannot use them to summarize or compact. Nothing was changed. Use /compact-with-model, set /compaction-model, or switch to another provider to compact.";

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
/** The custom message that starts a pi turn when `agy` works again on a parked turn. */
const WAKE_TYPE = "antigravity-timer";

function log(text: string): void {
	if (!LOG) return;
	try {
		mkdirSync(join(LOG, ".."), { recursive: true });
		appendFileSync(LOG, `${new Date().toISOString()} [${process.pid}] ${text}\n`);
	} catch {}
}

const parsedHandoffChars = Number(process.env.AGY_BRIDGE_HANDOFF_CHARS);

const settings: BridgeSettings = {
	geminiDir: process.env.AGY_BRIDGE_GEMINI_DIR ?? join(ROOT, "gemini"),
	tipsDir: process.env.AGY_BRIDGE_TIPS_DIR ?? join(ROOT, "tips"),
	command: findAgy,
	relayMs: Number(process.env.AGY_BRIDGE_RELAY_MS) || 150_000,
	idleMs: Number(process.env.AGY_BRIDGE_IDLE_MS) || 10 * 60_000,
	quietMs: Number(process.env.AGY_BRIDGE_QUIET_MS) || 1_500,
	handoffChars: Number.isFinite(parsedHandoffChars) && parsedHandoffChars > 0 ? Math.floor(parsedHandoffChars) : undefined,
	log,
};

const conversations = new Map<string, Conversation>();
/** The last message of the Antigravity call that pi's agent loop prepared, per session. */
const armed = new Map<string, number>();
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
	// Only the request that pi's agent loop prepared, used once. Another request with the
	// same session id ends with another message, and does not use up the arm.
	const last = (context.messages as any[]).filter((message) => message.role !== "system").at(-1);
	const fromLoop = sessionId !== undefined && last !== undefined && armed.get(sessionId) === last.timestamp;
	if (fromLoop) armed.delete(sessionId);
	if (!sessionId || !fromLoop || options?.cacheRetention === "none" || options?.disableContinuation === true) {
		log(`refused a one-off request (session=${sessionId ?? "none"}, from agent loop=${fromLoop}, cacheRetention=${options?.cacheRetention ?? "default"})`);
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
		conversation.armIdle();
		stream.push({ type: "error", reason: aborted ? "aborted" : "error", error: failed(model, aborted ? "aborted" : "error", text) });
		stream.end();
	});
	return stream;
}

process.once("exit", () => {
	for (const conversation of conversations.values()) conversation.kill();
});

/** The catalog `agy` reported last, saved by the bridge. */
function savedCatalog(): string[] | undefined {
	try {
		const catalog = JSON.parse(readFileSync(join(settings.tipsDir, "catalog.json"), "utf8"));
		return Array.isArray(catalog) && catalog.every((item) => typeof item === "string") ? catalog : undefined;
	} catch {
		return undefined;
	}
}

export default function (pi: ExtensionAPI) {
	// pi lists the newest Gemini models that `agy` offered last time, and the list follows
	// each new catalog at once.
	let listed = "";
	const register = (catalog: string[] | undefined) => {
		const models = listModels(catalog);
		const ids = models.map((model) => model.id).join(",");
		if (ids === listed) return;
		listed = ids;
		pi.registerProvider(PROVIDER, {
			name: "Antigravity",
			baseUrl: "acp://agy",
			apiKey: "not-used",
			api: PROVIDER,
			models,
			streamSimple: streamAntigravity as any,
		} as any);
	};
	register(savedCatalog());
	// A parked turn whose timer fired: pi starts a turn that shows what `agy` does now.
	settings.wake = (text) => pi.sendMessage({ customType: WAKE_TYPE, content: text, display: true }, { triggerTurn: true, deliverAs: "followUp" });
	settings.onCatalog = (catalog) => {
		log(`agy offers: ${catalog.join(", ")}`);
		register(catalog);
	};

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
			const steps = args?.tool === "update_steps" ? stepsOf(args.input) : undefined;
			const title = steps ? `steps ${stepsSummary(steps)}` : String(args?.title ?? args?.tool ?? "action");
			return new Text(`${theme.fg("toolTitle", theme.bold("agy "))}${theme.fg("muted", title)}`, 0, 0);
		},
	} as any);

	registerSteps(pi);

	// The provider needs each session's directory; pi gives it to hooks only.
	pi.on("context", (_event, ctx) => {
		const id = ctx.sessionManager.getSessionId();
		sessions.set(id, {
			cwd: ctx.cwd,
			mirror: pi.getActiveTools().includes(ACTION_TOOL),
			notify: ctx.hasUI ? (text, kind) => ctx.ui.notify(text, kind) : undefined,
		});
	});

	// pi fires `context_with_system` right before each agent-loop model call, and never for
	// one-off calls (titles, summaries, compaction). It arms one Antigravity call for this
	// exact request: the call must end with the message that pi prepared.
	pi.on("context_with_system", (event, ctx) => {
		const id = ctx.sessionManager.getSessionId();
		const last = convertToLlm(event.messages).filter((message) => message.role !== "system").at(-1);
		if (ctx.model?.provider === PROVIDER && last) armed.set(id, last.timestamp);
		else armed.delete(id);
		// Conversion drops customType. Mark only the provider's copy, not the saved transcript.
		const env = sessions.get(id);
		const wake = (m: any) => m.role === "custom" && m.customType === WAKE_TYPE;
		if (env && ctx.model?.provider === PROVIDER && event.messages.some(wake)) {
			const marker = env.wakeMarker = randomUUID();
			return { messages: event.messages.map((m) => m.role === "custom" && wake(m) ? { ...m, content: marker } : m) };
		}
	});

	pi.on("model_select", (event, ctx) => {
		conversations.get(ctx.sessionManager.getSessionId())?.modelChanged(event.model);
	});

	pi.on("session_tree", (_event, ctx) => {
		const turn = conversations.get(ctx.sessionManager.getSessionId())?.turn;
		if (!turn?.parked) return;
		const last = ctx.sessionManager.buildSessionProjection().messages.findLast((message) => message.role !== "system");
		if (findLink([last]).token !== turn.lastToken) turn.abort();
	});

	pi.on("session_shutdown", (_event, ctx) => {
		const id = ctx.sessionManager.getSessionId();
		armed.delete(id);
		conversations.get(id)?.shutdown();
		conversations.delete(id);
		sessions.delete(id);
	});

	pi.registerCommand("agy-status", {
		description: "Show the Antigravity bridge state",
		handler: async (_args, ctx) => {
			const command = findAgy();
			const id = ctx.sessionManager.getSessionId();
			const version = command
				? await new Promise<string>((resolve) => {
						const [program, ...args] = command;
						execFile(program, [...args, "--version"], { cwd: ctx.cwd, env: agyEnv(), timeout: 15_000, windowsHide: true }, (error, stdout) => resolve(error ? `unknown (${error.message})` : stdout.trim()));
					})
				: "not installed";
			ctx.ui.notify(
				[`agy: ${command ? command.join(" ") : "not found"} (version ${version}; \`agy update\` updates it)`, `data: ${settings.geminiDir}`, `this session: ${conversations.has(id) ? "linked" : "not started"}`].join("\n"),
				"info",
			);
		},
	});
}
