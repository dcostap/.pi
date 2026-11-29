import {
	AssistantMessageComponent, SkillInvocationMessageComponent, ToolExecutionComponent, UserMessageComponent,
	type ExtensionAPI, type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	Container, MouseRegion, Spacer, truncateToWidth, visibleWidth, type Component, type TuiMouseEvent,
} from "@earendil-works/pi-tui";

// Pi has no transcript grouping API. This extension replaces the render of Pi's chat container,
// and of each assistant message's content container, so that it can skip steps and add fold lines.
// Container.handleMouse uses the layout that render records, so clicks reach the fold lines.

type Layout = { width: number; children: Component[]; parts: string[][]; lines: string[] };
type Box = Pick<Container, "children" | "render"> & { childLines?: Layout };
type Message = { stopReason?: string; content: { type: string; text?: string }[] };
type Assistant = Component & {
	contentContainer: Box;
	isStreaming: boolean;
	outputPad: number;
	lastMessage?: Message;
};
type Run = { state: "working" | "settled" | "aborted" };
type Tui = {
	children: Component[];
	mode?: string;
	readonly isFollowingOutput?: boolean;
	requestRender(): void;
	handleViewportInput?(data: string): unknown;
};
type Plan = { hidden: Set<Component>; folds: Map<Component, FoldLine>; tails: Map<Component, FoldLine> };
type Piece = { component: Component; box: Box; owner: Component; index: number };
type Kind = "step" | "glue" | "other";

const baseRender = Container.prototype.render;
const WIDGET = "fold-steps";

/** Expanded folds, keyed by the first step: its chat child and its index in that child (-1 for the child). */
const expanded = new WeakMap<Component, Set<number>>();
let plans = new WeakMap<Box, Plan>();
// Keep existing folds when the user scrolls up. Admit new folds only at the bottom.
let foldable = new WeakSet<Assistant>();
// Fold lines are rebuilt on each render. Keep hover on the same step, not the temporary line.
let hovered: Piece | undefined;
let hoverSeen = false;

function setHover(tui: Tui, piece?: Piece): void {
	if (hovered?.owner === piece?.owner && hovered?.index === piece?.index) return;
	hovered = piece;
	tui.requestRender();
}

function planFor(box: Box): Plan {
	let plan = plans.get(box);
	if (!plan) plans.set(box, plan = { hidden: new Set(), folds: new Map(), tails: new Map() });
	return plan;
}

function renderPlanned(this: Box, width: number): string[] {
	const plan = plans.get(this);
	if (!plan) return baseRender.call(this, width);
	const children: Component[] = [];
	const parts: string[][] = [];
	const add = (component: Component) => {
		children.push(component);
		parts.push(component.render(width));
	};
	for (const child of this.children) {
		const fold = plan.folds.get(child);
		if (fold) add(fold);
		if (!plan.hidden.has(child)) add(child);
		const tail = plan.tails.get(child);
		if (tail) add(tail);
	}
	this.childLines = { width, children, parts, lines: parts.flat() };
	return this.childLines.lines;
}

class FoldLine implements Component {
	private labelWidth = 0;

	constructor(
		private tui: Tui, private theme: Theme, private piece: Piece,
		private label: string, private blank: boolean, private pad: number,
	) {}

	render(width: number): string[] {
		const label = this.label;
		this.labelWidth = Math.min(visibleWidth(label), Math.max(0, width - this.pad));
		const styled = hovered?.owner === this.piece.owner && hovered.index === this.piece.index
			? this.theme.underline(label) : label;
		const line = truncateToWidth(" ".repeat(this.pad) + this.theme.fg("muted", styled), width);
		return this.blank ? ["", line] : [line];
	}

