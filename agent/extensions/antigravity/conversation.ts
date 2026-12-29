// One pi session's link to `agy`: one `agy acp` program and its native conversation.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { writeAtomic } from "./atomic.ts";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { getCurrentSystemMessage, getCurrentTools, type AssistantMessageEventStream, type Model, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { ACP_AUTH_REQUIRED, AcpConnection, AcpError } from "./acp.ts";
import { AWAIT_TOOL, composeGuide, exportTools } from "./guide.ts";
import { buildHandoff, findLink, handoffNotice, type HandoffResult, textOf, userBlocks } from "./history.ts";
import { type McpContent, type McpResult, ToolServer } from "./mcp.ts";
import { chooseModel, offered, pickThinking } from "./models.ts";
import { mirrorSettings, SettingsError } from "./settings.ts";
import { Turn, type TurnHost } from "./turn.ts";

const OPEN_WAIT_MS = 120_000;
const STEER_RETRY_MS = 100;
// pi retries some failed turns on its own. A retry of a turn that reached `agy` would run
// it twice, so the bridge refuses it. This text matches none of pi's retry patterns.
const NO_RESEND =
	"Antigravity: pi tried to send this turn again after it failed. The bridge does not send a turn twice, because the first attempt may have run. Send a new message to continue.";
const NO_MESSAGE =
	"Antigravity: this Antigravity turn is over, so the tool results cannot go back to it. Send a new message to continue.";
const NOT_RECORDED = "Antigravity: the bridge could not record this message on disk, so it did not send it. Check that pi can write to its antigravity folder.";
const NO_MIRROR =
	"Antigravity needs pi's agy_action tool, which shows Antigravity's own actions. It is not active in this session (for example because of --tools). Nothing was sent.";
const SENT_UNREADABLE =
	"Antigravity: the bridge cannot read its record of the messages it sent in this session, so it does not send more. If you accept that an old message may be sent again, delete the record file";
const SIGNED_OUT = "Antigravity is signed out. Run `agy` in a terminal to sign in, then retry.";
const STEER_NOT_SENT = "Antigravity: the turn ended before your message went out. Nothing was sent. Send it again.";

export type SessionEnv = {
	cwd: string;
	/** Whether the hidden agy_action tool is active. */
	mirror?: boolean;
	/** Private text substituted for custom wake messages in this request only. */
	wakeMarker?: string;
	notify?: (text: string, kind: "info" | "warning" | "error") => void;
};

export type BridgeSettings = {
	geminiDir: string;
	/** One file per native conversation, holding the token of its newest pi message. */
	tipsDir: string;
	command: () => string[] | undefined;
	relayMs: number;
	idleMs: number;
	/** How long `agy` stays quiet before a turn that waits on a timer parks. */
	quietMs: number;
	/** Optional character budget for the history handoff block. */
	handoffChars?: number;
	log: (text: string) => void;
	/** Starts a pi turn with this text, shown as a custom message. */
	wake?: (text: string) => void;
	/** `agy` reported a catalog that differs from the saved one. */
	onCatalog?: (catalog: string[]) => void;
};

type Live = {
	acp: AcpConnection;
	supportsAudio: boolean;
	conversationId: string;
	setupKey: string;
	instructionsKey: string;
	/** The config options `agy` reported last: the model catalog and the thinking levels. */
	options?: unknown;
	/** The model `agy` reported last, from any answer or update, also between turns. */
	reported?: string;
	/** The model this bridge chose and confirmed. */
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

/**
 * The env `agy` runs with. Google, Gemini and gcloud variables, and anything named like an
 * OAuth token, stay out: `agy` must use the person's own sign-in, and no other credential.
 * The rest stays, because `agy`'s terminal runs the person's tools like pi's bash does.
 */
const CREDENTIAL_NAMES = /(^|_)(GEMINI|GOOGLE|GCLOUD|CLOUDSDK|GCP|GCE|FIREBASE|BOTO)(_|$)|OAUTH/i;

export function agyEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) if (!CREDENTIAL_NAMES.test(key)) env[key] = value;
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

