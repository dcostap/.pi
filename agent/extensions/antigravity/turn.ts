// One `agy` turn: one ACP `session/prompt` (plus steers), mirrored into pi messages.
//
// `agy` runs the turn on its own. Everything it reports goes into one queue, which the
// pi stream of the current provider call drains:
// - text and thinking become content blocks;
// - a native `agy` action (its own read, edit, terminal, …) ends the pi message with a
//   call to `agy_action`, whose pi execution only waits for `agy` to report the result;
// - a call to one of pi's tools (over MCP) ends the pi message with that tool call; pi's
//   loop runs it, and the result goes back to `agy` when pi calls the provider again;
// - the answer to the last prompt ends the turn.
// Between two provider calls nothing is lost: the queue keeps what `agy` sends meanwhile.
//
// A timer (`agy`'s `schedule` tool) runs in the background: the model ends its turn and
// `agy` keeps the prompt open until the timer fires. pi shows the timer row as done at
// once. When the model stops and only timers remain, the turn parks: the pi message ends
// and pi is free, but the prompt stays open. A new message from the person joins it as a
// steer, which keeps the timers. When `agy` works again on its own, the turn asks pi for a
// new turn (a wake) and shows the work there.

import { randomBytes } from "node:crypto";
import { AcpError } from "./acp.ts";
import type { AssistantMessage, AssistantMessageEventStream, Model } from "@earendil-works/pi-ai";
import { ACTION_TOOL } from "./guide.ts";
import { linkId } from "./history.ts";
import type { McpResult } from "./mcp.ts";

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
const ACTION_OUTPUT_CHARS = 20_000;

export type Action = {
	id: string;
	name: string;
	title: string;
	done: boolean;
	isError: boolean;
	output: string;
	waiters: (() => void)[];
};

type Item =
	| { type: "text" | "thinking"; text: string }
	| { type: "call"; id: string; name: string; args: Record<string, unknown> }
	| { type: "end" }
	| { type: "fail"; reason: "error" | "aborted"; message: string };

type PendingCall = { resolve: (result: McpResult) => void; relayed: boolean; timer: NodeJS.Timeout };
type PromptOutcome = { answer?: any; error?: unknown; settled: boolean; notAccepted?: true };

/** `agy`'s own timer tool. It runs in the background until the timer fires. */
const TIMER_TOOL = "schedule";
const WAKE_TEXT = "Antigravity continued on its own.";
const PERMISSION_WAIT = /^Can't add this prompt to session .+: the running prompt is waiting for a permission or question answer(?:;|$)/;

/** How `agy` ends the text of a turn whose model request failed: "\n⚠ NOT_FOUND (code 404): …\n". */
const FAILURE_NOTICE = /(?:^|\n)⚠ ([A-Z_]+) \(code \d+\): [^\n]*\n$/;

const QUOTA_WORDS = /RESOURCE_EXHAUSTED|\b429\b/i;
const QUOTA =
	"Antigravity: Google answered RESOURCE_EXHAUSTED (code 429): your plan's quota exceeded for now, or Gemini is too busy. Wait a little or switch to another model, then send your message again.";

export interface TurnHost {
	readonly conversationId: string;
	readonly relayMs: number;
	prompt(blocks: Record<string, unknown>[]): Promise<any>;
	/** Waits for permission replies and checks that the same program and model can take a steer. */
	waitForSteerRetry(): Promise<boolean>;
	/** How long `agy` stays quiet after a model step before a turn that waits on a timer parks. */
	readonly quietMs: number;
	/** Asks pi for a new turn: `agy` works again on a parked turn. */
	wake(text: string): void;
	/** No ACP update waits to be handled. */
	settled(): boolean;
	/** Tells the person something that no pi turn shows. */
	notify(text: string): void;
	cancel(): void;
	stopProcess(): void;
	/** The token of the pi message the native conversation ends with, once the turn is over. */
	tip(token: string): void;
	log(text: string): void;
}

