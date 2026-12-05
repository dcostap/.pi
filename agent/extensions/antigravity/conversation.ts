// One pi session's link to `agy`: one `agy acp` program and its native conversation.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { getCurrentSystemMessage, getCurrentTools, type AssistantMessageEventStream, type Model, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { ACP_AUTH_REQUIRED, AcpConnection, AcpError } from "./acp.ts";
import { AWAIT_TOOL, composeGuide, exportTools } from "./guide.ts";
import { findLink, promptBlocks, textOf, userBlocks } from "./history.ts";
import { type McpContent, type McpResult, ToolServer } from "./mcp.ts";
import { offered, pickThinking, resolveModel } from "./models.ts";
import { mirrorSettings, SettingsError } from "./settings.ts";
import { Turn, type TurnHost } from "./turn.ts";

const OPEN_WAIT_MS = 120_000;
// pi retries some failed turns on its own. A retry of a turn that reached `agy` would run
// it twice, so the bridge refuses it. This text matches none of pi's retry patterns.
const NO_RESEND =
	"Antigravity: pi tried to send this turn again after it failed. The bridge does not send a turn twice, because the first attempt may have run. Send a new message to continue.";
const SIGNED_OUT = "Antigravity is signed out. Run `agy` in a terminal to sign in, then retry.";

export type SessionEnv = {
	cwd: string;
	notify?: (text: string, kind: "info" | "warning" | "error") => void;
};

export type BridgeSettings = {
	geminiDir: string;
	/** One file per native conversation, holding the token of its newest pi message. */
	tipsDir: string;
	command: () => string[] | undefined;
	relayMs: number;
	idleMs: number;
	log: (text: string) => void;
};

type Live = {
	acp: AcpConnection;
	conversationId: string;
	setupKey: string;
	instructionsKey: string;
	/** The config options `agy` reported last: the model catalog and the thinking levels. */
	options?: unknown;
	model?: string;
	thinking?: string;
};

/** A tip file: the token of the conversation's last pi message and the instructions it ran with. */
type Tip = { token: string; instructions: string };

export function findAgy(): string[] | undefined {
	const override = process.env.AGY_BRIDGE_COMMAND;
	if (override) {
		try {
			const command = JSON.parse(override);
			if (Array.isArray(command) && command.length > 0) return command.map(String);
		} catch {}
	}
	const exe = process.platform === "win32" ? "agy.exe" : "agy";
	const dirs = [join(homedir(), ".gemini", "bin"), join(homedir(), ".local", "bin"), ...(process.env.PATH ?? "").split(delimiter)];
	for (const dir of dirs) if (dir && existsSync(join(dir, exe))) return [join(dir, exe)];
	return undefined;
}

function hash(text: string): string {
	return createHash("sha256").update(text).digest("hex").slice(0, 24);
}

/** The env `agy` runs with: no Gemini or Google keys, so it uses the person's own sign-in. */
function agyEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (/^(GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_GENAI_USE_VERTEXAI|GOOGLE_APPLICATION_CREDENTIALS|GOOGLE_CLOUD_PROJECT|GOOGLE_CLOUD_LOCATION)$/i.test(key)) continue;
		env[key] = value;
	}
	return env;
}

function sentKey(message: any): string {
	return `${message.timestamp}:${hash(textOf(message.content))}`;
}

function toolResultOf(message: any): McpResult {
	const content: McpContent[] = (message.content ?? []).map((part: any) =>
		part.type === "image" ? { type: "image", data: part.data, mimeType: part.mimeType } : { type: "text", text: String(part.text ?? "") },
	);
	if (content.length === 0) content.push({ type: "text", text: "(no output)" });
	return { content, isError: message.isError === true };
}

function currentModelOf(options: unknown): string | undefined {
	if (!Array.isArray(options)) return undefined;
	const option = options.find((item: any) => item?.category === "model" || item?.id === "model");
	return typeof option?.currentValue === "string" ? option.currentValue : undefined;
}

export class Conversation {
	private live: Live | undefined;
	private starting: Promise<Live> | undefined;
	turn: Turn | undefined;
	private readonly server: ToolServer;
	private idle: NodeJS.Timeout | undefined;
	/** The user messages this conversation already gave `agy`. */
	private readonly sent = new Set<string>();