/** An extension's replacement prompt, if the bridge can send it as it is. */
function checkedPrompt(replaced: any, supportsAudio: boolean): Record<string, unknown>[] {
	const prompt = replaced?.prompt;
	const valid = (block: any) =>
		(block?.type === "text" && typeof block.text === "string") ||
		((block?.type === "image" || (supportsAudio && block?.type === "audio")) &&
			typeof block.data === "string" && block.data.length > 0 && typeof block.mimeType === "string" && block.mimeType.startsWith(`${block.type}/`));
	if (!Array.isArray(prompt) || prompt.length === 0 || !prompt.every(valid)) {
		throw new Error("An extension changed the Antigravity request into one the bridge cannot send. Nothing was sent.");
	}
	return prompt;
}

/** Notes what `agy` reports: its options and its current model. */
function report(live: Live, configOptions: unknown): void {
	if (!Array.isArray(configOptions)) return;
	live.options = configOptions;
	const current = currentModelOf(configOptions);
	if (current) live.reported = current;
}

function currentModelOf(options: unknown): string | undefined {
	if (!Array.isArray(options)) return undefined;
	const option = options.find((item: any) => item?.category === "model" || item?.id === "model");
	return typeof option?.currentValue === "string" ? option.currentValue : undefined;
}

/**
 * `agy` reports its call to one of pi's tools as `call_mcp_tool` on the server `pi`; earlier
 * versions named the tool `mcp_pi_<tool>`. Mirroring one as a native action would block
 * pi on `agy`'s result while `agy` waits for pi to run the tool.
 */
function isHostCall(update: any): boolean {
	if (update.name === "call_mcp_tool") return (update.rawInput ?? update.args)?.ServerName === "pi";
	return typeof update.name === "string" ? update.name.startsWith("mcp_pi_") : /^(?:Run )?mcp_pi_/.test(String(update.title ?? ""));
}

export class Conversation {
	private live: Live | undefined;
	turn: Turn | undefined;
	private readonly server: ToolServer;
	private idle: NodeJS.Timeout | undefined;
	/** The user messages that reached `agy` in this pi session, kept on disk. */
	private readonly sent = new Set<string>();
	/** Sent messages whose turn did not end in pi yet. After a crash, their result is unknown. */
	private readonly open = new Set<string>();
	/** Notifications, prompt answers and permission requests, handled one at a time in order. */
	private events: Promise<void> = Promise.resolve();
	/** The record on disk exists but cannot be read: sending could repeat a message. */
	private sentUnreadable = false;
	/** The current provider call, for pi's stream event hook. */
	private call: { model: Model<any>; options: SimpleStreamOptions | undefined } | undefined;
	/** Provider calls in progress. The idle timer waits for them. */
	private calls = 0;
	/** The pi model (provider/id) the current turn runs for. */
	private turnModel: string | undefined;
	private turnReasoning: SimpleStreamOptions["reasoning"];
	/** ACP updates that wait in the event queue. */
	private updates = 0;
	private notify: SessionEnv["notify"];

	constructor(readonly piSessionId: string, private readonly settings: BridgeSettings) {
		this.server = new ToolServer((name, args) => this.onToolCall(name, args));
		this.loadSent();
	}

	/** One pi provider call. */
	async run(model: Model<any>, context: any, options: SimpleStreamOptions | undefined, stream: AssistantMessageEventStream, env: SessionEnv): Promise<void> {
		clearTimeout(this.idle);
		this.calls++;
		try {
			await this.runCall(model, context, options, stream, env);
		} finally {
			this.calls--;
			// A call that started no turn (a late wake) must not leave `agy` open.
			this.armIdle();
		}
	}