	handleMouse(event: TuiMouseEvent) {
		const hit = event.y === (this.blank ? 1 : 0) && event.x >= this.pad && event.x < this.pad + this.labelWidth;
		if (event.type === "move") {
			hoverSeen = true;
			setHover(this.tui, hit ? this.piece : undefined);
			return hit ? { handled: true, render: false } : undefined;
		}
		if (hit && event.type !== "wheel") hoverSeen = true;
		if (!hit || event.button !== "left" || (event.type !== "press" && event.type !== "click")) return undefined;
		// Handle the press too, so clicking the summary does not start a text selection.
		if (event.type === "press") return { handled: true, render: false };
		const { owner, index } = this.piece;
		const open = expanded.get(owner) ?? new Set<number>();
		if (open.has(index)) open.delete(index);
		else open.add(index);
		expanded.set(owner, open);
		this.tui.requestRender();
		return { handled: true };
	}

	invalidate() {}
}

function finished(last: Assistant, run: Run | undefined, nextInput: boolean): boolean {
	const message = last.lastMessage;
	if (last.isStreaming || !message || message.stopReason === "aborted" || message.stopReason === "error") return false;
	if (run) return run.state === "settled";
	// Replay has no run events. A later input closes the preceding segment.
	return nextInput || message.stopReason === "stop" || (message.stopReason === "length" &&
		!message.content.some((part) => part.type === "toolCall"));
}

function kind(component: Component, inAssistant: boolean): Kind {
	if (component instanceof Spacer) return "glue";
	if (component instanceof ToolExecutionComponent) return "step";
	// Pi wraps each thinking block in a MouseRegion. Assistant text is Markdown.
	if (inAssistant && component instanceof MouseRegion) return "step";
	return "other";
}

/** Flatten a turn: assistant messages contribute their content blocks, so thinking can fold with tools. */
function pieces(turn: Component[], chat: Box): (Piece & { kind: Kind })[] {
	return turn.flatMap((owner) => {
		if (!(owner instanceof AssistantMessageComponent)) {
			return [{ component: owner, box: chat, owner, index: -1, kind: kind(owner, false) }];
		}
		const box = (owner as unknown as Assistant).contentContainer;
		box.render = renderPlanned;
		return box.children.map((component, index) => ({ component, box, owner, index, kind: kind(component, true) }));
	});
}

function planTurn(tui: Tui, theme: Theme, chat: Box, turn: Component[], last: Assistant): void {
	if (!foldable.has(last) && tui.isFollowingOutput !== true) return;
	foldable.add(last);
	const flat = pieces(turn, chat);
	let start = -1;
	let end = -1;
	const close = () => {
		if (start < 0) return;
		const run = flat.slice(start, end + 1);
		const first = run[0]!;
		const open = expanded.get(first.owner)?.has(first.index) ?? false;
		const steps = run.filter((piece) => piece.kind === "step").length;
		// Tool components start with their own blank line; thinking follows a spacer in its message.
		const pad = last.outputPad ?? 1;
		const label = `${open ? "▾" : "▸"} ${steps} step${steps === 1 ? "" : "s"}`;
		const fold = new FoldLine(tui, theme, first, label, first.box === chat, pad);
		planFor(first.box).folds.set(first.component, fold);
		if (open) {
			const tail = flat[end]!;
			planFor(tail.box).tails.set(tail.component, new FoldLine(tui, theme, first, "▴ Collapse steps", false, pad));
		} else {
			for (const piece of run) planFor(piece.box).hidden.add(piece.component);
		}
		start = -1;
	};
	flat.forEach((piece, index) => {
		if (piece.kind === "step") {
			if (start < 0) start = index;
			end = index;
		} else if (piece.kind === "other") close();
	});
	close();
}

function renderChat(tui: Tui, theme: Theme, chat: Box, width: number, runs: WeakMap<Message, Run>): string[] {
	plans = new WeakMap();
	if (tui.mode === "fullscreen") {
		let turn: Component[] = [];
		let last: Assistant | undefined;
		let run: Run | undefined;
		const finish = (nextInput = false) => {
			if (last && finished(last, run, nextInput)) planTurn(tui, theme, chat, turn, last);
			turn = [];
			last = undefined;
			run = undefined;
		};
		for (const child of chat.children) {
			if (child instanceof AssistantMessageComponent) {
				const assistant = child as unknown as Assistant;
				const nextRun = assistant.lastMessage && runs.get(assistant.lastMessage);
				// Use run boundaries even when an input has no visible user component.
				if (last && run !== nextRun) finish();
				last = assistant;
				run = nextRun;
			} else if (child instanceof UserMessageComponent || child instanceof SkillInvocationMessageComponent) {
				finish(true);
			}
			turn.push(child);
		}
		finish();
	}
	return renderPlanned.call(chat, width);
}