	constructor(readonly piSessionId: string, private readonly settings: BridgeSettings) {
		this.server = new ToolServer((name, args) => this.onToolCall(name, args));
	}

	/** One pi provider call. */
	async run(model: Model<any>, context: any, options: SimpleStreamOptions | undefined, stream: AssistantMessageEventStream, env: SessionEnv): Promise<void> {
		clearTimeout(this.idle);
		const messages: any[] = context.messages.filter((message: any) => message.role !== "system");

		// pi's results for this turn's tool calls: hand them to `agy` and go on streaming.
		const turn = this.turn;
		if (turn && !turn.over) {
			let last = messages.length - 1;
			while (last >= 0 && messages[last].role === "user") last--;
			const results: any[] = [];
			for (let i = last; i >= 0 && messages[i].role === "toolResult"; i--) results.unshift(messages[i]);
			if (results.length > 0 && results.every((result) => turn.ids.has(result.toolCallId))) {
				for (const steer of messages.slice(last + 1)) {
					this.sent.add(sentKey(steer));
					turn.send(userBlocks(steer));
				}
				for (const result of results) turn.deliver(result.toolCallId, toolResultOf(result));
				turn.attach(stream, model, options?.signal);
				return;
			}
			this.settings.log("a new turn replaces an unfinished one");
			turn.abort();
			await Promise.race([turn.finished, new Promise((resolve) => setTimeout(resolve, 12_000))]);
		}

		let tail = messages.length;
		while (tail > 0 && messages[tail - 1].role === "user") tail--;
		const asking = messages.slice(tail);
		if (asking.length > 0 && asking.every((message) => this.sent.has(sentKey(message)))) {
			this.settings.log("refused a resend of a turn that already reached agy");
			throw new Error(NO_RESEND);
		}

		const systemMessage = getCurrentSystemMessage(context.messages);
		const guide = composeGuide(systemMessage);
		const tools = exportTools(getCurrentTools(context.messages));
		const setupKey = hash(JSON.stringify([guide, tools, env.cwd]));
		// `agy` keeps a conversation's earlier appended guide after a resume, so changed
		// instructions or a changed folder need a new conversation. Tools are replaced on
		// resume, so a tool change alone does not.
		const instructionsKey = hash(JSON.stringify([guide, env.cwd]));
		let link = findLink(messages);
		if (link.conversationId) {
			// The branch continues the native conversation only from its newest message.
			// A missing or unreadable tip counts as a mismatch.
			const tip = this.readTip(link.conversationId);
			if (!tip || tip.token !== link.token) {
				this.settings.log(`branch is not at the tip of ${link.conversationId}; starting a new conversation`);
				env.notify?.("Antigravity: this branch differs from the native conversation. Started a new one with this branch's history.", "info");
				link = { seenThrough: -1 };
			} else if (tip.instructions !== instructionsKey) {
				this.settings.log(`instructions or folder changed since ${link.conversationId}; starting a new conversation`);
				env.notify?.("Antigravity: your instructions or folder changed. Started a new conversation with this branch's history.", "info");
				link = { seenThrough: -1 };
			} else if (!this.writeTip(link.conversationId, { token: "", instructions: instructionsKey })) {
				// Claim it: the tip stays invalid until this turn ends, so a crash or a
				// second pi process cannot resume a conversation that moved on. Without a
				// claim, the old token stays valid: do not continue that conversation.
				this.settings.log(`could not claim ${link.conversationId}; starting a new conversation`);
				link = { seenThrough: -1 };
			}
		}

		let live: Live;
		let known: boolean;
		let thinking: string | undefined;
		try {
			const opened = await this.ensureLive(setupKey, instructionsKey, guide, tools, env.cwd, link.conversationId);
			live = opened.live;
			known = opened.resumed && link.conversationId === live.conversationId;
			thinking = await this.configure(live, model, options);
			if (options?.signal?.aborted) throw new DOMException("Operation aborted", "AbortError");
		} catch (error) {
			// Nothing reached `agy` yet: give the claim back.
			if (link.conversationId && link.token) this.writeTip(link.conversationId, { token: link.token, instructions: instructionsKey });
			throw error;
		}
		if (link.conversationId && !known) {
			env.notify?.("Antigravity: started a new conversation and handed it this session's history.", "info");
		}
		const news = known ? messages.slice(link.seenThrough + 1) : messages;

		const next = new Turn(this.turnHost(live), model);
		next.thinkingLevel = thinking;
		this.turn = next;
		next.attach(stream, model, options?.signal);
		for (const message of asking) this.sent.add(sentKey(message));
		next.send(promptBlocks(news, !known));
		void next.finished.then(() => {
			if (this.turn === next) this.turn = undefined;
			this.idle = setTimeout(() => this.stop(), this.settings.idleMs);
			this.idle.unref?.();
		});
	}

