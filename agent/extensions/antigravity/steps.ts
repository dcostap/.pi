import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { TODO_STATUS_EVENT, type TodoStatus } from "../_shared/todo-status.ts";
import { ACTION_TOOL } from "./guide.ts";
import { PROVIDER } from "./history.ts";

// Gemini keeps a checklist with agy's native `update_steps` tool. Each call sends the full
// list again. pi shows the newest list of the branch above the editor until every step is done.

export type Step = { title: string; state: "done" | "current" | "pending" };

const WIDGET = "agy-steps";
const MAX_ROWS = 8;

/** The steps of one `update_steps` input, or undefined when the input is not a step list. */
export function stepsOf(input: unknown): Step[] | undefined {
	const raw = (input as { steps?: unknown } | undefined)?.steps;
	if (!Array.isArray(raw)) return undefined;
	const steps = raw.flatMap((step): Step[] => {
		const title = typeof step?.title === "string" ? step.title.replace(/[\s\x00-\x1f\x7f-\x9f]+/g, " ").trim() : "";
		if (!title) return [];
		const status = String(step.status ?? "").toLowerCase();
		const state = status === "done" || status === "completed" ? "done" : status === "in_progress" ? "current" : "pending";
		return [{ title, state }];
	});
	return steps.length ? steps : undefined;
}

/** One line for a transcript row: the progress and the step that runs now. */
export function stepsSummary(steps: Step[]): string {
	const done = steps.filter((step) => step.state === "done").length;
	const current = steps.find((step) => step.state === "current") ?? steps.find((step) => step.state === "pending");
	return `${done}/${steps.length} ${current?.title ?? "done"}`;
}

/** The newest step list of one message. */
function messageSteps(message: { role?: string; content?: unknown } | undefined): Step[] | undefined {
	if (message?.role !== "assistant" || !Array.isArray(message.content)) return undefined;
	for (const block of [...message.content].reverse()) {
		if (block?.type !== "toolCall" || block.name !== ACTION_TOOL || block.arguments?.tool !== "update_steps") continue;
		const steps = stepsOf(block.arguments.input);
		if (steps) return steps;
	}
	return undefined;
}

/** The newest step list on the branch. */
function newestSteps(ctx: ExtensionContext): Step[] | undefined {
	const branch = ctx.sessionManager.getBranch();
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index] as { type?: string; message?: { role?: string; content?: unknown } };
		const steps = entry.type === "message" ? messageSteps(entry.message) : undefined;
		if (steps) return steps;
	}
	return undefined;
}

function widgetLines(steps: Step[], theme: Theme): string[] {
	const done = steps.filter((step) => step.state === "done").length;
	const lines = [theme.fg("toolTitle", theme.bold("Steps")) + theme.fg("muted", ` ${done}/${steps.length}`)];
	// A long list folds its first done steps into one line.
	let shown = steps;
	const fold = Math.min(steps.length - MAX_ROWS + 1, steps.findIndex((step) => step.state !== "done"));
	if (steps.length > MAX_ROWS && fold > 1) {
		lines.push(`  ${theme.fg("success", "✓")} ${theme.fg("dim", `${fold} done`)}`);
		shown = steps.slice(fold);
	}
	for (const step of shown) {
		if (step.state === "done") lines.push(`  ${theme.fg("success", "✓")} ${theme.fg("dim", step.title)}`);
		else if (step.state === "current") lines.push(`  ${theme.fg("accent", "▶")} ${theme.fg("text", step.title)}`);
		else lines.push(`  ${theme.fg("dim", "○")} ${theme.fg("muted", step.title)}`);
	}
	return lines;
}

export function registerSteps(pi: ExtensionAPI): void {
	let shown = "";
	let published = false;

	const refresh = (ctx: ExtensionContext, incoming?: Step[]) => {
		const steps = ctx.model?.provider === PROVIDER ? incoming ?? newestSteps(ctx) : undefined;
		const open = steps?.some((step) => step.state !== "done") ? steps : undefined;
		const key = JSON.stringify(open ?? null);
		if (key === shown) return;
		shown = key;
		if (ctx.hasUI) {
			ctx.ui.setWidget(WIDGET, open ? (_tui, theme) => ({
				render: (width: number) => widgetLines(open, theme).map((line) => truncateToWidth(` ${line}`, width, "…")),
				invalidate() {},
			}) : undefined);
		}
		// A Gemini subagent reports its step to its parent, as the todo extension does.
		if (!open && !published) return;
		published = !!open;
		const index = open?.findIndex((step) => step.state === "current") ?? -1;
		const status: TodoStatus | undefined = open && {
			completed: open.filter((step) => step.state === "done").length,
			total: open.length,
			...(index >= 0 ? { current: { id: String(index + 1), text: open[index]!.title } } : {}),
		};
		pi.events.emit(TODO_STATUS_EVENT, { status });
	};

	pi.on("session_start", (_event, ctx) => {
		shown = "";
		refresh(ctx);
	});
	pi.on("session_tree", (_event, ctx) => refresh(ctx));
	pi.on("model_select", (_event, ctx) => refresh(ctx));
	// pi may save the message on the branch only after this event, so read the steps from it.
	pi.on("message_end", (event, ctx) => {
		const steps = messageSteps(event.message as { role?: string; content?: unknown });
		if (steps) refresh(ctx, steps);
	});
}