export class Turn {
	private queue: Item[] = [];
	private stream: AssistantMessageEventStream | undefined;
	private output!: AssistantMessage;
	private token = "";
	/** The token of the last message pi received. */
	private recorded = "";
	private started = false;
	private open: { kind: "text" | "thinking"; index: number } | undefined;
	private readonly signals: { signal: AbortSignal; listener: () => void }[] = [];
	private outstanding = 0;
	/** Outstanding sends that wait for a retry, not an ACP answer. */
	private retrying = 0;
	/** Prompt outcomes in send order. A steer that did not enter the turn does not decide it. */
	private readonly outcomes: PromptOutcome[] = [];
	private lastAnswer: any;
	private said = "";
	private ending = false;
	private closed = false;
	/** After an abort: the tip to publish once `agy` confirms that its prompts stopped. */
	private tipAfterCancel: string | undefined;
	/** The program stopped: the native conversation may hold more than pi recorded. */
	private noTip = false;
	private settleFinished!: () => void;
	/** Resolves once the turn is over in pi and `agy` answered every prompt (or stopped). */
	readonly finished: Promise<void>;
	/** Tool call ids this turn gave pi. */
	readonly ids = new Set<string>();
	readonly sentKeys = new Set<string>();

	get resultKnown(): boolean {
		return !this.noTip && this.outcomes.every((outcome) => outcome.settled && outcome.error === undefined);
	}

	get canDrainAnswer(): boolean {
		return !this.nativeActive && this.queue.some((item) => item.type === "end" || item.type === "fail") && !this.queue.some((item) => item.type === "call");
	}

	noteBeforeEnd(message: string): void {
		const i = this.queue.findIndex((item) => item.type === "end" || item.type === "fail");
		if (i >= 0) this.queue.splice(i, 0, { type: "text", text: `\n\n${message}` });
	}
	readonly actions = new Map<string, Action>();
	private readonly actionsByAcp = new Map<string, Action>();
	private readonly pending = new Map<string, PendingCall>();
	private readonly relayed = new Map<string, McpResult>();
	private readonly awaiting = new Map<string, (result: McpResult) => void>();
	private readonly awaitingPromise = new Map<string, Promise<McpResult>>();
	/** Timers that did not fire yet, by ACP id, with the prompt `agy` wakes the model with. */
	private readonly timers = new Map<string, string>();
	/** pi's message ended while `agy` waits on a timer. */
	private parkedNow = false;
	/** A parked turn asked pi for a wake. */
	private wakingNow = false;
	/** What the next wake says: the timer that ended last while the turn was parked. */
	private wakeText = WAKE_TEXT;
	/** The last ACP update was the end of a model step (`usage_update`). */
	private stepEnded = false;
	private quiet: NodeJS.Timeout | undefined;
	contextUsed: number | undefined;
	thinkingLevel: string | undefined;

	constructor(private readonly host: TurnHost, private model: Model<any>) {
		this.finished = new Promise((resolve) => (this.settleFinished = resolve));
	}

	get over(): boolean {
		return this.closed;
	}

	/** `agy` still works on a prompt of this turn. Permissions and tool calls count only then. */
	get nativeActive(): boolean {
		return this.outstanding > this.retrying;
	}

	/** pi's message ended, but `agy` keeps the prompt open for a timer. */
	get parked(): boolean {
		return this.parkedNow;
	}

	/** A parked turn asked pi for a new turn. */
	get waking(): boolean {
		return this.wakingNow;
	}

	/** The token of the last message pi received: on a parked turn, the parked message. */
	get lastToken(): string {
		return this.recorded;
	}

	/** pi starts a turn on a parked one: a wake, or a new message from the person. */
	resume(): void {
		this.parkedNow = false;
		this.wakingNow = false;
		this.wakeText = WAKE_TEXT;
	}

	/** An ACP update for this turn arrived. A turn that waits on a timer parks once `agy` is quiet. */
	touch(kind: string): void {
		this.stepEnded = kind === "usage_update";
		this.armQuiet();
	}

