import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { getLinkedWorktree } from "../_shared/git-worktree.ts";
import { execFile } from "node:child_process";
import { getLinkedWorktree, MAIN_BRANCH_REFS } from "../_shared/git-worktree.ts";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_GIT_OUTPUT_BYTES = 8 * 1024 * 1024;

export type GitRunner = (
	args: readonly string[],
	cwd: string,
	signal?: AbortSignal,
) => Promise<string>;

export type ParsedGitStatus = {
	branch: string;
	headOid: string | undefined;
	changeCount: number;
	hasTrackedChanges: boolean;
	stagedCount: number;
	unstagedCount: number;
	untrackedCount: number;
	conflictedCount: number;
};

export type MainDivergence = {
	main: string;
	ahead: number;
	behind: number;
};

export type GitSnapshot = ParsedGitStatus & {
	added: number;
	removed: number;
	lineStatsComplete: boolean;
	// The folder name of a linked worktree. Undefined in the main checkout.
	worktree: string | undefined;
	// How far a linked worktree is from the local main branch. Undefined when there is nothing to compare.
	divergence: MainDivergence | undefined;
	durationMs: number;
};

type CollectOptions = {
	signal?: AbortSignal;
	runGit?: GitRunner;
};

function abortError() {
	const error = new Error("Git status refresh aborted");
	error.name = "AbortError";
	return error;
}

export function isAbortError(error: unknown) {
	return error instanceof Error && error.name === "AbortError";
}

let gitProgram: Promise<string> | undefined;

// On Windows, each console program that starts brings a conhost.exe, which can stall a running game's frame by
// 16 to 25 ms. A detached Git has no console. Git's cmd\git.exe is a wrapper that opens one for the real Git, so
// start that directly: `git --exec-path` is <root>/libexec/git-core, beside <root>/bin/git.exe.
export function findGit() {
	gitProgram ??= new Promise((done) => {
		if (process.platform !== "win32") return done("git");
		execFile("git", ["--exec-path"], { encoding: "utf8", windowsHide: true }, (error, stdout) => {
			const program = error ? "" : resolve(stdout.trim(), "../../bin/git.exe");
			done(program && existsSync(program) ? program : "git");
		});
	});
	return gitProgram;
}

export const runGit: GitRunner = async (args, cwd, signal) => {
	if (signal?.aborted) throw abortError();
	const program = await findGit();
	return new Promise((done, reject) => {
		const child = spawn(program, ["--no-optional-locks", ...args], {
			cwd,
			env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
			stdio: ["ignore", "pipe", "ignore"],
			signal,
			timeout: DEFAULT_TIMEOUT_MS,
			windowsHide: true,
			detached: process.platform === "win32",
		});
		const chunks: Buffer[] = [];
		let size = 0;
		child.stdout.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size > MAX_GIT_OUTPUT_BYTES) child.kill();
			else chunks.push(chunk);
		});
		child.on("error", reject);
		child.on("close", (code) => {
			if (code === 0 && size <= MAX_GIT_OUTPUT_BYTES) done(Buffer.concat(chunks).toString("utf8"));
			else reject(new Error(`git ${args[0]} failed (${code})`));
		});
	});
};

function parseBranch(headers: Map<string, string>) {
	const head = headers.get("branch.head");
	const oid = headers.get("branch.oid");
	if (head && head !== "(detached)" && head !== "(unknown)") return head;
	if (oid && oid !== "(initial)") return `detached@${oid.slice(0, 7)}`;
	return "unknown";
}