	private async runCall(model: Model<any>, context: any, options: SimpleStreamOptions | undefined, stream: AssistantMessageEventStream, env: SessionEnv): Promise<void> {
		if (this.sentUnreadable) throw new Error(`${SENT_UNREADABLE} (${this.sentFile()})`);
		this.call = { model, options };
		this.notify = env.notify;
		const messages: any[] = context.messages.filter((message: any) => message.role !== "system");
		const isWake = (message: any) => env.wakeMarker !== undefined && message?.role === "user" && textOf(message.content) === env.wakeMarker;
		const guide = composeGuide(getCurrentSystemMessage(context.messages));
		const tools = exportTools(getCurrentTools(context.messages));
		const setupKey = hash(JSON.stringify([guide, tools, env.cwd]));

		// pi's results for this turn's tool calls: hand them to `agy` and go on streaming.
		// A parked turn goes on too: on a wake, or with a new message, which joins it as a
		// steer so that `agy` keeps its timers.
		const turn = this.turn;
		if (turn && !turn.over) {
			let last = messages.length - 1;
			while (last >= 0 && messages[last].role === "user") last--;
			const results: any[] = [];
			for (let i = last; i >= 0 && messages[i].role === "toolResult"; i--) results.unshift(messages[i]);
			// Only the branch that ends with the parked message joins it.
			const link = findLink(messages);
			const wakeOnly = turn.waking && messages.slice(last + 1).every(isWake);
			// A rejected steer leaves an unlinked Pi error after the parked message.
			const failedSteer = messages[last]?.role === "assistant" && messages[last]?.stopReason === "error" && !messages[last]?.responseId;
			const sameBranch = turn.parked && results.length === 0 && (link.seenThrough === last || failedSteer) && link.token === turn.lastToken;
			const sameSetup = this.live?.setupKey === setupKey && this.turnReasoning === options?.reasoning;
			const joins = sameBranch && link.conversationId === this.live?.conversationId && env.mirror !== false && (sameSetup || (wakeOnly && turn.canDrainAnswer));
			if (sameBranch && wakeOnly && !joins) {
				// Keep buffered text but do not execute queued calls with a different tool set.
				turn.resume();
				turn.lost("Antigravity stopped the timer turn because the session setup changed.");
				this.stop();
				turn.attach(stream, model, options?.signal);
				return;
			}
			// Only the model the turn started on continues it.
			if ((joins || (results.length > 0 && results.every((result) => turn.ids.has(result.toolCallId)))) && this.turnModel === `${model.provider}/${model.id}`) {
				const toolResults = results.map((result) => result.toolCallId);
				const steers = messages.slice(last + 1).filter((message) => !this.sent.has(sentKey(message)) && !isWake(message));
				// A parked turn with nothing new (a late wake message): nothing to show.
				if (joins && steers.length === 0 && !turn.waking) return this.answerEmpty(model, stream);
				let blocks = steers.flatMap(userBlocks);
				// Extensions see each request. A steer is a prompt, so they may replace it too.
				try {
					const supportsAudio = this.live?.supportsAudio === true;
					const replaced: any = await options?.onPayload?.(steers.length > 0 ? { sessionId: this.live?.conversationId, prompt: blocks, supportsAudio, toolResults } : { sessionId: this.live?.conversationId, toolResults }, model);
					if (steers.length > 0 && replaced !== undefined) blocks = checkedPrompt(replaced, supportsAudio);
				} catch (error) {
					// The turn cannot go on without these results: stop it in `agy` too.
					if (results.length) turn.abort();
					throw error;
				}
				// The hook can take time: the turn may be over, or pi may have stopped it.
				if (options?.signal?.aborted) {
					turn.abort();
					throw new DOMException("Operation aborted", "AbortError");
				}
				if (steers.length && joins && turn.waking && !turn.nativeActive && !turn.over) {
					turn.resume();
					turn.noteBeforeEnd(STEER_NOT_SENT);
					turn.attach(stream, model, options?.signal);
					return;
				}
				if (steers.length > 0 && (turn.over || (joins && !turn.nativeActive))) throw new Error(STEER_NOT_SENT);
				if (joins) turn.resume();
				// A steer is a new prompt: it goes out only on the chosen model.
				const live = this.live;
				if (steers.length > 0 && !turn.over && (!live || !live.acp.alive || live.reported !== live.model)) {
					turn.lost(`Antigravity does not run ${live?.model ?? "the chosen model"} now${live?.reported ? ` (it runs ${live.reported})` : ""}. Your new message was not sent.`);
					turn.attach(stream, model, options?.signal);
					return;
				}
				if (steers.length > 0 && !this.recordSent(steers)) {
					turn.abort();
					throw new Error(NOT_RECORDED);
				}
				if (blocks.length > 0) turn.send(blocks);
				for (const message of steers) turn.sentKeys.add(sentKey(message));
				for (const result of results) turn.deliver(result.toolCallId, toolResultOf(result));
				turn.attach(stream, model, options?.signal);
				return;
			}
			this.settings.log("a new turn replaces an unfinished one");
			turn.abort();
		}
		// A stopped turn may still have a prompt in `agy`. A new prompt now would join it as
		// a steer, so wait for `agy` to settle it, or start a new program.
		if (turn?.nativeActive) {
			await Promise.race([turn.finished, new Promise((resolve) => setTimeout(resolve, 12_000))]);
			if (turn.nativeActive) {
				this.settings.log("the stopped turn did not settle; restarting the program");
				this.kill();
			}
		}

		// A new `agy` turn needs a new user message. pi's own retries (also after a tool
		// result) and crashed turns bring none; a message that reached `agy` before goes in
		// as history with an unknown result, never as a new instruction.
		let tail = messages.length;
		while (tail > 0 && messages[tail - 1].role === "user") tail--;
		const trailing = messages.slice(tail).filter((message) => !isWake(message));
		const active = trailing.filter((message) => !this.sent.has(sentKey(message)));
		// A wake that came after its turn ended: nothing is left to show.
		if (trailing.length === 0 && tail < messages.length) return this.answerEmpty(model, stream);
		if (active.length === 0) {
			this.settings.log(trailing.length > 0 ? "refused a resend of a turn that already reached agy" : "refused a call with no new user message");
			throw new Error(trailing.length > 0 ? NO_RESEND : NO_MESSAGE);
		}
		// Sent before, without an end in pi (a crash, or a retry): the result is unknown.
		const uncertain = new Set(messages.filter((message) => message.role === "user" && !active.includes(message) && (this.open.has(sentKey(message)) || trailing.includes(message))));
		if (env.mirror === false) throw new Error(NO_MIRROR);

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
		let blocks: Record<string, unknown>[];
		let handoff: HandoffResult;
		let usedHandoff = true;
		try {
			const opened = await this.ensureLive(setupKey, instructionsKey, guide, tools, env.cwd, link.conversationId);
			live = opened.live;
			known = opened.resumed && link.conversationId === live.conversationId;
			thinking = await this.configure(live, model, options);
			const news = known ? messages.slice(link.seenThrough + 1) : messages;
			const history = news.filter((message) => !active.includes(message) && !isWake(message));
			handoff = buildHandoff(history, !known, uncertain, { maxChars: this.settings.handoffChars });
			blocks = handoff.text ? [{ type: "text", text: handoff.text }, ...active.flatMap(userBlocks)] : active.flatMap(userBlocks);
			// Extensions see the request, as with any provider, and may replace its prompt.
			const replaced: any = await options?.onPayload?.({ sessionId: live.conversationId, prompt: blocks, supportsAudio: live.supportsAudio }, model);
			if (replaced !== undefined) blocks = checkedPrompt(replaced, live.supportsAudio);
			usedHandoff = Boolean(handoff.text) && blocks.some((block) => block.type === "text" && block.text === handoff.text);
			if (options?.signal?.aborted) throw new DOMException("Operation aborted", "AbortError");
			// The hooks above can take time, and `agy` can change its model meanwhile.
			if (this.live !== live || !live.acp.alive) throw new Error("Antigravity stopped before the message went out. Nothing was sent. Send it again.");
			if (live.reported !== live.model) throw new Error(`Antigravity runs ${live.reported ?? "an unknown model"} instead of ${live.model}. Nothing was sent.`);
			// Recorded before it goes out: after a crash, these messages are never sent again.
			if (!this.recordSent(active)) throw new Error(NOT_RECORDED);
		} catch (error) {
			// Nothing reached `agy` yet: give the claim back.
			if (link.conversationId && link.token) this.writeTip(link.conversationId, { token: link.token, instructions: instructionsKey });
			throw error;
		}
		if (link.conversationId && !known) {
			env.notify?.("Antigravity: started a new conversation and handed it this session's history.", "info");
		}
		const notice = usedHandoff ? handoffNotice(handoff) : undefined;
		if (notice) {
			this.settings.log(notice.text);
			env.notify?.(notice.text, notice.kind);
		}

		const next = new Turn(this.turnHost(live), model);
		for (const message of active) next.sentKeys.add(sentKey(message));
		this.turnReasoning = options?.reasoning;
		next.thinkingLevel = thinking;
		this.turn = next;
		this.turnModel = `${model.provider}/${model.id}`;
		next.attach(stream, model, options?.signal);
		next.send(blocks);
		void next.finished.then(() => {
			// The turn ended in pi: what it sent has a known result now.
			if (this.turn !== next) return;
			if (next.resultKnown) this.closeSent(next.sentKeys);
			this.turn = undefined;
			this.armIdle();
		});
	}