	/** The native action a pi `agy_action` call mirrors, if this conversation's turn has it. */
	ownsAction(id: string): boolean {
		return this.turn?.actions.has(id) === true;
	}

	stop(): void {
		const live = this.live;
		this.live = undefined;
		this.server.stop();
		void live?.acp.close();
	}

	kill(): void {
		this.live?.acp.kill();
		this.live = undefined;
		this.server.stop();
	}

	private turnHost(live: Live): TurnHost {
		return {
			conversationId: live.conversationId,
			relayMs: this.settings.relayMs,
			log: this.settings.log,
			prompt: (blocks) => live.acp.request("session/prompt", { sessionId: live.conversationId, prompt: blocks }),
			cancel: () => live.acp.notify("session/cancel", { sessionId: live.conversationId }),
			tip: (token) => this.writeTip(live.conversationId, { token, instructions: live.instructionsKey }),
			stopProcess: () => {
				if (this.live === live) this.live = undefined;
				live.acp.kill();
			},
		};
	}

	/** The last model catalog `agy` reported, for a resume that does not report one. */
	private loadCatalog(): string[] | undefined {
		try {
			const catalog = JSON.parse(readFileSync(join(this.settings.tipsDir, "catalog.json"), "utf8"));
			return Array.isArray(catalog) && catalog.every((item) => typeof item === "string") ? catalog : undefined;
		} catch {
			return undefined;
		}
	}

	private saveCatalog(catalog: string[]): void {
		try {
			mkdirSync(this.settings.tipsDir, { recursive: true });
			writeFileSync(join(this.settings.tipsDir, "catalog.json"), JSON.stringify(catalog));
		} catch {}
	}

	private readTip(conversationId: string): Tip | undefined {
		try {
			const tip = JSON.parse(readFileSync(join(this.settings.tipsDir, hash(conversationId)), "utf8"));
			return typeof tip?.token === "string" && typeof tip?.instructions === "string" ? tip : undefined;
		} catch {
			return undefined;
		}
	}

	private writeTip(conversationId: string, tip: Tip): boolean {
		try {
			mkdirSync(this.settings.tipsDir, { recursive: true });
			writeFileSync(join(this.settings.tipsDir, hash(conversationId)), JSON.stringify(tip));
			return true;
		} catch (error) {
			this.settings.log(`could not record the tip of ${conversationId}: ${String(error)}`);
			return false;
		}
	}