export function parseStatusPorcelainV2(output: string): ParsedGitStatus {
	const headers = new Map<string, string>();
	let changeCount = 0;
	let hasTrackedChanges = false;
	let stagedCount = 0;
	let unstagedCount = 0;
	let untrackedCount = 0;
	let conflictedCount = 0;
	let offset = 0;
	while (offset < output.length) {
		const separator = output.indexOf("\0", offset);
		const end = separator === -1 ? output.length : separator;
		const record = output.slice(offset, end);
		offset = end + 1;
		if (!record) continue;
		if (record.startsWith("# ")) {
			const headerSeparator = record.indexOf(" ", 2);
			if (headerSeparator !== -1) {
				headers.set(record.slice(2, headerSeparator), record.slice(headerSeparator + 1));
			}
			continue;
		}

		const type = record[0];
		if (type === "?") {
			changeCount += 1;
			unstagedCount += 1;
			untrackedCount += 1;
			continue;
		}
		if (type === "u") {
			changeCount += 1;
			hasTrackedChanges = true;
			conflictedCount += 1;
			continue;
		}
		if (type !== "1" && type !== "2") continue;

		const indexStatus = record[2];
		const worktreeStatus = record[3];
		if (indexStatus && worktreeStatus) {
			changeCount += 1;
			hasTrackedChanges = true;
			if (indexStatus !== ".") stagedCount += 1;
			if (worktreeStatus !== ".") unstagedCount += 1;
		}
		if (type === "2" && offset < output.length) {
			const originalPathEnd = output.indexOf("\0", offset);
			offset = originalPathEnd === -1 ? output.length : originalPathEnd + 1;
		}
	}

	return {
		branch: parseBranch(headers),
		headOid: headers.get("branch.oid"),
		changeCount,
		hasTrackedChanges,
		stagedCount,
		unstagedCount,
		untrackedCount,
		conflictedCount,
	};
}

export function parseNumstat(output: string) {
	let added = 0;
	let removed = 0;
	let offset = 0;
	while (offset < output.length) {
		const newline = output.indexOf("\n", offset);
		const end = newline === -1 ? output.length : newline;
		const line = output.slice(offset, end);
		offset = end + 1;
		if (!line) continue;
		const firstTab = line.indexOf("\t");
		const secondTab = line.indexOf("\t", firstTab + 1);
		if (firstTab === -1 || secondTab === -1) continue;
		const additions = line.slice(0, firstTab);
		const deletions = line.slice(firstTab + 1, secondTab);
		if (additions !== "-") added += Number(additions) || 0;
		if (deletions !== "-") removed += Number(deletions) || 0;
	}
	return { added, removed };
}

async function getTrackedLineStats(
	cwd: string,
	execute: GitRunner,
	signal: AbortSignal | undefined,
) {
	const [unstagedOutput, stagedOutput] = await Promise.all([
		execute(["diff", "--numstat", "--"], cwd, signal),
		execute(["diff", "--cached", "--numstat", "--"], cwd, signal),
	]);
	const unstaged = parseNumstat(unstagedOutput);
	const staged = parseNumstat(stagedOutput);
	return {
		added: unstaged.added + staged.added,
		removed: unstaged.removed + staged.removed,
	};
}

// Compares HEAD with the local main branch, because worktrees branch from it and merge into it.
// The remote branch can be far behind when local commits are not pushed.
async function getMainDivergence(
	cwd: string,
	execute: GitRunner,
	signal: AbortSignal | undefined,
): Promise<MainDivergence | undefined> {
	const output = await execute(
		["for-each-ref", "--format=%(refname:lstrip=2) %(ahead-behind:HEAD)", ...MAIN_BRANCH_REFS],
		cwd,
		signal,
	).catch(() => "");
	// Git counts from the main branch: its commits ahead of HEAD are the ones that HEAD is behind.
	const match = /^(main|master) (\d+) (\d+)$/m.exec(output);
	if (!match) return undefined;
	return { main: match[1]!, behind: Number(match[2]), ahead: Number(match[3]) };
}

export async function collectGitSnapshot(cwd: string, options: CollectOptions = {}): Promise<GitSnapshot> {
	const startedAt = performance.now();
	const execute = options.runGit ?? runGit;
	const [statusOutput, worktree] = await Promise.all([
		execute(
			["status", "--porcelain=v2", "-z", "--branch", "--no-ahead-behind", "--untracked-files=normal"],
			cwd,
			options.signal,
		),
		getLinkedWorktree(cwd, execute, options.signal),
	]);
	const status = parseStatusPorcelainV2(statusOutput);

	const divergence = worktree ? await getMainDivergence(cwd, execute, options.signal) : undefined;

	let added = 0;
	let removed = 0;
	if (status.hasTrackedChanges) {
		const tracked = await getTrackedLineStats(cwd, execute, options.signal);
		added = tracked.added;
		removed = tracked.removed;
	}

	return {
		...status,
		added,
		removed,
		lineStatsComplete: status.untrackedCount === 0,
		worktree,
		divergence: divergence?.main === status.branch ? undefined : divergence,
		durationMs: performance.now() - startedAt,
	};
}
