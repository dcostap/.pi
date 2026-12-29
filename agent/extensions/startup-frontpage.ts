/**
 * Startup Frontpage Extension
 *
 * Owns the visual startup header: branded Pi art beside the work that is not in
 * the main branch yet. A branch is listed if it has commits that main does not
 * have, or if its worktree has uncommitted changes. Merged branches are not shown.
 */

import { VERSION, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { basename } from "node:path";

import { MAIN_BRANCH_REFS } from "./_shared/git-worktree.ts";
import { parseNumstat, parseStatusPorcelainV2, runGit } from "./git-status-widget/git.ts";

/** Unmerged branches without a worktree are only counted when their last commit is older than this. */
const RECENT_BRANCH_MS = 30 * 86_400_000;
const TRAILING_LABEL_GAP = 4;

interface Changes {
	/** Changed files in this checkout. Undefined when Git could not read them. */
	uncommitted: number | undefined;
	untracked?: number;
	added?: number;
	removed?: number;
}

interface PendingWork extends Changes {
	name: string;
	/** Commits that the main branch does not have. */
	ahead: number;
}

export interface PendingBranch extends PendingWork {
	/** Last commit. */
	subject: string;
	time: number;
}

export interface GitOverview {
	main: string;
	/** Main's upstream state such as "↑2 ↓1"; empty when in sync or untracked. */
	track: string;
	mainChanges?: Changes;
	/** Most recently committed first. */
	pending: PendingBranch[];
	detached: PendingWork[];
	/** Clean detached worktrees with commits missing from main. */
	detachedCount: number;
	/** Unmerged branches that are too old to list. */
	olderCount: number;
}

interface Row {
	content: string;
	age?: string;
}

interface Worktree {
	path: string;
	head: string;
	/** Undefined for a detached HEAD. */
	branch?: string;
}

const SEP = "\x1f";

/** "[ahead 2, behind 1]" -> "↑2 ↓1"; "[gone]" -> "gone". */
export function formatTrack(track: string): string {
	if (track.includes("gone")) return "gone";
	const ahead = /ahead (\d+)/.exec(track)?.[1];
	const behind = /behind (\d+)/.exec(track)?.[1];
	return [ahead && `↑${ahead}`, behind && `↓${behind}`].filter(Boolean).join(" ");
}

/** Parses `git worktree list --porcelain`, without bare repositories and deleted folders. */
export function parseWorktrees(output: string): Worktree[] {
	return output.split(/\n\n/).flatMap((block) => {
		const path = /^worktree (.+)$/m.exec(block)?.[1];
		const head = /^HEAD (.+)$/m.exec(block)?.[1];
		if (!path || !head || /^prunable/m.test(block)) return [];
		return [{ path, head, branch: /^branch refs\/heads\/(.+)$/m.exec(block)?.[1] }];
	});
}

async function changes(worktree: string): Promise<Changes> {
	let status;
	try {
		status = parseStatusPorcelainV2(await runGit(["status", "--porcelain=v2", "-z", "--untracked-files=all"], worktree));
	} catch {
		return { uncommitted: undefined };
	}
	const result = { uncommitted: status.changeCount, untracked: status.untrackedCount };
	if (!status.hasTrackedChanges) return result;
	// Compare once to HEAD. Adding two diffs would count a staged line edited again before commit twice.
	try {
		const diff = await runGit(["diff", "--no-ext-diff", "--no-textconv", "--numstat", "HEAD", "--"], worktree);
		return { ...result, ...parseNumstat(diff) };
	} catch {
		return result;
	}
}

/** Returns undefined outside Git, and when there is no main branch to compare with. */
export async function loadGitOverview(cwd: string, nowMs: number): Promise<GitOverview | undefined> {
	const mainBranches = await runGit(["for-each-ref", "--format=%(refname:lstrip=2)", ...MAIN_BRANCH_REFS], cwd);
	const main = mainBranches.split("\n")[0];
	if (!main) return undefined;

	const [refs, worktreeList] = await Promise.all([
		runGit([
			"for-each-ref",
			"--sort=-committerdate",
			`--format=${[
				"%(refname:lstrip=2)",
				"%(committerdate:unix)",
				"%(upstream:track)",
				`%(ahead-behind:refs/heads/${main})`,
				"%(subject)",
			].join(SEP)}`,
			"refs/heads",
		], cwd),
		runGit(["-c", "core.quotepath=false", "worktree", "list", "--porcelain"], cwd),
	]);

	const byBranch = new Map<string, Changes>();
	const detached: PendingWork[] = [];
	let detachedCount = 0;
	await Promise.all(parseWorktrees(worktreeList).map(async ({ path, head, branch }) => {
		const state = await changes(path);
		if (branch) {
			byBranch.set(branch, state);
			return;
		}
		const ahead = Number(await runGit(["rev-list", "--count", `refs/heads/${main}..${head}`], cwd));
		if (state.uncommitted !== 0) detached.push({ name: basename(path), ahead, ...state });
		else if (ahead > 0) detachedCount++;
	}));
	detached.sort((a, b) => a.name.localeCompare(b.name));

	let track = "";
	let olderCount = 0;
	const pending: PendingBranch[] = [];
	for (const line of refs.split("\n")) {
		if (!line) continue;
		const [name = "", seconds = "0", rawTrack = "", aheadBehind = "", ...subject] = line.split(SEP);
		if (name === main) {
			track = formatTrack(rawTrack);
			continue;
		}
		const ahead = Number.parseInt(aheadBehind, 10);
		const state = byBranch.get(name);
		if (ahead === 0 && (!state || state.uncommitted === 0)) continue;
		const time = Number(seconds) * 1000;
		if (state || nowMs - time < RECENT_BRANCH_MS) {
			pending.push({ name, ahead, ...(state ?? { uncommitted: 0 }), subject: subject.join(SEP), time });
		} else {
			olderCount++;
		}
	}
	return { main, track, mainChanges: byBranch.get(main), pending, detached, detachedCount, olderCount };
}

export function formatAge(timestamp: number, nowMs: number): string {
	const diffMs = nowMs - timestamp;
	const minutes = Math.floor(diffMs / 60_000);
	const hours = Math.floor(diffMs / 3_600_000);
	const days = Math.floor(diffMs / 86_400_000);
	if (minutes < 1) return "now";
	if (minutes < 60) return `${minutes}m`;
	if (hours < 24) return `${hours}h`;
	if (days < 7) return `${days}d`;
	if (days < 30) return `${Math.floor(days / 7)}w`;
	if (days < 365) return `${Math.floor(days / 30)}mo`;
	return `${Math.floor(days / 365)}y`;
}

function plural(count: number, singular: string, pluralForm: string): string {
	return `${count} ${count === 1 ? singular : pluralForm}`;
}

function pendingState({ ahead = 0, uncommitted, added, removed, untracked = 0 }: Changes & { ahead?: number }, theme: Theme): string {
	const parts: string[] = [];
	if (ahead > 0) parts.push(theme.fg("toolDiffAdded", plural(ahead, "commit", "commits")));
	if (uncommitted === undefined) parts.push(theme.fg("error", "status failed"));
	else if (uncommitted > 0) {
		const lines = [added && theme.fg("toolDiffAdded", `+${added}`), removed && theme.fg("toolDiffRemoved", `−${removed}`)]
			.filter(Boolean).join(" ");
		const tracked = uncommitted - untracked;
		const files = tracked && theme.fg("warning", lines ? plural(tracked, "file", "files") : `${tracked} uncommitted`);
		parts.push([files, lines, untracked && theme.fg("warning", `${untracked} new`)].filter(Boolean).join("  "));
	}
	return parts.join(theme.fg("dim", ", "));
}

/** Rows below the cwd: the main branch, then the work that is not in it. */
export function overviewRows(overview: GitOverview, theme: Theme, nowMs: number): Row[] {
	const { main, track, mainChanges, pending, detached, detachedCount, olderCount } = overview;
	const header = [theme.bold(theme.fg("accent", main)), track && theme.fg("warning", track),
		mainChanges && pendingState(mainChanges, theme)];
	const rows: Row[] = [{ content: header.filter(Boolean).join("  ") }];
	if (pending.length === 0 && detached.length === 0 && detachedCount === 0 && olderCount === 0) return rows;

	rows.push({ content: "" }, { content: theme.bold("Not merged") });

	const states = pending.map((branch) => pendingState(branch, theme));
	const nameWidth = Math.max(0, ...pending.map((branch) => visibleWidth(branch.name)));
	const stateWidth = Math.max(0, ...states.map(visibleWidth));
	pending.forEach((branch, index) => {
		const state = states[index]!;
		const namePadding = " ".repeat(nameWidth - visibleWidth(branch.name));
		const statePadding = " ".repeat(stateWidth - visibleWidth(state));
		// Without commits of its own, the branch's last commit is from main and says nothing about the work.
		const subject = branch.ahead > 0 ? theme.fg("dim", branch.subject) : "";
		rows.push({
			content: `  ${branch.name}${namePadding}  ${state}${statePadding}  ${subject}`,
			age: formatAge(branch.time, nowMs),
		});
	});

	for (const worktree of detached) {
		rows.push({ content: `  ${theme.fg("dim", "detached")} ${worktree.name}  ${pendingState(worktree, theme)}` });
	}
	if (detachedCount > 0) {
		rows.push({ content: theme.fg("dim", `  … ${plural(detachedCount, "detached worktree", "detached worktrees")}`) });
	}
	if (olderCount > 0) {
		rows.push({ content: theme.fg("dim", `  … ${plural(olderCount, "older branch", "older branches")}`) });
	}
	return rows;
}

function takeVisibleStart(value: string, width: number): string {
	let result = "";
	let used = 0;
	for (const character of value) {
		const characterWidth = visibleWidth(character);
		if (used + characterWidth > width) break;
		result += character;
		used += characterWidth;
	}
	return result;
}

function takeVisibleEnd(value: string, width: number): string {
	let result = "";
	let used = 0;
	const characters = Array.from(value);
	for (let index = characters.length - 1; index >= 0; index--) {
		const character = characters[index]!;
		const characterWidth = visibleWidth(character);
		if (used + characterWidth > width) break;
		result = character + result;
		used += characterWidth;
	}
	return result;
}

function middleTruncatePath(path: string, width: number): string {
	if (visibleWidth(path) <= width) return path;
	if (width <= 1) return width === 1 ? "…" : "";

	const remainingWidth = width - 1;
	// Preserve more of the path tail so the project folder normally remains visible.
	const startWidth = Math.floor(remainingWidth / 3);
	const endWidth = remainingWidth - startWidth;
	return `${takeVisibleStart(path, startWidth)}…${takeVisibleEnd(path, endWidth)}`;
}

function styledCwdPath(cwd: string, width: number, theme: Theme): string {
	const path = middleTruncatePath(cwd, width);
	const separatorIndex = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
	if (separatorIndex < 0 || separatorIndex === path.length - 1) {
		return theme.bold(theme.fg("accent", path));
	}

	return `${theme.fg("dim", path.slice(0, separatorIndex + 1))}${theme.bold(
		theme.fg("accent", path.slice(separatorIndex + 1)),
	)}`;
}

function formatRows(rows: Row[], width: number, theme: Theme): string[] {
	const ageWidth = Math.max(0, ...rows.map((row) => visibleWidth(row.age ?? "")));
	const widestContent = Math.max(1, ...rows.map((row) => visibleWidth(row.content)));
	// Keep the ages close to the widest line instead of pinning them to the far edge.
	const contentWidth = Math.max(1, Math.min(widestContent, width - ageWidth - TRAILING_LABEL_GAP));

	return rows.map((row) => {
		const content = truncateToWidth(row.content, contentWidth, "…");
		if (row.age === undefined) return content;
		const spacing = " ".repeat(contentWidth - visibleWidth(content) + TRAILING_LABEL_GAP);
		return `${content}${spacing}${theme.fg("dim", row.age.padStart(ageWidth))}`;
	});
}

function brandLines(theme: Theme): string[] {
	const art = [
		"",
		"██████",
		"██  ██",
		"████  ██",
		"██    ██",
		"",
	];

	return [
		...art.map((line) => theme.bold(theme.fg("accent", line))),
		theme.fg("dim", `v${VERSION}`),
	];
}

function sideBySideFrontpage(
	cwd: string,
	overview: GitOverview | undefined,
	loadedAt: number,
	width: number,
	theme: Theme,
): string[] {
	const logo = brandLines(theme);
	const rows = overview ? overviewRows(overview, theme, loadedAt) : [];
	const logoWidth = Math.max(...logo.map(visibleWidth));
	const separatorWidth = 5; // two spaces, the rule, then two spaces
	const panelWidth = width - 1 - logoWidth - separatorWidth;

	const panel = (panelWidth: number) => [styledCwdPath(cwd, panelWidth, theme), ...formatRows(rows, panelWidth, theme)];

	// Keep narrow terminals usable even though the normal presentation is side-by-side.
	if (panelWidth < 12) {
		const stackedWidth = Math.max(1, width - 1);
		return [...logo, theme.fg("dim", "─".repeat(stackedWidth)), ...panel(stackedWidth)];
	}

	const right = panel(panelWidth);
	const height = Math.max(logo.length, right.length);
	const logoTop = Math.floor((height - logo.length) / 2);
	const rightTop = Math.floor((height - right.length) / 2);
	const separator = theme.fg("dim", "│");
	const lines: string[] = [];

	for (let row = 0; row < height; row++) {
		const logoLine = logo[row - logoTop] ?? "";
		const rightLine = right[row - rightTop] ?? "";
		const logoPadding = " ".repeat(Math.max(0, logoWidth - visibleWidth(logoLine)));
		lines.push(`${logoLine}${logoPadding}  ${separator}  ${truncateToWidth(rightLine, panelWidth, "…")}`);
	}

	return lines;
}

function setFrontpage(
	ctx: ExtensionContext,
	cwd: string | undefined,
	overview: GitOverview | undefined,
	loadedAt: number,
): void {
	ctx.ui.setHeader((_tui, theme) => ({
		render(width: number): string[] {
			const lines = cwd ? sideBySideFrontpage(cwd, overview, loadedAt, width, theme) : brandLines(theme);
			lines.push("");
			return lines.map((line) => truncateToWidth(` ${line}`, width, "…"));
		},
		invalidate() {},
	}));
}

export default function (pi: ExtensionAPI) {
	let generation = 0;

	pi.on("session_start", async (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		const current = ++generation;

		// Show the brand immediately, then add the Git overview.
		// Ages are computed once at load time so the header does not shift as minutes pass.
		const loadedAt = Date.now();
		const cwd = ctx.cwd;
		setFrontpage(ctx, undefined, undefined, loadedAt);
		const overview = await loadGitOverview(cwd, loadedAt).catch(() => undefined);
		if (current !== generation) return;
		setFrontpage(ctx, cwd, overview, loadedAt);
	});

	pi.on("session_shutdown", () => {
		generation++;
	});
}