	/**
	 * Runs ACP events one at a time, in the order they came. Each step starts after the
	 * earlier steps and their callbacks finished, so a stream observer that pi awaits
	 * cannot reorder what pi shows, and a permission request sees the prompts that ended.
	 */
	private inOrder<T>(step: () => T | Promise<T>): Promise<T> {
		const run = this.events.then(() => new Promise<void>((resolve) => setImmediate(resolve))).then(step);
		this.events = run.then(
			() => {},
			() => {},
		);
		return run;
	}

	/** Closes `agy` after a while without a turn. */
	armIdle(): void {
		clearTimeout(this.idle);
		if (!this.live || this.busy()) return;
		this.idle = setTimeout(() => {
			if (!this.busy()) this.stop();
		}, this.settings.idleMs);
		this.idle.unref?.();
	}

	private busy(): boolean {
		return this.calls > 0 || (this.turn !== undefined && !this.turn.over);
	}

	private answerEmpty(model: Model<any>, stream: AssistantMessageEventStream): void {
		const output: any = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop",
			timestamp: Date.now(),
		};
		stream.push({ type: "start", partial: output });
		stream.push({ type: "done", reason: "stop", message: output });
		stream.end();
	}

	/** Adds user messages to the session's record of what reached `agy`, on disk first. */
	private recordSent(messages: any[]): boolean {
		const keys = messages.map(sentKey);
		if (!this.saveSent(new Set([...this.sent, ...keys]), new Set([...this.open, ...keys]))) return false;
		for (const key of keys) {
			this.sent.add(key);
			this.open.add(key);
		}
		return true;
	}

	private closeSent(keys: Set<string>): void {
		const remaining = new Set([...this.open].filter((key) => !keys.has(key)));
		if (this.saveSent(this.sent, remaining)) for (const key of keys) this.open.delete(key);
	}

	private saveSent(sent: Set<string>, open: Set<string>): boolean {
		try {
			mkdirSync(this.settings.tipsDir, { recursive: true });
			writeAtomic(this.sentFile(), JSON.stringify({ sent: [...sent], open: [...open] }));
			return true;
		} catch (error) {
			this.settings.log(`could not record sent messages: ${String(error)}`);
			return false;
		}
	}

	private sentFile(): string {
		return join(this.settings.tipsDir, `sent-${hash(this.piSessionId)}.json`);
	}

	private loadSent(): void {
		let text: string;
		try {
			text = readFileSync(this.sentFile(), "utf8");
		} catch (error: any) {
			// No record yet is normal. Any other failure must not look like an empty record.
			if (error?.code !== "ENOENT") this.sentUnreadable = true;
			return;
		}
		try {
			const record = JSON.parse(text);
			const keys = (list: unknown): string[] => {
				if (!Array.isArray(list) || !list.every((key) => typeof key === "string")) throw new Error("not a list of keys");
				return list;
			};
			// The first version of the record was a plain list of sent messages.
			for (const key of keys(Array.isArray(record) ? record : record?.sent)) this.sent.add(key);
			for (const key of keys(Array.isArray(record) ? [] : record?.open)) this.open.add(key);
		} catch {
			this.sentUnreadable = true;
		}
	}

	/** pi moved to another model. An open turn of the old one cannot go on: stop it in `agy`. */
	modelChanged(model: Model<any>): void {
		const turn = this.turn;
		if (!turn || turn.over || this.turnModel === `${model.provider}/${model.id}`) return;
		this.settings.log(`pi moved to ${model.provider}/${model.id} during a turn on ${this.turnModel}; stopping it`);
		turn.abort();
	}

	/** The native action a pi `agy_action` call mirrors, if this conversation's turn has it. */
	ownsAction(id: string): boolean {
		return this.turn?.actions.has(id) === true;
	}

	shutdown(): void {
		clearTimeout(this.idle);
		this.turn?.abort();
		this.turn = undefined;
		this.stop();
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
			quietMs: this.settings.quietMs,
			log: this.settings.log,
			wake: (text) => this.settings.wake?.(text),
			settled: () => this.updates === 0,
			notify: (text) => {
				this.settings.log(text);
				this.notify?.(text, "warning");
			},
			// The answer counts only after the notifications that came before it.
			prompt: (blocks) =>
				live.acp.request("session/prompt", { sessionId: live.conversationId, prompt: blocks }).then(
					(answer) => this.inOrder(() => answer),
					(error) => this.inOrder(() => Promise.reject(error)),
				),
			waitForSteerRetry: async () => {
				// `agy` can still be processing a reply that the bridge already wrote.
				await new Promise<void>((resolve) => setTimeout(resolve, STEER_RETRY_MS));
				return this.inOrder(() => this.live === live && live.acp.alive && live.reported === live.model);
			},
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
		const text = JSON.stringify(catalog);
		const file = join(this.settings.tipsDir, "catalog.json");
		try {
			if (readFileSync(file, "utf8") === text) return;
		} catch {}
		try {
			mkdirSync(this.settings.tipsDir, { recursive: true });
			writeAtomic(file, text);
		} catch {}
		this.settings.onCatalog?.(catalog);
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
			writeAtomic(join(this.settings.tipsDir, hash(conversationId)), JSON.stringify(tip));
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
		this.server.tools = tools;
		const address = await this.server.start();
		const [program, ...programArgs] = command;
		const acp = new AcpConnection(program, [...programArgs, "acp", "--gemini-dir", this.settings.geminiDir], cwd, agyEnv(), (method, params) =>
			this.inOrder(() => this.answerRequest(method, params)),
		);
		acp.onNotification = (method, params) => {
			this.updates++;
			void this.inOrder(async () => {
				try {
					await this.onNotification(acp, method, params);
				} finally {
					this.updates--;
				}
			});
		};
		acp.onExit = () => {
			this.settings.log(`program exited: ${acp.stoppedText()}`);
			const current = this.live;
			if (current?.acp === acp) this.live = undefined;
			const turn = this.turn;
			if (turn && current?.acp === acp) void this.inOrder(() => turn.lost(acp.stoppedText()));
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
			const supportsAudio = init?.agentCapabilities?.promptCapabilities?.audio === true;
			const next: Live = { acp, conversationId, setupKey, instructionsKey, supportsAudio };
			report(next, options);
			this.live = next;
			return { live: next, resumed };
		} catch (error) {
			const died = !acp.alive;
			await acp.close(500);
			this.server.stop();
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
		const wanted = chooseModel(model.id, catalog);
		if (live.model !== wanted || live.reported !== wanted) {
			const answer = await live.acp.request("session/set_config_option", { sessionId: live.conversationId, configId: "model", value: wanted }, OPEN_WAIT_MS);
			report(live, answer?.configOptions);
			if (live.reported !== wanted) throw new Error(`Antigravity did not switch to ${wanted}${live.reported ? ` (it runs ${live.reported})` : ""}. Nothing was sent.`);
			live.model = wanted;
			live.thinking = undefined;
			this.settings.log(`${model.id} runs ${wanted}`);
		}
		const requested = options?.reasoning ? (model as any).thinkingLevelMap?.[options.reasoning] : undefined;
		const level = requested ? pickThinking(requested, offered(live.options, "thought_level")) : undefined;
		if (level && live.thinking !== level) {
			const answer = await live.acp.request("session/set_config_option", { sessionId: live.conversationId, configId: "thought_level", value: level }, OPEN_WAIT_MS);
			report(live, answer?.configOptions);
			live.thinking = level;
		}
		// The last word on the model, after every change and any update between turns.
		if (live.reported !== wanted) throw new Error(`Antigravity runs ${live.reported ?? "an unknown model"} instead of ${wanted}. Nothing was sent.`);
		return live.thinking;
	}

	private async onToolCall(name: string, args: Record<string, unknown>): Promise<McpResult> {
		const turn = this.turn;
		if (!turn || turn.over || !turn.nativeActive) return { content: [{ type: "text", text: "No turn is running." }], isError: true };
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
		// Only while `agy` works on a prompt of a turn that pi still shows. A finished prompt
		// whose output pi still drains does not count.
		if (!live || params?.sessionId !== live.conversationId || !turn || turn.over || !turn.nativeActive) {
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

	private async onNotification(acp: AcpConnection, method: string, params: any): Promise<void> {
		const live = this.live;
		if (method !== "session/update" || live?.acp !== acp || params?.sessionId !== live.conversationId) return;
		const update = params.update ?? {};
		const turn = this.turn;
		if (update.sessionUpdate === "config_option_update") report(live, update.configOptions);
		// `agy` may start work on its own (an idle check-in). Without a prompt in `agy`
		// nobody asked for it, and it spends the plan: cancel it and stop the program.
		// Output that pi still drains from the finished prompt stays.
		if (!turn || !turn.nativeActive) {
			if (["agent_message_chunk", "agent_thought_chunk", "tool_call"].includes(update.sessionUpdate)) {
				this.settings.log(`unrequested ${update.sessionUpdate} outside a turn: cancelling and stopping the program`);
				acp.notify("session/cancel", { sessionId: live.conversationId });
				this.stop();
			}
			return;
		}
		if (turn.over) return;
		// pi's stream observers see the raw event before pi sees its result.
		const call = this.call;
		if (call?.options?.onProviderStreamEvent) {
			try {
				await call.options.onProviderStreamEvent(params, call.model);
			} catch (error) {
				this.settings.log(`a stream observer failed: ${String(error)}`);
			}
			if (turn.over || this.live !== live) return;
		}
		turn.touch(String(update.sessionUpdate ?? ""));
		switch (update.sessionUpdate) {
			case "agent_message_chunk":
				if (update.content?.type === "text") turn?.text("text", update.content.text);
				return;
			case "agent_thought_chunk":
				if (update.content?.type === "text") turn?.text("thinking", update.content.text);
				return;
			case "tool_call":
				// pi's own tools arrive over MCP; only native actions are mirrored here.
				if (!isHostCall(update)) turn.actionStarted(update);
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
				const current = live.reported;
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