	/** Takes the pi stream of one provider call and drains the queue into it. */
	attach(stream: AssistantMessageEventStream, model: Model<any>, signal: AbortSignal | undefined): void {
		if (this.closed) {
			stream.push({ type: "error", reason: "error", error: this.errorMessage(model, "This Antigravity turn is over.") });
			stream.end();
			return;
		}
		this.stream = stream;
		this.model = model;
		this.token = randomBytes(6).toString("hex");
		this.output = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			responseId: linkId(this.host.conversationId, this.token),
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { ...ZERO_COST } },
			stopReason: "stop",
			timestamp: Date.now(),
		};
		if (this.thinkingLevel) (this.output as any).providerThinkingLevel = this.thinkingLevel;
		this.started = false;
		this.said = "";
		this.open = undefined;
		if (signal) {
			const listener = () => this.abort();
			if (signal.aborted) queueMicrotask(listener);
			else {
				signal.addEventListener("abort", listener, { once: true });
				this.signals.push({ signal, listener });
			}
		}
		this.pump();
		this.armQuiet();
	}

	private armQuiet(): void {
		clearTimeout(this.quiet);
		this.quiet = undefined;
		if (this.timers.size === 0 || this.closed || this.parkedNow) return;
		this.quiet = setTimeout(() => this.maybePark(), this.host.quietMs);
		this.quiet.unref?.();
	}

	/**
	 * `agy` sends no event when the model ends its turn while a timer waits. The sign is a
	 * model step that ended (`usage_update`) with nothing after it, while pi waits for more
	 * and every other action is done.
	 */
	private maybePark(): void {
		this.quiet = undefined;
		if (this.closed || this.parkedNow || !this.stepEnded || !this.stream || !this.started || this.queue.length > 0) return;
		if (this.outstanding === 0 || this.retrying > 0 || this.timers.size === 0 || this.pending.size > 0) return;
		for (const action of this.actions.values()) if (!action.done) return;
		// Updates that wait behind a slow stream observer are not quiet.
		if (!this.host.settled()) return this.armQuiet();
		this.host.log("park: agy waits on a timer");
		this.parkedNow = true;
		// The tip stays claimed while `agy` keeps the prompt open: no other process may resume it.
		this.finish("stop", undefined, false);
	}

	/** A parked turn ends without new work. pi already shows all of it. */
	private closeParked(failure: string | undefined): void {
		this.close();
		if (!failure) this.host.tip(this.recorded);
		if (failure) this.host.notify(failure);
		this.maybeFinished();
	}

	/** `agy` works again on a parked turn: ask pi for a turn that shows it. */
	private requestWake(): void {
		if (!this.parkedNow || this.wakingNow || this.closed) return;
		this.wakingNow = true;
		this.host.log("wake: agy works again on a parked turn");
		this.host.wake(this.wakeText);
	}

	/** Sends a prompt into the turn: the first one, or a steer while it runs. */
	send(blocks: Record<string, unknown>[]): void {
		if (this.closed) return;
		const steer = this.nativeActive;
		// A steer that arrives after `agy` answered starts its next step: the turn goes on.
		const end = this.queue.findIndex((item) => item.type === "end");
		if (end >= 0) this.queue.splice(end, 1);
		this.ending = false;
		// The model has a new step to do: the step that ended before this prompt does not count.
		this.stepEnded = false;
		this.outstanding++;
		const outcome: PromptOutcome = { settled: false };
		this.outcomes.push(outcome);
		void this.sendPrompt(blocks, outcome, steer);
	}

	private async sendPrompt(blocks: Record<string, unknown>[], outcome: PromptOutcome, steer: boolean): Promise<void> {
		let retried = false;
		for (;;) {
			try {
				outcome.answer = await this.host.prompt(blocks);
				break;
			} catch (error) {
				if (!steer || !(error instanceof AcpError) || !PERMISSION_WAIT.test(error.message)) {
					outcome.error = error ?? new Error("unknown error");
					break;
				}
			}
			// `agy` did not take this steer. Never retry after a cancel, an end, or a newer prompt.
			this.retrying++;
			const retry = !retried && !this.closed && this.nativeActive && await this.host.waitForSteerRetry()
				&& !this.closed && !this.noTip && this.nativeActive && this.outcomes.at(-1) === outcome;
			this.retrying--;
			if (!retry) {
				outcome.notAccepted = true;
				if (!this.closed) this.host.notify("Antigravity did not accept your message while it waited for a permission or question answer. Send your message again.");
				this.armQuiet();
				break;
			}
			retried = true;
			this.stepEnded = false;
		}
		outcome.settled = true;
		this.promptSettled();
	}

	private promptSettled(): void {
		if (--this.outstanding > 0) return;
		// `agy` answered every prompt: an action it never reported done will not finish now.
		this.releaseActions("Antigravity ended the turn without reporting this action's result. It may or may not have run.");
		if (this.closed) {
			// A cancel that `agy` confirmed: the branch may continue the conversation. A
			// prompt that failed (the program stopped) leaves the tip empty.
			const tip = this.tipAfterCancel;
			this.tipAfterCancel = undefined;
			if (tip !== undefined && !this.noTip && this.outcomes.every((outcome) => outcome.error === undefined)) this.host.tip(tip);
			return this.maybeFinished();
		}
		const newest = this.outcomes.findLast((outcome) => !outcome.notAccepted);
		// Parked, and `agy` ended without new work.
		if (this.parkedNow && !this.wakingNow) {
			const normal = newest?.error === undefined && newest?.answer?.stopReason === "end_turn";
			return this.closeParked(normal ? undefined : "Antigravity ended a turn that waited on a timer. The timer will not fire.");
		}
		if (this.ending) return;
		this.ending = true;
		// An accepted steer ends the earlier prompt at once, without usage. The newest prompt decides:
		// its answer carries the usage, and its failure is the turn's failure.
		if (newest && newest.error === undefined) {
			this.lastAnswer = newest.answer;
			this.push({ type: "end" });
		} else {
			const error = newest?.error;
			const message = error instanceof Error ? error.message : String(error ?? "unknown error");
			const quota = QUOTA_WORDS.test(message) || (error instanceof AcpError && error.code === 429);
			this.push({ type: "fail", reason: "error", message: quota ? QUOTA : message });
		}
	}

	text(kind: "text" | "thinking", text: string): void {
		if (!text || this.closed) return;
		const last = this.queue[this.queue.length - 1];
		if (last?.type === kind) last.text += text;
		else this.push({ type: kind, text });
		this.requestWake();
	}

	/** A native `agy` action started. pi shows it as an `agy_action` call. */
	actionStarted(update: any): void {
		if (this.closed) return;
		const acpId = String(update.toolCallId ?? "");
		if (!acpId || this.actionsByAcp.has(acpId)) return this.actionUpdated(update);
		const id = `agy_${randomBytes(8).toString("hex")}`;
		const name = String(update.name ?? update.kind ?? "action");
		const title = String(update.title ?? name);
		const action: Action = { id, name, title, done: false, isError: false, output: "", waiters: [] };
		this.actions.set(id, action);
		this.actionsByAcp.set(acpId, action);
		const args: Record<string, unknown> = { tool: name, title };
		if (typeof update.kind === "string") args.kind = update.kind;
		const input = update.rawInput ?? update.args;
		if (input !== undefined) args.input = input;
		if (Array.isArray(update.locations) && update.locations.length) args.paths = update.locations.map((location: any) => location?.path).filter(Boolean);
		this.push({ type: "call", id, name: ACTION_TOOL, args });
		if (name === TIMER_TOOL && update.status !== "completed" && update.status !== "failed") {
			// The model goes on at once, so pi does too. The timer's end is a wake, not a result.
			this.timers.set(acpId, timerPrompt(input));
			action.done = true;
			action.output = timerText(input);
			return;
		}
		this.actionUpdated(update);
	}

	actionUpdated(update: any): void {
		const acpId = String(update.toolCallId ?? "");
		const timer = this.timers.get(acpId);
		if (timer !== undefined) {
			if (update.status !== "completed" && update.status !== "failed") return;
			this.timers.delete(acpId);
			if (update.status === "failed") this.host.notify(`Antigravity timer failed: ${actionOutput(update).slice(0, ACTION_OUTPUT_CHARS)}`);
			// The wake comes with the model's next output, if any: an end alone needs no pi turn.
			if (this.parkedNow && !this.wakingNow) this.wakeText = update.status === "failed" ? "Antigravity timer failed." : timer ? `Antigravity timer fired: ${timer}` : WAKE_TEXT;
			return;
		}
		const action = this.actionsByAcp.get(acpId);
		if (!action || action.done) return;
		if (update.status !== "completed" && update.status !== "failed") return;
		action.done = true;
		action.isError = update.status === "failed";
		const output = actionOutput(update);
		action.output = output.length > ACTION_OUTPUT_CHARS ? `${output.slice(0, ACTION_OUTPUT_CHARS)}\n[… ${output.length - ACTION_OUTPUT_CHARS} more characters]` : output;
		for (const waiter of action.waiters.splice(0)) waiter();
	}

	/** Waits until `agy` reports the native action done, or the turn ends. */
	waitAction(id: string, signal: AbortSignal | undefined): Promise<Action | undefined> {
		const action = this.actions.get(id);
		if (!action) return Promise.resolve(undefined);
		if (action.done || this.closed) return Promise.resolve(action);
		return new Promise((resolve) => {
			const done = () => {
				signal?.removeEventListener("abort", done);
				resolve(action);
			};
			action.waiters.push(done);
			signal?.addEventListener("abort", done, { once: true });
		});
	}

	/** `agy` called one of pi's tools. The answer waits for pi's tool result. */
	toolCall(name: string, args: Record<string, unknown>): Promise<McpResult> {
		if (this.closed) return Promise.resolve(errorResult("The turn this call belonged to is over."));
		const id = `agy_${randomBytes(8).toString("hex")}`;
		return new Promise((resolve) => {
			// `agy` stops waiting on an MCP call after 180 s. A longer pi tool answers
			// "still running" before that, and `agy` continues with `await_result`.
			const timer = setTimeout(() => {
				const pending = this.pending.get(id);
				if (!pending || pending.relayed) return;
				pending.relayed = true;
				this.host.log(`relay ${name} ${id}`);
				pending.resolve(stillRunning(id));
			}, this.host.relayMs);
			timer.unref?.();
			this.pending.set(id, { resolve, relayed: false, timer });
			this.queue.push({ type: "call", id, name, args });
			this.requestWake();
			// Give sibling MCP requests in this I/O cycle a chance to join the same Pi message.
			setImmediate(() => this.pump());
		});
	}

	/** pi's result for a tool call of this turn. */
	deliver(id: string, result: McpResult): void {
		const pending = this.pending.get(id);
		if (!pending) return;
		this.stepEnded = false;
		this.pending.delete(id);
		clearTimeout(pending.timer);
		if (!pending.relayed) return pending.resolve(result);
		const waiter = this.awaiting.get(id);
		if (waiter) {
			this.awaiting.delete(id);
			waiter(result);
		} else this.relayed.set(id, result);
	}

	/** `await_result` for a call that answered "still running". */
	awaitResult(id: string): Promise<McpResult> {
		const ready = this.relayed.get(id);
		if (ready) {
			this.relayed.delete(id);
			return Promise.resolve(ready);
		}
		if (!this.pending.get(id)?.relayed) return Promise.resolve(errorResult(`No running call has call_id ${id}.`));
		// A second wait for the same call shares the first one.
		const shared = this.awaitingPromise.get(id);
		if (shared) return shared;
		const promise = new Promise<McpResult>((resolve) => {
			const timer = setTimeout(() => {
				if (this.awaiting.get(id) !== settle) return;
				this.awaiting.delete(id);
				resolve(stillRunning(id));
			}, this.host.relayMs);
			timer.unref?.();
			const settle = (result: McpResult) => {
				clearTimeout(timer);
				resolve(result);
			};
			this.awaiting.set(id, settle);
		});
		this.awaitingPromise.set(id, promise);
		void promise.then(() => this.awaitingPromise.delete(id));
		return promise;
	}

	/** The user stopped the turn: cancel it in `agy` and end it in pi. */
	abort(): void {
		if (this.closed) return;
		this.host.log("abort");
		this.host.cancel();
		this.close();
		this.tipAfterCancel = undefined;
		this.finish("aborted", "Operation aborted", false);
		// Stopped between two messages: the branch ends with the last one pi received. It
		// may continue the conversation only once `agy` stopped too.
		if (this.outstanding > 0) this.tipAfterCancel = this.recorded;
		else if (!this.noTip) this.host.tip(this.recorded);
		const timer = setTimeout(() => {
			if (this.outstanding > 0) {
				this.host.log("cancel unanswered: stopping the program");
				this.host.stopProcess();
			}
		}, 10_000);
		timer.unref?.();
		this.maybeFinished();
	}

	/** The program stopped while the turn ran. */
	lost(reason: string): void {
		if (this.closed) return;
		this.noTip = true;
		// Parked: pi already shows the whole turn, but the timers are gone with the program.
		if (this.parkedNow && !this.wakingNow) return this.closeParked(`${reason} A timer waited; it will not fire.`);
		const message = `${reason} The turn ended early. Some of its actions may have run, so check the result. Nothing was sent again.`;
		this.queue = this.queue.filter((item) => item.type === "text" || item.type === "thinking");
		this.releaseActions("Antigravity stopped before this action finished. It may or may not have run.");
		this.push({ type: "fail", reason: "error", message });
		this.ending = true;
	}

	private releaseActions(text: string): void {
		for (const action of this.actions.values()) {
			if (action.done) continue;
			action.done = true;
			action.isError = true;
			action.output = text;
			for (const waiter of action.waiters.splice(0)) waiter();
		}
	}

	private push(item: Item): void {
		this.queue.push(item);
		this.requestWake();
		this.pump();
	}

	private pump(): void {
		while (this.stream && this.queue.length > 0) {
			const item = this.queue.shift()!;
			switch (item.type) {
				case "text":
				case "thinking":
					this.append(item.type, item.text);
					break;
				case "call":
					this.emitCall(item.id, item.name, item.args);
					while (item.name !== ACTION_TOOL && this.queue[0]?.type === "call" && this.queue[0].name !== ACTION_TOOL) {
						const sibling = this.queue.shift()! as Extract<Item, { type: "call" }>;
						this.emitCall(sibling.id, sibling.name, sibling.args);
					}
					this.finish("toolUse");
					return;
				case "end":
					this.complete();
					return;
				case "fail":
					this.close();
					this.finish(item.reason, item.message);
					this.maybeFinished();
					return;
			}
		}
	}

	private append(kind: "text" | "thinking", text: string): void {
		const stream = this.stream!;
		this.start();
		if (this.open?.kind !== kind) {
			this.closeBlock();
			const index = this.output.content.length;
			this.output.content.push(kind === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "" });
			this.open = { kind, index };
			stream.push({ type: kind === "text" ? "text_start" : "thinking_start", contentIndex: index, partial: this.output });
		}
		const block: any = this.output.content[this.open.index];
		if (kind === "text") {
			block.text += text;
			this.said += text;
		} else block.thinking += text;
		stream.push({ type: kind === "text" ? "text_delta" : "thinking_delta", contentIndex: this.open.index, delta: text, partial: this.output });
	}

	private emitCall(id: string, name: string, args: Record<string, unknown>): void {
		const stream = this.stream!;
		this.start();
		this.closeBlock();
		const call = { type: "toolCall" as const, id, name, arguments: args as any };
		const index = this.output.content.length;
		this.output.content.push(call);
		this.ids.add(id);
		stream.push({ type: "toolcall_start", contentIndex: index, partial: this.output });
		stream.push({ type: "toolcall_end", contentIndex: index, toolCall: call, partial: this.output });
	}

	private complete(): void {
		const answer = this.lastAnswer;
		const stop = answer?.stopReason;
		const usage = answer?.usage;
		const failure = FAILURE_NOTICE.exec(this.said)?.[1];
		this.close();
		if (usage) this.recordUsage(usage);
		if (stop === "cancelled") this.finish("aborted", "Operation aborted");
		else if (stop === "refusal") this.finish("error", "Antigravity refused the turn. Your plan's limit may be spent.");
		else if (failure) {
			// A turn that fails after some model steps still reports usage, so the notice decides.
			// pi retries errors that name a code such as 429 or 503, and the bridge refuses that
			// resend, which would hide the reason. So this names only the status: the message text
			// has the full notice. "quota exceeded" is an error that pi does not retry.
			this.finish("error", QUOTA_WORDS.test(failure) ? QUOTA : `Antigravity: the model request failed with ${failure}, so the turn stopped early. Send a new message to continue.`);
		} else if (!usage) {
			// `agy` can also end a failed turn with other words and no usage.
			const said = this.said.trim();
			this.finish("error", QUOTA_WORDS.test(said) ? QUOTA : said || "Antigravity ended the turn without an answer.");
		} else this.finish(stop === "max_tokens" || stop === "max_turn_requests" ? "length" : "stop");
		this.maybeFinished();
	}

	private recordUsage(usage: any): void {
		const input = Number(usage.inputTokens) || 0;
		const cached = Math.min(input, Number(usage.cachedReadTokens) || 0);
		const result = this.output.usage;
		result.input = input - cached;
		result.cacheRead = cached;
		result.cacheWrite = Number(usage.cachedWriteTokens) || 0;
		result.output = Number(usage.outputTokens) || 0;
		const thought = Number(usage.thoughtTokens);
		if (Number.isFinite(thought)) result.reasoning = thought;
	}

	/** Ends the current pi message. Only the turn's last message carries `agy`'s usage. */
	private finish(reason: "stop" | "length" | "toolUse" | "error" | "aborted", errorMessage?: string, publishTip = true): void {
		const stream = this.stream;
		if (!stream) return;
		this.closeBlock();
		this.stream = undefined;
		const usage = this.output.usage;
		// The context meter reads totalTokens. Intermediate messages report only the
		// context size, so pi's cache accounting skips them (no prompt tokens).
		usage.totalTokens = this.contextUsed ?? usage.input + usage.cacheRead + usage.output;
		this.output.stopReason = reason;
		if (errorMessage) this.output.errorMessage = errorMessage;
		this.recorded = this.token;
		// Mid-turn the tip stays invalid: a crash now must not resume a conversation
		// that holds more than the session recorded.
		if (reason !== "toolUse" && publishTip && !this.noTip) this.host.tip(this.token);
		if (reason === "error" || reason === "aborted") stream.push({ type: "error", reason, error: this.output });
		else {
			this.start(stream);
			stream.push({ type: "done", reason, message: this.output });
		}
		stream.end();
	}

	/** No more pi messages: release what waits on the turn. */
	private close(): void {
		if (this.closed) return;
		this.closed = true;
		this.queue = [];
		clearTimeout(this.quiet);
		this.timers.clear();
		for (const { signal, listener } of this.signals.splice(0)) signal.removeEventListener("abort", listener);
		for (const [id, pending] of this.pending) {
			clearTimeout(pending.timer);
			if (!pending.relayed) pending.resolve(errorResult("The turn ended before this call finished."));
			this.pending.delete(id);
		}
		for (const waiter of this.awaiting.values()) waiter(errorResult("The turn ended before this call finished."));
		this.awaiting.clear();
		for (const action of this.actions.values()) for (const waiter of action.waiters.splice(0)) waiter();
	}

	private maybeFinished(): void {
		if (this.closed && this.outstanding === 0) this.settleFinished();
	}

	private start(stream = this.stream): void {
		if (this.started || !stream) return;
		this.started = true;
		stream.push({ type: "start", partial: this.output });
	}

	private closeBlock(): void {
		const open = this.open;
		const stream = this.stream;
		this.open = undefined;
		if (!open || !stream) return;
		const block: any = this.output.content[open.index];
		if (open.kind === "text") stream.push({ type: "text_end", contentIndex: open.index, content: block.text, partial: this.output });
		else stream.push({ type: "thinking_end", contentIndex: open.index, content: block.thinking, partial: this.output });
	}

	private errorMessage(model: Model<any>, text: string): AssistantMessage {
		return {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { ...ZERO_COST } },
			stopReason: "error",
			errorMessage: text,
			timestamp: Date.now(),
		};
	}
}

