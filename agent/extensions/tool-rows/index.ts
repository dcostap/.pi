import { isAbsolute, relative } from "node:path";
import { AssistantMessageComponent, ToolExecutionComponent, type ExtensionAPI, type Theme } from "@earendil-works/pi-coding-agent";
import { Container, truncateToWidth, type Component, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { createSpinnerTicker, spinnerFrame } from "../_shared/spinner.ts";

// Pi has no transcript grouping API. This extension replaces the render of Pi's chat container. In fullscreen
// mode, each run of consecutive calls to the same tool shows as one summary row. A click on the row shows
// Pi's standard rendering of those calls. Container.handleMouse uses the layout that render records.

type Box = Pick<Container, "children" | "render"> & { childLines?: Layout };
type Layout = { width: number; children: Component[]; parts: string[][]; lines: string[] };
type Call = {
	toolName: string;
	args: unknown;
	cwd: string;
	outputPad: number;
	result?: { isError: boolean };
	isPartial: boolean;
	hideComponent: boolean;
};
type Message = { content: { type: string; thinking?: string }[] };
type Assistant = {
	lastMessage?: Message;
	isStreaming: boolean;
	thinkingVisibilityOverrides: Map<number, boolean>;
	updateContent(message: Message): void;
};
type Tui = {
	children: Component[];
	mode?: string;
	requestRender(): void;
	handleViewportInput?(data: string): unknown;
};

const baseRender = Container.prototype.render;
const WIDGET = "tool-rows";
// The first argument of these names is the best summary. Other tools show their first string argument.
const SUMMARY_KEYS = ["path", "file_path", "command", "url", "query", "pattern", "title", "action"];

/** Rows keyed by their first call, so that open state stays while the group grows. */
let rows = new WeakMap<Component, Row>();
/** Thinking runs that this extension collapsed once. A later click by the user wins. */
let collapsed = new WeakMap<object, Set<number>>();
// Rows are rebuilt on each render. Keep hover on the same row object.
let hovered: Row | undefined;
let hoverSeen = false;
let spinning = false;

const call = (component: Component) => component as unknown as Call;

function setHover(tui: Tui, row?: Row): void {
	if (hovered === row) return;
	hovered = row;
	tui.requestRender();
}

function summary(state: Call): string {
	const args = state.args && typeof state.args === "object" ? state.args as Record<string, unknown> : {};
	const key = SUMMARY_KEYS.find((name) => typeof args[name] === "string")
		?? Object.keys(args).find((name) => typeof args[name] === "string");
	if (!key) return "";
	let text = (args[key] as string).replace(/\s+/g, " ").trim();
	if ((key === "path" || key === "file_path") && isAbsolute(text)) {
		const inside = relative(state.cwd, text);
		if (inside && !inside.startsWith("..") && !isAbsolute(inside)) text = inside.replaceAll("\\", "/");
	}
	return text;
}

class Header implements Component {
	constructor(private tui: Tui, private theme: Theme, private row: Row) {}

	render(width: number): string[] {
		const { theme, row } = this;
		const calls = row.calls.map(call);
		let icon: string;
		if (calls.some((state) => !state.result || state.isPartial)) {
			spinning = true;
			icon = theme.fg("accent", spinnerFrame(Date.now()));
		} else {
			icon = calls.some((state) => state.result!.isError) ? theme.fg("error", "✗") : theme.fg("success", "✓");
		}
		const targets = calls.map(summary).filter(Boolean).join(", ");
		let label = theme.fg("toolTitle", theme.bold(calls[0]!.toolName)) + (targets ? ` ${theme.fg("muted", targets)}` : "");
		if (hovered === row) label = theme.underline(label);
		const line = truncateToWidth(`${" ".repeat(calls[0]!.outputPad ?? 1)}${icon} ${label}`, width);
		return row.blank ? ["", line] : [line];
	}

	handleMouse(event: TuiMouseEvent) {
		const { tui, row } = this;
		const hit = event.y === (row.blank ? 1 : 0);
		if (event.type === "move") {
			hoverSeen = true;
			setHover(tui, hit ? row : undefined);
			return hit ? { handled: true, render: false } : undefined;
		}
		if (hit && event.type !== "wheel") hoverSeen = true;
		if (!hit || event.button !== "left" || (event.type !== "press" && event.type !== "click")) return undefined;
		// Handle the press too, so clicking the row does not start a text selection.
		if (event.type === "press") return { handled: true, render: false };
		row.open = !row.open;
		tui.requestRender();
		return { handled: true };
	}

	invalidate() {}
}

class Row extends Container {
	open = false;
	blank = false;
	calls: Component[] = [];
	private header: Header;

	constructor(tui: Tui, theme: Theme) {
		super();
		this.header = new Header(tui, theme, this);
	}

	render(width: number): string[] {
		this.children = this.open ? [this.header, ...this.calls] : [this.header];
		return super.render(width) as string[];
	}
}

/** Hide each thinking run once later content starts or the message ends. A click shows it again. */
function collapseThinking(component: Assistant): void {
	const message = component.lastMessage;
	if (!message) return;
	let done = collapsed.get(component);
	if (!done) collapsed.set(component, done = new Set());
	const content = message.content;
	let changed = false;
	// Count runs as Pi does: consecutive thinking blocks with text are one run.
	let run = 0;
	for (let index = 0; index < content.length; index++) {
		if (content[index]!.type !== "thinking") continue;
		let end = index;
		let text = false;
		for (; end < content.length && content[end]!.type === "thinking"; end++) {
			if (content[end]!.thinking?.trim()) text = true;
		}
		index = end - 1;
		if (!text) continue;
		const runIndex = run++;
		if (done.has(runIndex) || (end === content.length && component.isStreaming)) continue;
		done.add(runIndex);
		component.thinkingVisibilityOverrides.set(runIndex, true);
		changed = true;
	}
	if (changed) component.updateContent(message);
}

function renderChat(tui: Tui, theme: Theme, chat: Box, width: number): string[] {
	if (tui.mode !== "fullscreen") return baseRender.call(chat, width) as string[];
	const children: Component[] = [];
	const parts = new Map<Component, string[]>();
	let row: Row | undefined;
	for (const child of chat.children) {
		if (child instanceof ToolExecutionComponent && !call(child).hideComponent) {
			if (row && call(row.calls[0]!).toolName === call(child).toolName) {
				row.calls.push(child);
				continue;
			}
			row = rows.get(child);
			if (!row) rows.set(child, row = new Row(tui, theme));
			row.calls = [child];
			children.push(row);
			continue;
		}
		if (child instanceof AssistantMessageComponent) collapseThinking(child as unknown as Assistant);
		const lines = child.render(width) as string[];
		// A component with no lines, such as an assistant message with only tool calls, keeps the group open.
		if (lines.length > 0) row = undefined;
		parts.set(child, lines);
		children.push(child);
	}
	spinning = false;
	let afterRow = false;
	const rendered = children.map((child) => {
		let lines = parts.get(child);
		if (!lines) {
			const current = child as Row;
			// Closed rows stack without blank lines. Other content and open rows get one blank line before a row.
			current.blank = !afterRow;
			lines = current.render(width);
		}
		if (lines.length > 0) afterRow = child instanceof Row && !child.open;
		return lines;
	});
	ticker(tui);
	chat.childLines = { width, children, parts: rendered, lines: rendered.flat() };
	return chat.childLines.lines;
}

let spinner: { dispose(): void } | undefined;
function ticker(tui: Tui): void {
	if (spinning && !spinner) spinner = createSpinnerTicker(() => tui.requestRender());
	if (!spinning && spinner) {
		spinner.dispose();
		spinner = undefined;
	}
}

/** Pi's document holds the header, the loaded resources, and the chat, in that order. */
function findChat(tui: Tui): Box | undefined {
	const document = tui.children[0];
	if (!(document instanceof Container) || document.children.length !== 3) return;
	const chat = document.children[2];
	return chat instanceof Container ? chat as unknown as Box : undefined;
}

export default function toolRows(pi: ExtensionAPI) {
	let restore: (() => void) | undefined;

	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		restore?.();
		// A widget factory is the only place where an extension receives the TUI without user input.
		ctx.ui.setWidget(WIDGET, (tui, theme) => {
			const host = tui as unknown as Tui;
			const chat = findChat(host);
			if (chat) {
				chat.render = (width) => renderChat(host, theme, chat, width);
				const originalInput = host.handleViewportInput;
				const inputDescriptor = Object.getOwnPropertyDescriptor(host, "handleViewportInput");
				// Pi sends no leave event. Clear hover outside the row, on scroll, and on focus loss.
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
					spinning = false;
					ticker(host);
					rows = new WeakMap();
					collapsed = new WeakMap();
				};
			}
			return { render: () => [], invalidate() {} };
		});
		ctx.ui.setWidget(WIDGET, undefined);
		if (!restore) ctx.ui.notify("Tool rows are not compatible with this Pi version.", "warning");
	});

	pi.on("session_shutdown", () => {
		restore?.();
		restore = undefined;
	});
}