/** Pi's document holds the header, the loaded resources, and the chat, in that order. */
function findChat(tui: Tui): Box | undefined {
	const document = tui.children[0];
	if (!(document instanceof Container) || document.children.length !== 3) return;
	const chat = document.children[2];
	return chat instanceof Container ? chat as unknown as Box : undefined;
}

export default function foldSteps(pi: ExtensionAPI) {
	let restore: (() => void) | undefined;
	let current: Tui | undefined;
	let activeRun: Run | undefined;
	let runs = new WeakMap<Message, Run>();

	pi.on("agent_start", () => {
		// Retries and queued inputs can start another low-level run before the session settles.
		if (current) activeRun ??= { state: "working" };
	});
	pi.on("message_end", ({ message }) => {
		if (activeRun && message.role === "assistant") runs.set(message, activeRun);
	});
	pi.on("message_start", ({ message }) => {
		// A delivered input, including an image-only steer, ends the previous segment.
		if (activeRun && (message.role === "user" || message.role === "custom")) {
			activeRun.state = "settled";
			activeRun = { state: "working" };
			current?.requestRender();
		}
	});
	pi.on("turn_end", ({ message }) => {
		// Pi passes the canonical assistant object here after message_end replacements.
		if (activeRun && message.role === "assistant") runs.set(message, activeRun);
	});
	pi.on("agent_end", ({ messages }) => {
		// Record finalized messages even if another extension replaced them in message_end.
		if (!activeRun) return;
		for (const message of messages) {
			if (message.role === "assistant" && !runs.has(message)) runs.set(message, activeRun);
		}
	});
	pi.on("agent_settled", ({ aborted }) => {
		if (!activeRun) return;
		activeRun.state = aborted ? "aborted" : "settled";
		activeRun = undefined;
		current?.requestRender();
	});

	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		restore?.();
		// A widget factory is the only place where an extension receives the TUI without user input.
		ctx.ui.setWidget(WIDGET, (tui, theme) => {
			const chat = findChat(tui as unknown as Tui);
			if (chat) {
				current = tui as unknown as Tui;
				const host = current;
				chat.render = (width) => renderChat(host, theme, chat, width, runs);
				const originalInput = host.handleViewportInput;
				const inputDescriptor = Object.getOwnPropertyDescriptor(host, "handleViewportInput");
				// Pi sends no leave event. Clear hover outside the summary, on scroll, and on focus loss.
				function handleViewportInput(this: Tui, data: string): unknown {
					hoverSeen = false;
					try {
						return originalInput!.call(this, data);
					} finally {
						if (!hoverSeen) setHover(host);
					}
				}
				if (typeof originalInput === "function") host.handleViewportInput = handleViewportInput;
				restore = () => {
					setHover(host);
					if (host.handleViewportInput === handleViewportInput) {
						if (inputDescriptor) Object.defineProperty(host, "handleViewportInput", inputDescriptor);
						else delete host.handleViewportInput;
					}
					delete (chat as { render?: unknown }).render;
					plans = new WeakMap();
					foldable = new WeakSet();
					current = undefined;
				};
			}
			return { render: () => [], invalidate() {} };
		});
		ctx.ui.setWidget(WIDGET, undefined);
		if (!restore) ctx.ui.notify("Step folding is not compatible with this Pi version.", "warning");
	});

	pi.on("session_shutdown", () => {
		restore?.();
		restore = undefined;
		activeRun = undefined;
		runs = new WeakMap();
	});

}
