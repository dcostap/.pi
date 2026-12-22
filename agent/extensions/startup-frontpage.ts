/**
 * Startup Frontpage Extension
 *
 * Owns the visual startup header: branded Pi art beside a small Git overview of
 * the cwd. It shows the current branch with its latest commits, then the other
 * branches: every one checked out in a worktree, plus the most recently active.
 * Checked-out branches show how far they are from the local main branch.
 */

import { execFile } from "node:child_process";
import { basename } from "node:path";

import { VERSION, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

import { MAIN_BRANCH_REFS } from "./_shared/git-worktree.ts";

const MAX_COMMITS = 4;
const MAX_OTHER_BRANCHES = 4;
const GIT_TIMEOUT_MS = 5_000;
const TRAILING_LABEL_GAP = 4;

export interface Commit {
	hash: string;
	subject: string;
	time: number;
}

export interface Divergence {
	ahead: number;
	behind: number;
}

export interface Branch {
	name: string;
	time: number;
	/** Upstream state such as "↑2 ↓1" or "gone"; empty when in sync or untracked. */
	track: string;
	/** Folder of the worktree this branch is checked out in, if any. */
	worktree?: string;
	/** Distance from the main branch, for checked-out branches other than main. */
	divergence?: Divergence;
}

export interface GitOverview {
	/** Current branch name, or undefined for a detached HEAD. */
	branch?: string;
	track: string;
	divergence?: Divergence;
	commits: Commit[];
	/** Other local branches, most recently committed first. */
	others: Branch[];
}

interface Row {
	content: string;
	age?: string;
}

const SEP = "\x1f";

function git(args: string[], cwd: string): Promise<string> {
	return new Promise((resolvePromise) => {
		execFile(
			"git",
			["--no-optional-locks", ...args],
			{ cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
			(error, stdout) => resolvePromise(error ? "" : stdout),
		);
	});
}

/** "[ahead 2, behind 1]" -> "↑2 ↓1"; "[gone]" -> "gone". */
export function formatTrack(track: string): string {
	if (track.includes("gone")) return "gone";
	const ahead = /ahead (\d+)/.exec(track)?.[1];
	const behind = /behind (\d+)/.exec(track)?.[1];
	return [ahead && `↑${ahead}`, behind && `↓${behind}`].filter(Boolean).join(" ");
}

function parseDivergence(aheadBehind: string): Divergence | undefined {
	const match = /^(\d+) (\d+)$/.exec(aheadBehind);
	return match ? { ahead: Number(match[1]), behind: Number(match[2]) } : undefined;
}

export function parseGitOverview(
	currentBranch: string,
	logOutput: string,
	refsOutput: string,
	mainBranch?: string,
): GitOverview {
	const commits = logOutput.split("\n").filter(Boolean).map((line) => {
		const [hash = "", time = "0", subject = ""] = line.split(SEP);
		return { hash, time: Number(time) * 1000, subject };
	});

	const branchName = currentBranch.trim() || undefined;
	let track = "";
	let currentDivergence: Divergence | undefined;
	const others: Branch[] = [];
	for (const line of refsOutput.split("\n")) {
		if (!line) continue;
		const [name = "", time = "0", rawTrack = "", worktreePath = "", aheadBehind = ""] = line.split(SEP);
		const divergence = worktreePath && name !== mainBranch ? parseDivergence(aheadBehind) : undefined;
		if (name === branchName) {
			track = formatTrack(rawTrack);
			currentDivergence = divergence;
			continue;
		}
		others.push({
			name,
			time: Number(time) * 1000,
			track: formatTrack(rawTrack),
			worktree: worktreePath ? basename(worktreePath) : undefined,
			divergence,
		});
	}

	return { branch: branchName, track, divergence: currentDivergence, commits, others };
}

export async function loadGitOverview(cwd: string): Promise<GitOverview | undefined> {
	const [inside, mainBranches] = await Promise.all([
		git(["rev-parse", "--is-inside-work-tree"], cwd),
		git(["for-each-ref", "--format=%(refname:lstrip=2)", ...MAIN_BRANCH_REFS], cwd),
	]);
	if (inside.trim() !== "true") return undefined;
	const mainBranch = mainBranches.split("\n")[0] || undefined;
	// Git rejects the whole command if the branch to compare with does not exist.
	const aheadBehind = mainBranch ? `%(ahead-behind:refs/heads/${mainBranch})` : "";

	const [currentBranch, log, refs] = await Promise.all([
		git(["branch", "--show-current"], cwd),
		git(["log", `-n${MAX_COMMITS}`, `--format=%h${SEP}%ct${SEP}%s`], cwd),
		git([
			"for-each-ref",
			"--sort=-committerdate",
			`--format=%(refname:lstrip=2)${SEP}%(committerdate:unix)${SEP}%(upstream:track)${SEP}%(worktreepath)${SEP}${aheadBehind}`,
			"refs/heads",
		], cwd),
	]);
	return parseGitOverview(currentBranch, log, refs, mainBranch);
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

function formatDivergence(divergence: Divergence | undefined, theme: Theme): string {
	if (!divergence) return "";
	const { ahead, behind } = divergence;
	if (ahead === 0 && behind === 0) return `  ${theme.fg("dim", "up to date")}`;
	const parts: string[] = [];
	if (behind > 0) parts.push(theme.fg("warning", `${behind} behind`));
	if (ahead > 0) parts.push(theme.fg("dim", `${ahead} ahead`));
	return `  ${parts.join(theme.fg("dim", ", "))}`;
}

/** Tree rows below the cwd: current branch with its commits, then other branches. */
export function overviewRows(overview: GitOverview, theme: Theme, nowMs: number): Row[] {
	const shown = overview.others.filter((branch, index) => branch.worktree || index < MAX_OTHER_BRANCHES);
	const hidden = overview.others.length - shown.length;
	const topLevelCount = 1 + shown.length + (hidden > 0 ? 1 : 0);
	const branchPrefix = (index: number) => theme.fg("dim", index === topLevelCount - 1 ? "└─ " : "├─ ");
	const track = (value: string) => value ? `  ${theme.fg("warning", value)}` : "";

	const current = overview.branch ?? "detached HEAD";
	const rows: Row[] = [{ content: `${branchPrefix(0)}${theme.bold(theme.fg("accent", current))}${track(overview.track)}${formatDivergence(overview.divergence, theme)}` }];

	const commitIndent = topLevelCount > 1 ? "│  " : "   ";
	overview.commits.forEach((commit, index) => {
		const prefix = `${commitIndent}${index === overview.commits.length - 1 ? "└─ " : "├─ "}`;
		rows.push({
			content: `${theme.fg("dim", prefix)}${theme.fg("toolDiffAdded", commit.hash)}  ${commit.subject}`,
			age: formatAge(commit.time, nowMs),
		});
	});

	shown.forEach((branch, index) => {
		const worktree = branch.worktree ? `  ${theme.fg("dim", branch.worktree)}` : "";
		rows.push({
			content: `${branchPrefix(index + 1)}${branch.name}${track(branch.track)}${formatDivergence(branch.divergence, theme)}${worktree}`,
			age: formatAge(branch.time, nowMs),
		});
	});

	if (hidden > 0) {
		rows.push({ content: theme.fg("dim", `└─ … ${hidden} more ${hidden === 1 ? "branch" : "branches"}`) });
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

function setFrontpage(ctx: ExtensionContext, cwd: string | undefined, overview: GitOverview | undefined): void {
	// Ages are computed once at load time so the header does not shift as minutes pass.
	const loadedAt = Date.now();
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
		setFrontpage(ctx, undefined, undefined);
		const overview = await loadGitOverview(ctx.cwd);
		if (current !== generation) return;
		setFrontpage(ctx, ctx.cwd, overview);
	});

	pi.on("session_shutdown", () => {
		generation++;
	});
}