	/**
	 * A running program with the same setup, or a new one. A new program resumes the
	 * linked conversation when it can. Answers whether the conversation is the linked one.
	 */
	private async ensureLive(setupKey: string, instructionsKey: string, guide: string, tools: any[], cwd: string, wanted: string | undefined): Promise<{ live: Live; resumed: boolean }> {
		const live = this.live;
		// Without a link (a new branch point, or no Antigravity answer on this branch yet) a
		// running conversation is not this branch's: start a new one.
		if (live?.acp.alive && live.setupKey === setupKey && wanted !== undefined && live.conversationId === wanted) {
			return { live, resumed: true };
		}
		if (live) {
			this.live = undefined;
			await live.acp.close(1_000);
		}
		const command = this.settings.command();
		if (!command) throw new Error("Antigravity is not installed. Install the Antigravity CLI (`agy`) and sign in, then retry.");
		this.server.tools = tools;
		const address = await this.server.start();
		mkdirSync(this.settings.geminiDir, { recursive: true });
		// An older, looser copy must not stand in for settings that cannot be read now.
		try {
			const changed = mirrorSettings(this.settings.geminiDir);
			if (changed.length > 0) this.settings.log(`copied agy settings: ${changed.join(", ")}`);
		} catch (error) {
			this.settings.log(`could not copy agy settings: ${String(error)}`);
			const hint = error instanceof SettingsError ? ` ${error.hint}` : "";
			throw new Error(`Antigravity did not start: ${error instanceof Error ? error.message : String(error)}.${hint} Then send your message again.`);
		}
		const [program, ...programArgs] = command;
		const acp = new AcpConnection(program, [...programArgs, "acp", "--gemini-dir", this.settings.geminiDir], cwd, agyEnv(), (method, params) => this.answerRequest(method, params));
		acp.onNotification = (method, params) => this.onNotification(acp, method, params);
		acp.onExit = () => {
			this.settings.log(`program exited: ${acp.stoppedText()}`);
			const current = this.live;
			if (current?.acp === acp) this.live = undefined;
			const turn = this.turn;
			if (turn && !turn.over && current?.acp === acp) turn.lost(acp.stoppedText());
		};
		try {
			const init = await acp.request(
				"initialize",
				{ protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "pi", title: "pi", version: "1.0.0" } },
				OPEN_WAIT_MS,
			);
			const appends = init?.agentCapabilities?._meta?.antigravity?.systemPrompt?.append;
			if (!appends) throw new Error("This Antigravity version does not offer the prompt extension this provider needs. Update `agy`.");
			const session = {
				cwd,
				mcpServers: [{ type: "http", name: "pi", url: address.url, headers: Object.entries(address.headers).map(([name, value]) => ({ name, value })) }],
				_meta: { antigravity: { systemPrompt: { append: guide } } },
			};
			let conversationId: string | undefined;
			let resumed = false;
			let options: unknown;
			if (wanted && init?.agentCapabilities?.sessionCapabilities?.resume) {
				try {
					options = (await acp.request("session/resume", { sessionId: wanted, ...session }, OPEN_WAIT_MS))?.configOptions;
					conversationId = wanted;
					resumed = true;
				} catch (error) {
					if (error instanceof AcpError && error.code === ACP_AUTH_REQUIRED) throw error;
					if (!acp.alive) throw error;
					this.settings.log(`resume of ${wanted} failed: ${error instanceof Error ? error.message : String(error)}`);
				}
			}
			if (!conversationId) {
				const opened = await acp.request("session/new", session, OPEN_WAIT_MS);
				options = opened?.configOptions;
				conversationId = typeof opened?.sessionId === "string" ? opened.sessionId : "";
				if (!conversationId) throw new Error("Antigravity opened no conversation.");
			}
			this.settings.log(`${resumed ? "resumed" : "opened"} ${conversationId} (${tools.length} tools)`);
			const next: Live = { acp, conversationId, setupKey, instructionsKey, options };
			this.live = next;
			return { live: next, resumed };
		} catch (error) {
			const died = !acp.alive;
			await acp.close(500);
			if (error instanceof AcpError && error.code === ACP_AUTH_REQUIRED) throw new Error(SIGNED_OUT);
			// An `agy` that stops or hangs at start often wants an update or a sign-in.
			if (died || !acp.alive) {
				const words = error instanceof Error ? error.message : String(error);
				throw new Error(`Antigravity could not start (${words}). Run \`agy\` in a terminal to see why. If it asks for an update, run \`agy update\`.`);
			}
			throw error;
		}
	}

	/**
	 * Chooses the newest Gemini model of the pi model's family that `agy` offers, and the
	 * thinking level. Confirms the exact model before any prompt goes out.
	 */
	private async configure(live: Live, model: Model<any>, options: SimpleStreamOptions | undefined): Promise<string | undefined> {
		let catalog = offered(live.options, "model");
		if (catalog) this.saveCatalog(catalog);
		else catalog = this.loadCatalog();
		if (!catalog) throw new Error("Antigravity did not say which models it offers. Nothing was sent.");
		const wanted = resolveModel(model.id, catalog);
		if (live.model !== wanted) {
			const answer = await live.acp.request("session/set_config_option", { sessionId: live.conversationId, configId: "model", value: wanted }, OPEN_WAIT_MS);
			const current = currentModelOf(answer?.configOptions);
			if (current !== wanted) throw new Error(`Antigravity did not switch to ${wanted}${current ? ` (it runs ${current})` : ""}. Nothing was sent.`);
			if (answer?.configOptions) live.options = answer.configOptions;
			live.model = wanted;
			live.thinking = undefined;
			this.settings.log(`${model.id} runs ${wanted}`);
		}
		const requested = options?.reasoning ? (model as any).thinkingLevelMap?.[options.reasoning] : undefined;
		const level = requested ? pickThinking(requested, offered(live.options, "thought_level")) : undefined;
		if (level && live.thinking !== level) {
			await live.acp.request("session/set_config_option", { sessionId: live.conversationId, configId: "thought_level", value: level }, OPEN_WAIT_MS);
			live.thinking = level;
		}
		return live.thinking;
	}

	private async onToolCall(name: string, args: Record<string, unknown>): Promise<McpResult> {
		const turn = this.turn;
		if (!turn || turn.over) return { content: [{ type: "text", text: "No turn is running." }], isError: true };
		if (name === AWAIT_TOOL) return turn.awaitResult(String(args.call_id ?? ""));
		if (!this.server.tools.some((tool) => tool.name === name)) return { content: [{ type: "text", text: `There is no tool named ${name}.` }], isError: true };
		return turn.toolCall(name, args);
	}

	/**
	 * `agy` asks before some native actions. The policy matches pi's own tools, which run
	 * without asking: a one-time grant inside a turn the person started in this
	 * conversation. Never a persistent grant, and nothing outside a running turn.
	 */
	private async answerRequest(method: string, params: any): Promise<unknown> {
		if (method !== "session/request_permission") throw new Error(`pi does not answer ${method}.`);
		const cancelled = { outcome: { outcome: "cancelled" } };
		const live = this.live;
		const turn = this.turn;
		if (!live || params?.sessionId !== live.conversationId || !turn || turn.over) {
			this.settings.log(`cancelled a permission request outside a running turn (${String(params?.toolCall?.title ?? "")})`);
			// Work nobody asked for: stop it, as with unrequested text.
			if (live && params?.sessionId === live.conversationId) {
				live.acp.notify("session/cancel", { sessionId: live.conversationId });
				setTimeout(() => this.live === live && this.stop(), 0);
			}
			return cancelled;
		}
		const options: any[] = Array.isArray(params?.options) ? params.options : [];
		const once = options.find((option) => option?.kind === "allow_once");
		if (once) return { outcome: { outcome: "selected", optionId: once.optionId } };
		this.settings.log(`refused a permission request without a one-time option (${String(params?.toolCall?.title ?? "")})`);
		const reject = options.find((option) => option?.kind === "reject_once");
		return reject ? { outcome: { outcome: "selected", optionId: reject.optionId } } : cancelled;
	}

	private onNotification(acp: AcpConnection, method: string, params: any): void {
		const live = this.live;
		if (method !== "session/update" || live?.acp !== acp || params?.sessionId !== live.conversationId) return;
		const update = params.update ?? {};
		const turn = this.turn;
		// `agy` may start work on its own (an idle check-in). Outside a pi turn nobody
		// asked for it, and it spends the plan: cancel it and stop the program.
		if (!turn || turn.over) {
			if (["agent_message_chunk", "agent_thought_chunk", "tool_call"].includes(update.sessionUpdate)) {
				this.settings.log(`unrequested ${update.sessionUpdate} outside a turn: cancelling and stopping the program`);
				acp.notify("session/cancel", { sessionId: live.conversationId });
				this.stop();
			}
			return;
		}
		switch (update.sessionUpdate) {
			case "agent_message_chunk":
				if (update.content?.type === "text") turn?.text("text", update.content.text);
				return;
			case "agent_thought_chunk":
				if (update.content?.type === "text") turn?.text("thinking", update.content.text);
				return;
			case "tool_call":
				// pi's own tools arrive over MCP; only native actions are mirrored here.
				if (!String(update.name ?? update.title ?? "").includes("mcp_pi_")) turn?.actionStarted(update);
				return;
			case "tool_call_update":
				turn?.actionUpdated(update);
				return;
			case "usage_update":
				if (turn && typeof update.used === "number") turn.contextUsed = update.used;
				return;
			case "config_option_update": {
				// The turn runs on the model pi asked for, or not at all: another model spends
				// other quota, and a non-Gemini model is not this provider's.
				const current = currentModelOf(update.configOptions);
				if (current && current !== live.model) {
					this.settings.log(`program moved to ${current} during a turn on ${live.model}; stopping it`);
					turn.lost(`Antigravity moved the conversation from ${live.model} to ${current}. This provider runs only the Gemini model you chose.`);
					this.stop();
				}
				return;
			}
			default:
				return;
		}
	}
}