/** The prompt a timer wakes the model with. */
function timerPrompt(input: any): string {
	return typeof input?.Prompt === "string" ? input.Prompt : "";
}

/** The row text of a timer that `agy` started. */
function timerText(input: any): string {
	const seconds = Number(input?.DurationSeconds);
	if (Number.isFinite(seconds) && seconds > 0) {
		const time = seconds >= 60 && seconds % 60 === 0 ? `${seconds / 60} min` : `${seconds} s`;
		return `Timer requested: ${time}. Antigravity continues when it fires.`;
	}
	if (typeof input?.CronExpression === "string") return `Schedule set: ${input.CronExpression}. Antigravity continues when it fires.`;
	return "Timer requested. Antigravity continues when it fires.";
}

function errorResult(text: string): McpResult {
	return { content: [{ type: "text", text }], isError: true };
}

function stillRunning(id: string): McpResult {
	return { content: [{ type: "text", text: `still running: call_id=${id}. Call await_result with this call_id to keep waiting. Do not run the original call again.` }] };
}

/** The words a native action finished with: its text content, its diffs, else its raw output. */
export function actionOutput(update: any): string {
	const parts: string[] = [];
	for (const item of Array.isArray(update.content) ? update.content : []) {
		if (item?.type === "content" && item.content?.type === "text") parts.push(String(item.content.text));
		else if (item?.type === "diff") parts.push(diffText(String(item.path ?? ""), item.oldText, item.newText));
	}
	if (parts.length === 0 && update.rawOutput !== undefined && update.rawOutput !== null) {
		parts.push(typeof update.rawOutput === "string" ? update.rawOutput : JSON.stringify(update.rawOutput));
	}
	return parts.join("\n").trim() || (update.status === "failed" ? "Failed." : "Done.");
}

/** A short line diff: the changed middle of the file, after the common start and end. */
function diffText(path: string, before: unknown, after: unknown): string {
	const oldLines = typeof before === "string" ? before.split("\n") : [];
	const newLines = typeof after === "string" ? after.split("\n") : [];
	if (typeof before !== "string") return `Created ${path} (${newLines.length} lines)`;
	let start = 0;
	while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) start++;
	let end = 0;
	while (end < oldLines.length - start && end < newLines.length - start && oldLines[oldLines.length - 1 - end] === newLines[newLines.length - 1 - end]) end++;
	const removed = oldLines.slice(start, oldLines.length - end).map((line) => `-${line}`);
	const added = newLines.slice(start, newLines.length - end).map((line) => `+${line}`);
	const body = [...removed, ...added];
	const shown = body.length > 80 ? [...body.slice(0, 80), `… ${body.length - 80} more changed lines`] : body;
	return `Edited ${path} at line ${start + 1}\n${shown.join("\n")}`;
}
