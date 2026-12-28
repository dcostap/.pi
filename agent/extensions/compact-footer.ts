// Footer that matches the built-in footer when it fits.
// When the stats line overflows, that line shows only context usage and the model.

import { isAbsolute, relative, resolve, sep } from "node:path";
import { type ExtensionAPI, type ExtensionContext, SettingsManager } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

type Totals = { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number };
type Usage = Omit<Totals, "cost"> & { cost: { total: number } };

function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
	return `${Math.round(count / 1000000)}M`;
}

function formatCwd(cwd: string): string {
	const home = process.env.HOME || process.env.USERPROFILE;
	if (!home) return cwd;
	const rel = relative(resolve(home), resolve(cwd));
	const inside = rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
	if (!inside) return cwd;
	return rel === "" ? "~" : `~${sep}${rel}`;
}

function sanitize(text: string): string {
	return text.replace(/[\r\n\t]/g, " ").replace(/ +/g, " ").trim();
}

function addUsage(totals: Totals, usage: Usage | undefined): void {
	if (!usage) return;
	totals.input += usage.input;
	totals.output += usage.output;
	totals.cacheRead += usage.cacheRead;
	totals.cacheWrite += usage.cacheWrite;
	totals.cost += usage.cost.total;
}

// Same session scans as the built-in footer, cached because the footer renders on every frame. getContextUsage() is the
// slow one: it rebuilds the session's context on each call.
function createStats(ctx: ExtensionContext) {
	let key: string | undefined;
	let model: ExtensionContext["model"];
	let value: { totals: Totals; cacheHit: number | undefined; usage: ReturnType<ExtensionContext["getContextUsage"]> };
	return () => {
		const entries = ctx.sessionManager.getEntries() as any[];
		const nextKey = `${ctx.sessionManager.getLeafId()}:${entries.length}`;
		if (nextKey === key && ctx.model === model) return value;
		const totals: Totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
		let cacheHit: number | undefined;
		for (const entry of entries) {
			if (entry.type === "usage") addUsage(totals, entry.usage);
			else if (entry.type === "message" && entry.message.role === "assistant") {
				const u = entry.message.usage;
				addUsage(totals, u);
				const prompt = u.input + u.cacheRead + u.cacheWrite;
				cacheHit = prompt > 0 ? (u.cacheRead / prompt) * 100 : undefined;
			} else if (entry.type === "message" && entry.message.role === "toolResult") addUsage(totals, entry.message.usage);
			else if (entry.type === "branch_summary" || entry.type === "compaction") addUsage(totals, entry.usage);
		}
		key = nextKey;
		model = ctx.model;
		value = { totals, cacheHit, usage: ctx.getContextUsage() };
		return value;
	};
}

function layout(left: string, right: string, width: number): string {
	const padding = width - visibleWidth(left) - visibleWidth(right);
	if (padding >= 2) return left + " ".repeat(padding) + right;
	const room = width - visibleWidth(left) - 2;
	if (room <= 0) return truncateToWidth(left, width, "...");
	const cut = truncateToWidth(right, room, "");
	return left + " ".repeat(width - visibleWidth(left) - visibleWidth(cut)) + cut;
}

export default function (pi: ExtensionAPI) {
	pi.on("session_start", (_event, ctx) => {
		if (!ctx.hasUI) return;
		const autoCompact = SettingsManager.create(ctx.cwd).getCompactionEnabled();
		const getStats = createStats(ctx);

		ctx.ui.setFooter((tui, theme, footerData) => {
			const unsubscribe = footerData.onBranchChange(() => tui.requestRender());
			return {
				dispose: unsubscribe,
				invalidate() {},
				render(width: number): string[] {
					const model = ctx.model;
					const { totals, cacheHit, usage } = getStats();
					const percent = usage?.percent ?? 0;
					const known = usage?.percent !== null && usage?.percent !== undefined;
					const window = formatTokens(usage?.contextWindow ?? model?.contextWindow ?? 0);
					const contextText = `${known ? `${percent.toFixed(1)}%` : "?"}/${window}`;
					const colorContext = (text: string) =>
						percent > 90 ? theme.fg("error", text) : percent > 70 ? theme.fg("warning", text) : theme.fg("dim", text);

					let modelText = model?.id || "no-model";
					if (model?.reasoning) {
						const level = pi.getThinkingLevel();
						modelText += level === "off" ? " • thinking off" : ` • ${level}`;
					}

					const stats: string[] = [];
					if (totals.input) stats.push(`↑${formatTokens(totals.input)}`);
					if (totals.output) stats.push(`↓${formatTokens(totals.output)}`);
					if (totals.cacheRead) stats.push(`R${formatTokens(totals.cacheRead)}`);
					if (totals.cacheWrite) stats.push(`W${formatTokens(totals.cacheWrite)}`);
					if ((totals.cacheRead || totals.cacheWrite) && cacheHit !== undefined) stats.push(`CH${cacheHit.toFixed(1)}%`);
					const subscription = model ? model.provider === "kimi-coding" || ctx.modelRegistry.isUsingOAuth(model) : false;
					if (totals.cost || subscription) stats.push(`$${totals.cost.toFixed(3)}${subscription ? " (sub)" : ""}`);
					const fullContext = contextText + (autoCompact ? " (auto)" : "");
					const plainLeft = [...stats, fullContext].join(" ");

					let statsLine: string;
					if (visibleWidth(plainLeft) + 2 + visibleWidth(modelText) > width) {
						// Tight: keep only context usage and the model.
						statsLine = layout(colorContext(contextText), theme.fg("dim", modelText), width);
					} else {
						let right = modelText;
						if (footerData.getAvailableProviderCount() > 1 && model) {
							const withProvider = `(${model.provider}) ${modelText}`;
							if (visibleWidth(plainLeft) + 2 + visibleWidth(withProvider) <= width) right = withProvider;
						}
						const left = [...stats.map((s) => theme.fg("dim", s)), colorContext(fullContext)].join(theme.fg("dim", " "));
						statsLine = layout(left, theme.fg("dim", right), width);
					}

					let pwd = formatCwd(ctx.sessionManager.getCwd());
					const branch = footerData.getGitBranch();
					if (branch) pwd += ` (${branch})`;
					const name = ctx.sessionManager.getSessionName();
					if (name) pwd += ` • ${name}`;

					const lines = [
						truncateToWidth(theme.fg("dim", pwd), width, theme.fg("dim", "...")),
						statsLine,
					];
					const statuses = footerData.getExtensionStatuses();
					if (statuses.size > 0) {
						const line = [...statuses.entries()]
							.sort(([a], [b]) => a.localeCompare(b))
							.map(([, text]) => sanitize(text))
							.join(" ");
						lines.push(truncateToWidth(line, width, theme.fg("dim", "...")));
					}
					return lines;
				},
			};
		});
	});
}
