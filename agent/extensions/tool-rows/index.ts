import { isAbsolute, relative } from "node:path";
import { AssistantMessageComponent, ToolExecutionComponent, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { Container, truncateToWidth, visibleWidth, type Component, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { createSpinnerTicker, spinnerFrame } from "../_shared/spinner.ts";
import { stepsOf, stepsSummary } from "../antigravity/steps.ts";
import { formatDuration, type ProcessView } from "../background-processes/formatting.ts";
import { asBashTransfer } from "../background-processes/ui/tool-call.ts";
import { agentName } from "../subagents/agent-name.ts";
import { commandLines, programSpans } from "./shell.ts";

// Pi has no transcript grouping API. This extension replaces the render of Pi's chat container. In fullscreen
// mode, each run of consecutive calls to the same tool with the same outcome shows as one summary row. A failed call
// does not join a row of calls that did not fail, so the row's icon is true for each call. A click on the row shows
// Pi's standard rendering of those calls. Container.handleMouse uses the layout that render records.

type Box = Pick<Container, "children" | "render" | "handleMouse" | "invalidate"> & { childLines?: Layout };
type Layout = { width: number; children: readonly Component[]; entries: readonly { lines?: string[] }[]; joinLines(): string[] };
type LayoutClass = new (width: number, children: Component[], entries: { kind: "lines"; lines: string[] }[]) => Layout;
type Call = {
	toolName: string;
	args: unknown;
	cwd: string;
	outputPad: number;
	result?: { isError: boolean; details?: unknown; content?: { type: string; text?: string }[] };
	isPartial: boolean;
	// False for calls that wait for arguments, and for calls from a saved session that never got a result.
	executionStarted: boolean;
	hideComponent: boolean;
	// Pi builds these only when the terminal can show images.
	imageComponents?: Component[];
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
// Pi does not export the class of a container's layout. Take it from a rendered container.
const sample = new Container();
sample.render(1);
const ChildLines = (sample as unknown as { childLines: Layout }).childLines.constructor as LayoutClass;
// SGR and X10 mouse reports, and focus loss.
const MOUSE_INPUT = /^\x1b\[(?:<|M|O$)/;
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
/** Counts theme changes. Lines that a row keeps have the theme's colors in them. */
let themeVersion = 0;

/** How each call shows in its row. Antigravity's own actions show as the pi tool that does the same job. */
const views = new WeakMap<Component, { args: unknown; view: Call | undefined }>();
const call = (component: Component): Call => {
	const state = component as unknown as Call;
	if (state.toolName !== "agy_action") return state;
	let cached = views.get(component);
	if (cached?.args !== state.args) {
		const shown = agyView(state.args);
		// The view reads everything else, such as the result, from the call itself.
		const view = shown && Object.create(state, { toolName: { value: shown.name }, args: { value: shown.args }, agy: { value: true }, hidden: { value: shown.hidden === true } });
		views.set(component, cached = { args: state.args, view });
	}
	return cached.view ?? state;
};

// Antigravity (agy) runs its commands in PowerShell on Windows.
const AGY_SHELL = process.platform === "win32" ? "powershell" : "bash";
const SHELLS = new Set(["bash", "powershell"]);

/**
 * The pi tool that matches an Antigravity action, from the action's kind and input.
 * `hidden` marks agy's own bookkeeping, such as a status check of its background task.
 */
function agyView(raw: unknown): { name: string; args: Record<string, unknown>; hidden?: boolean } | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const args = raw as { tool?: unknown; title?: unknown; kind?: unknown; paths?: unknown; input?: unknown };
	const input = args.input && typeof args.input === "object" ? args.input as Record<string, unknown> : {};
	const text = (...keys: string[]) => {
		for (const key of keys) if (typeof input[key] === "string" && input[key]) return input[key] as string;
		return undefined;
	};
	const tool = typeof args.tool === "string" ? args.tool : "agy";
	const title = typeof args.title === "string" ? args.title : "";
	const path = (Array.isArray(args.paths) && typeof args.paths[0] === "string" ? args.paths[0] : undefined)
		?? text("Path", "AbsolutePath", "TargetFile", "FilePath", "DirectoryPath", "path", "file_path");
	if (tool === "manage_task" && /^status$/i.test(text("Action") ?? "")) return { name: tool, args: { title: "status" }, hidden: true };
	const steps = tool === "update_steps" ? stepsOf(input) : undefined;
	if (steps) return { name: "steps", args: { title: stepsSummary(steps) } };
	switch (args.kind) {
		case "execute":
			return { name: AGY_SHELL, args: { command: text("CommandLine", "Command", "command") ?? title, summary: text("toolSummary") } };
		case "read":
			if (path) return { name: "read", args: { path } };
			break;
		case "edit": {
			if (!path) break;
			const content = [input.CodeContent, input.Content, input.content].find((value) => typeof value === "string");
			if (content !== undefined) return { name: "write", args: { path, content } };
			const chunks = Array.isArray(input.Edits) ? input.Edits : Array.isArray(input.ReplacementChunks) ? input.ReplacementChunks : typeof input.Target === "string" ? [input] : [];
			const edits = chunks.map((chunk) => ({ oldText: chunk?.Target ?? chunk?.TargetContent, newText: chunk?.Replacement ?? chunk?.ReplacementContent }));
			return { name: "edit", args: edits.length ? { path, edits } : { path } };
		}
		case "search": {
			const pattern = text("Query", "Pattern", "query", "pattern");
			if (tool === "search_web") return { name: tool, args: { query: pattern ?? title } };
			if (pattern) return { name: "grep", args: { pattern } };
			break;
		}
		case "fetch": {
			const url = text("Url", "url");
			if (url) return { name: "fetch", args: { url } };
			break;
		}
	}
	// Other actions keep agy's tool name. A title like "Run manage_task" says nothing more.
	const first = Object.values(input).find((value) => typeof value === "string") as string | undefined;
	return { name: tool, args: { title: title && title !== `Run ${tool}` ? title : first ?? "" } };
}

function setHover(tui: Tui, row?: Row): void {
	if (hovered === row) return;
	hovered = row;
	tui.requestRender();
}

/** Arguments come from the model. Keep their control characters, such as escape sequences, out of the terminal. */
const oneLine = (text: string) => text.replace(/[\s\x00-\x1f\x7f-\x9f]+/g, " ").trim();

function shortPath(state: Call, path: string): string {
	if (!isAbsolute(path)) return path;
	const inside = relative(state.cwd, path);
	return inside && !inside.startsWith("..") && !isAbsolute(inside) ? inside.replaceAll("\\", "/") : path;
}

function summary(state: Call): string {
	const args = state.args && typeof state.args === "object" ? state.args as Record<string, unknown> : {};
	const key = SUMMARY_KEYS.find((name) => typeof args[name] === "string")
		?? Object.keys(args).find((name) => typeof args[name] === "string");
	if (!key) return "";
	const text = oneLine(args[key] as string);
	return key === "path" || key === "file_path" ? shortPath(state, text) : text;
}

const agentTools = new Map([
	["mcp__anvil__agent_send", "send"],
	["anvil_reply", "reply"],
	["mcp__anvil__agent_read", "status"],
	["mcp__anvil__agent_wait", "wait"],
	["mcp__anvil__agent_transcript", "transcript"],
	["mcp__anvil__agent_interrupt", "interrupt"],
	["subagent_send", "subagent_send"],
]);

const field = (value: unknown) => typeof value === "string" ? oneLine(value) : "";
function terminalName(value: unknown): string {
	const id = field(value);
	return /^[a-f0-9]{32}$/i.test(id) ? agentName(id) : id.slice(0, 8);
}

// anvil_reply addresses a request, not a terminal. Match it to the incoming message, even after /resume.
const senders = new Map<string, string>();
function replyTarget(args: unknown): string {
	const request = (args as { request?: unknown } | undefined)?.request;
	return typeof request === "string" ? senders.get(request) ?? "" : "";
}

function rememberSender(message: { customType: string; details?: unknown }) {
	if (message.customType !== "anvil-task" && message.customType !== "anvil-steering") return;
	const details = message.details as { requestId?: unknown; sender?: { name?: unknown; terminal?: unknown } } | undefined;
	if (typeof details?.requestId !== "string") return;
	const name = field(details.sender?.name) || terminalName(details.sender?.terminal);
	if (name) senders.set(details.requestId, name);
}

function restoreSenders(ctx: ExtensionContext) {
	senders.clear();
	for (const entry of ctx.sessionManager.getBranch()) if (entry.type === "custom_message") rememberSender(entry);
}

function agentSummary(state: Call, label: string, theme: Theme) {
	const args = (state.args ?? {}) as Record<string, unknown>;
	let target = field(args.agent) || terminalName(args.terminal);
	let preview = "";
	let icon: string | undefined;
	switch (label) {
		case "reply":
			target = replyTarget(args);
			preview = field(args.text);
			break;
		case "send": preview = field(args.text); break;
		case "subagent_send": {
			target = field(args.id) || field(args.batch_id);
			if (args.all_active_and_parked === true) target = "all active and parked";
			if (Array.isArray(args.ids)) target = args.ids.length === 1 ? field(args.ids[0]) : `${args.ids.length} agents`;
			preview = field(args.message);
			// A multi-send can succeed as a tool call even when some deliveries failed.
			const deliveries = (state.result?.details as { deliveries?: { ok: boolean }[] } | undefined)?.deliveries;
			if (!state.isPartial && !state.result?.isError && Array.isArray(deliveries) && deliveries.some((item) => item?.ok === false)) {
				const sent = deliveries.filter((item) => item?.ok).length;
				icon = sent ? theme.fg("warning", "!") : theme.fg("error", "✗");
				preview = `${sent}/${deliveries.length} delivered · ${preview}`;
			}
			break;
		}
		case "transcript": preview = field(args.query) || (args.overview ? "overview" : ""); break;
		case "status":
		case "wait": {
			if (!state.result || state.result.isError || state.isPartial) break;
			const text = state.result.content?.find((part) => part.type === "text")?.text;
			if (!text) break;
			// Anvil returns JSON as MCP text. A truncated or older response still has a useful target.
			let data;
			try { data = JSON.parse(text); } catch { break; }
			target = field(data?.name) || target;
			const status = field(data?.status);
			preview = [status, data?.waiting_for_user && "waiting for user", data?.wait_timed_out && "wait timed out",
				field(data?.error) || field(data?.result)].filter(Boolean).join(" · ");
			if (status === "failed") icon = theme.fg("error", "✗");
			else if (data?.wait_timed_out || data?.waiting_for_user || ["interrupted", "disconnected", "stale"].includes(status)) icon = theme.fg("warning", "!");
			break;
		}
	}
	const recipient = target && theme.fg("accent", target);
	return { icon, text: recipient + (preview ? theme.fg("muted", (target ? ": " : "") + preview) : "") };
}

/** One line for each part of a shell command, with its program names. The cache holds one result per call, because spinner frames redraw rows. */
type CommandLine = { text: string; programs: [number, number][] };
const commands = new WeakMap<Component, { command: string; lines: CommandLine[] }>();
function bashLines(component: Component): CommandLine[] {
	const state = call(component);
	const args = state.args as { command?: unknown } | undefined;
	const command = typeof args?.command === "string" ? args.command : "";
	let cached = commands.get(component);
	if (cached?.command !== command) {
		// Keep tabs and new lines: the splitter needs them.
		const texts = commandLines(command.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ""), state.cwd);
		const lines = texts.map((text) => ({ text, programs: programSpans(text) }));
		commands.set(component, cached = { command, lines });
	}
	return cached.lines;
}

/** Lines that a unified patch adds and removes, cached per edit result. */
const patchCounts = new WeakMap<object, { added: number; removed: number }>();
function countPatch(details: object, patch: string): { added: number; removed: number } {
	let counts = patchCounts.get(details);
	if (counts) return counts;
	counts = { added: 0, removed: 0 };
	let hunk = false;
	for (const line of patch.split("\n")) {
		if (line.startsWith("@@")) hunk = true;
		else if (hunk && line[0] === "+") counts.added++;
		else if (hunk && line[0] === "-") counts.removed++;
	}
	patchCounts.set(details, counts);
	return counts;
}

type FileChange = { path: string; added: number; removed: number };

function lineCount(text: unknown): number {
	if (typeof text !== "string" || !text.length) return 0;
	let lines = text.endsWith("\n") ? 0 : 1;
	for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) lines++;
	return lines;
}

type EditBlock = { oldText?: unknown; newText?: unknown };
function editCounts(state: Call) {
	const details = state.result?.details as { patch?: unknown } | undefined;
	if (details && typeof details.patch === "string") return countPatch(details, details.patch);
	// pi's edit reports its patch. An Antigravity edit has only its arguments.
	if (state.result && !state.isPartial && !(state as { agy?: boolean }).agy) return { added: 0, removed: 0 };
	const args = state.args as (EditBlock & { edits?: EditBlock[] }) | undefined;
	let added = 0, removed = 0;
	for (const edit of Array.isArray(args?.edits) ? args.edits : [args]) {
		added += lineCount(edit?.newText);
		removed += lineCount(edit?.oldText);
	}
	return { added, removed };
}

// Completed write rows can redraw many times. Count the same content only once per call.
const writes = new WeakMap<Component, { content: string; lines: number }>();
function writeSummary(component: Component): string {
	const state = call(component);
	const args = state.args as { path?: unknown; content?: unknown } | undefined;
	const path = typeof args?.path === "string" ? shortPath(state, oneLine(args.path)) : "";
	if (state.result?.isError || typeof args?.content !== "string") return path;
	let cached = writes.get(component);
	if (cached?.content !== args.content) writes.set(component, cached = { content: args.content, lines: lineCount(args.content) });
	return `${path} (${cached.lines} ${cached.lines === 1 ? "line" : "lines"})`.trimStart();
}

/** The files of an apply_patch input, with the lines that it adds and removes. The cache holds one result per call. */
const patches = new WeakMap<Component, { input: string; files: FileChange[] }>();
function patchFiles(component: Component): FileChange[] {
	const state = call(component);
	const args = state.args as { input?: unknown } | undefined;
	const input = typeof args?.input === "string" ? args.input : "";
	let cached = patches.get(component);
	if (cached?.input !== input) {
		const files: FileChange[] = [];
		let file: FileChange | undefined;
		for (const line of input.split(/\r?\n/)) {
			const header = /^\*\*\* (Add File|Update File|Delete File|Move to): (.+)$/.exec(line);
			if (header) {
				const name = shortPath(state, oneLine(header[2]!));
				if (header[1] !== "Move to") files.push(file = { path: name, added: 0, removed: 0 });
				else if (file) file.path += ` → ${name}`;
			} else if (file && line[0] === "+") file.added++;
			else if (file && line[0] === "-") file.removed++;
		}
		patches.set(component, cached = { input, files });
	}
	return cached.files;
}

/** Count patch input as it streams. A failed call contributes no lines. */
function changedFiles(components: Component[]): FileChange[] {
	const files = new Map<string, FileChange>();
	for (const component of components) {
		const state = call(component);
		let changes: FileChange[];
		if (state.toolName === "apply_patch") {
			changes = patchFiles(component);
		} else {
			changes = [{ path: summary(state), ...editCounts(state) }];
		}
		for (const change of changes) {
			if (!change.path) continue;
			let file = files.get(change.path);
			if (!file) files.set(change.path, file = { path: change.path, added: 0, removed: 0 });
			if (state.result?.isError) continue;
			file.added += change.added;
			file.removed += change.removed;
		}
	}
	return [...files.values()];
}

type WaitProcess = Pick<ProcessView, "id" | "title" | "status" | "exitCode" | "elapsedMs">;
type WaitDetails = { processes?: WaitProcess[]; timedOut?: boolean; timeoutSeconds?: number; interruptedBySteer?: boolean };

const duration = (ms: number) => formatDuration(ms).replace(/ 0s$/, "");

function stillRunning(interrupted: boolean, timeoutSeconds?: number) {
	if (interrupted) return "still running (wait interrupted)";
	return `still running${typeof timeoutSeconds === "number" ? ` after ${duration(timeoutSeconds * 1000)}` : ""}`;
}

function withOutcome(title: string, outcome: string, theme: Theme, width: number) {
	const suffix = theme.fg("muted", " — ") + outcome;
	const titleWidth = width - visibleWidth(suffix);
	return title && titleWidth > 1 ? truncateToWidth(title, titleWidth) + suffix : outcome;
}

function waitSummary(state: Call, theme: Theme, width: number) {
	const details = state.result?.details as WaitDetails | undefined;
	const processes = Array.isArray(details?.processes) && !state.result?.isError
		? details.processes.filter((process) => typeof process?.id === "string") : [];
	const failed = processes.some((process) => process.status === "failed");
	const unfinished = processes.some((process) => process.status === "running" || process.status === "killed");
	const icon = failed ? theme.fg("error", "✗") : unfinished ? theme.fg("warning", "!")
		: processes.length && processes.every((process) => process.status === "done") ? theme.fg("success", "✓") : theme.fg("muted", "·");
	if (!processes.length) {
		const ids = (state.args as { ids?: unknown } | undefined)?.ids;
		const target = Array.isArray(ids) ? ids.filter((id) => typeof id === "string").map(oneLine).join(", ") : "";
		return { icon, texts: [theme.fg("muted", target)] };
	}
	const texts = processes.map((process) => {
		const elapsed = Number.isFinite(process.elapsedMs) ? duration(process.elapsedMs) : "";
		const color = process.status === "done" ? "success" : process.status === "failed" ? "error" : "warning";
		let outcome: string;
		switch (process.status) {
			case "done": outcome = `passed${elapsed ? ` in ${elapsed}` : ""}`; break;
			case "failed": outcome = `failed${typeof process.exitCode === "number" ? ` (exit ${process.exitCode})` : ""}${elapsed ? ` in ${elapsed}` : ""}`; break;
			case "killed": outcome = `stopped${elapsed ? ` after ${elapsed}` : ""}`; break;
			case "running":
				if (details?.interruptedBySteer || details?.timedOut) outcome = stillRunning(!!details.interruptedBySteer, details.timeoutSeconds);
				else outcome = `running${elapsed ? ` · ${elapsed}` : ""}`;
				break;
			default: outcome = "outcome unavailable";
		}
		const title = oneLine(typeof process.title === "string" ? process.title : "") || oneLine(process.id);
		return withOutcome(theme.fg("toolOutput", title), theme.fg(color, outcome), theme, width);
	});
	return { icon, texts };
}

class Header implements Component {
	/** The visible width of each line. The row takes the mouse only over its text. */
	private widths: number[] = [];

	constructor(private tui: Tui, private theme: Theme, private row: Row) {}

	render(width: number): string[] {
		const { theme, row } = this;
		const calls = row.calls.map(call);
		const name = calls[0]!.toolName;
		const agentLabel = agentTools.get(name);
		const title = agentLabel ?? name;
		const pad = " ".repeat(calls[0]!.outputPad ?? 1);
		// Later lines start under the first line's summary.
		const indent = " ".repeat(pad.length + title.length + 3);
		const wait = name === "bash_bg_wait" ? waitSummary(calls[0]!, theme, width - indent.length) : undefined;
		let icon: string;
		if (calls.some((state) => state.executionStarted && (!state.result || state.isPartial))) {
			spinning = true;
			icon = theme.fg("accent", spinnerFrame(Date.now()));
		} else if (calls.some((state) => !state.result)) {
			icon = theme.fg("muted", "·");
		} else {
			icon = calls.some((state) => state.result!.isError) ? theme.fg("error", "✗") : wait?.icon ?? theme.fg("success", "✓");
		}
		const muted = (text: string) => text && theme.fg("muted", text);
		let texts: string[];
		if (agentLabel) {
			const agent = agentSummary(calls[0]!, agentLabel, theme);
			texts = [agent.text];
			icon = agent.icon ?? icon;
		} else if (SHELLS.has(name)) {
			// Antigravity says what each command is for. That line comes first, over the command.
			const purpose = (calls[0]!.args as { summary?: unknown } | undefined)?.summary;
			texts = typeof purpose === "string" && oneLine(purpose) ? [theme.fg("toolOutput", oneLine(purpose))] : [];
			texts.push(...bashLines(row.calls[0]!).map(({ text, programs }) => {
				let styled = "";
				let from = 0;
				for (const [start, end] of programs) {
					styled += muted(text.slice(from, start)) + theme.fg("accent", text.slice(start, end));
					from = end;
				}
				return styled + muted(text.slice(from));
			}));
			// A successful handoff means the foreground wait ended, not the command.
			const state = calls[0]!;
			if (name === "bash" && state.result && !state.isPartial && !state.result.isError) {
				const transfer = asBashTransfer((state.result.details as { background?: unknown } | undefined)?.background);
				if (transfer) {
					icon = theme.fg("warning", "!");
					const outcome = stillRunning(transfer.reason === "steer", transfer.timeoutSeconds);
					texts[0] = withOutcome(texts[0] ?? "", theme.fg("warning", outcome), theme, width - indent.length);
				}
			}
		} else if (wait) {
			texts = wait.texts;
		} else if (name === "write") {
			texts = [muted(row.calls.map(writeSummary).filter(Boolean).join(", "))];
		} else if (name === "edit" || name === "apply_patch") {
			texts = [changedFiles(row.calls).map(({ path, added, removed }) => muted(path)
				+ (added ? ` ${theme.fg("toolDiffAdded", `+${added}`)}` : "")
				+ (removed ? ` ${theme.fg("toolDiffRemoved", `-${removed}`)}` : "")).join(muted(", "))];
		} else {
			texts = [muted(calls.map(summary).filter(Boolean).join(", "))];
		}
		const lines = (texts.length ? texts : [""]).map((text, index) => {
			let label = text;
			if (index === 0) label = theme.fg("toolTitle", theme.bold(title)) + (text ? ` ${label}` : "");
			if (hovered === row) label = theme.underline(label);
			return truncateToWidth(index === 0 ? `${pad}${icon} ${label}` : indent + label, width);
		});
		this.widths = lines.map((line) => visibleWidth(line));
		return row.blank ? ["", ...lines] : lines;
	}

	handleMouse(event: TuiMouseEvent) {
		const { tui, row } = this;
		// After a press, Pi sends later events to the header until the release, also from outside its lines.
		// The terminal sends no event when the mouse leaves it. A row as wide as the terminal keeps its hover then.
		const line = event.y - (row.blank ? 1 : 0);
		const hit = line >= 0 && event.y < event.height && event.x < (this.widths[line] ?? 0);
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

// The tool name starts after outputPad and the icon. Pi's box adds outputPad on its left side, so its text lines up.
const BODY_INDENT = 2;

/**
 * Indents lines, and gives the same array again for the same source array. An image has its data in one of its lines:
 * new strings on each frame make Pi compare megabytes to find that nothing changed.
 */
class Indented {
	private source?: readonly string[];
	private indent = 0;
	private lines: string[] = [];

	of(source: readonly string[], indent: number, skip = 0): string[] {
		if (source !== this.source || indent !== this.indent) {
			this.source = source;
			this.indent = indent;
			this.lines = source.slice(skip).map((line) => " ".repeat(indent) + line);
		}
		return this.lines;
	}
}

/** Pi's standard rendering of the calls, under the row: no blank line first, its text lined up with the tool name. */
class Body implements Component {
	private box = new Container();
	private skipped = 0;
	private indented = new Indented();

	constructor(private row: Row) {}

	render(width: number): string[] {
		const indent = BODY_INDENT;
		this.box.children = this.row.calls;
		const lines = this.box.render(Math.max(1, width - indent)) as string[];
		this.skipped = lines[0]?.trim() === "" ? 1 : 0;
		return this.indented.of(lines, indent, this.skipped);
	}

	handleMouse(event: TuiMouseEvent) {
		const indent = BODY_INDENT;
		if (event.x < indent) return undefined;
		return this.box.handleMouse({
			...event, x: event.x - indent, width: Math.max(1, event.width - indent),
			y: event.y + this.skipped, height: event.height + this.skipped,
		});
	}

	invalidate() {}
}

/** The images of a closed row's results, where the open body would show them. */
class Images implements Component {
	private box = new Container();
	private indented = new Indented();

	constructor(private row: Row) {}

	get components(): Component[] {
		return this.row.calls.flatMap((component) => call(component).imageComponents ?? []);
	}

	render(width: number): string[] {
		const indent = (call(this.row.calls[0]!).outputPad ?? 1) + 2;
		this.box.children = this.components;
		return this.indented.of(this.box.render(Math.max(1, width - indent)), indent);
	}

	invalidate() {}
}

class Row extends Container {
	open = false;
	blank = false;
	calls: Component[] = [];
	private header: Header;
	private body: Body;
	readonly images = new Images(this);
	private keptFor: unknown[] = [];
	private keptLines: string[] = [];

	constructor(tui: Tui, theme: Theme) {
		super();
		this.header = new Header(tui, theme, this);
		this.body = new Body(this);
	}

	/** One line that the next row can stack under. */
	get compact(): boolean {
		return !this.open && this.images.components.length === 0;
	}

	/** Everything that the lines of a closed row with only finished calls depend on. Other rows give undefined. */
	private finishedKey(width: number): unknown[] | undefined {
		if (!this.compact) return undefined;
		const key: unknown[] = [width, this.blank, hovered === this, themeVersion, call(this.calls[0]!).outputPad];
		for (const component of this.calls) {
			const { toolName, args, result, isPartial } = component as unknown as Call;
			if (!result || isPartial) return undefined;
			if (toolName === "anvil_reply") key.push(replyTarget(args));
			key.push(component, args, result);
		}
		return key;
	}

	// A long session has thousands of finished rows, and each key press draws a frame. Pi replaces the arguments and the
	// result of a call when they change, so comparing them by identity is enough.
	render(width: number): string[] {
		const key = this.finishedKey(width);
		if (key && key.length === this.keptFor.length && key.every((value, index) => value === this.keptFor[index])) return this.keptLines;
		this.children = this.open ? [this.header, this.body] : [this.header, this.images];
		const lines = super.render(width) as string[];
		this.keptFor = key ?? [];
		this.keptLines = lines;
		return lines;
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
		// A run that the user opened or closed already has an override. Leave it.
		if (component.thinkingVisibilityOverrides.has(runIndex)) continue;
		component.thinkingVisibilityOverrides.set(runIndex, true);
		changed = true;
	}
	if (changed) component.updateContent(message);
}

function renderChat(tui: Tui, theme: Theme, chat: Box, width: number): string[] {
	if (tui.mode !== "fullscreen") {
		spinning = false;
		ticker(tui);
		return baseRender.call(chat, width) as string[];
	}
	const children: Component[] = [];
	const parts = new Map<Component, string[]>();
	let row: Row | undefined;
	for (const child of chat.children) {
		if (child instanceof ToolExecutionComponent && !call(child).hideComponent) {
			// Keep each shell command, wait result and agent interaction separate.
			const name = call(child).toolName;
			// Antigravity's bookkeeping shows no row, and does not split a group. A failed one shows.
			if ((call(child) as { hidden?: boolean }).hidden && !call(child).result?.isError) continue;
			const first = row && call(row.calls[0]!);
			if (first && first.toolName === name && !SHELLS.has(name) && name !== "bash_bg_wait" && !agentTools.has(name)
				&& !first.result?.isError === !call(child).result?.isError) {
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
			// One-line rows stack without blank lines. After other content, open rows and images, a row gets one blank line.
			current.blank = !afterRow;
			lines = current.render(width);
		}
		if (lines.length > 0) afterRow = child instanceof Row && child.compact;
		return lines;
	});
	ticker(tui);
	// Keep the layout of an unchanged transcript, as Pi's containers do. A new array makes Pi compare every line again.
	const previous = chat.childLines;
	if (previous?.width !== width || previous.children.length !== children.length
		|| children.some((child, index) => child !== previous.children[index] || rendered[index] !== previous.entries[index]!.lines)) {
		chat.childLines = new ChildLines(width, children, rendered.map((lines) => ({ kind: "lines", lines })));
	}
	return chat.childLines!.joinLines();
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

	pi.on("message_start", ({ message }, ctx) => {
		if (ctx.mode === "tui" && message.role === "custom") rememberSender(message);
	});
	pi.on("session_tree", (_event, ctx) => {
		if (ctx.mode === "tui") restoreSenders(ctx);
	});
	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		restore?.();
		restoreSenders(ctx);
		// A widget factory is the only place where an extension receives the TUI without user input.
		ctx.ui.setWidget(WIDGET, (tui, theme) => {
			const host = tui as unknown as Tui;
			const chat = findChat(host);
			const baseInput = host.handleViewportInput;
			if (chat && typeof baseInput === "function") {
				chat.render = (width) => renderChat(host, theme, chat, width);
				chat.invalidate = function () {
					themeVersion++;
					Container.prototype.invalidate.call(this);
				};
				// Pi sends no leave event, and the chat gets no events outside its lines. The viewport gets every mouse
				// event, also over the editor, the scrollbar and overlays. Clear hover when no row takes the event.
				host.handleViewportInput = function (data) {
					if (!MOUSE_INPUT.test(data)) return baseInput.call(this, data);
					hoverSeen = false;
					try {
						return baseInput.call(this, data);
					} finally {
						if (!hoverSeen) setHover(host);
					}
				};
				restore = () => {
					setHover(host);
					delete (chat as { render?: unknown }).render;
					delete (chat as { invalidate?: unknown }).invalidate;
					delete host.handleViewportInput;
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
		senders.clear();
		restore = undefined;
	});
}
