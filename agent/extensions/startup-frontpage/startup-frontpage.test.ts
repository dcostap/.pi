import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { formatTrack, loadGitOverview, overviewRows, parseWorktrees, type GitOverview } from "../startup-frontpage";

const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as any;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

test("formatTrack", () => {
	expect(formatTrack("[ahead 2, behind 1]")).toBe("↑2 ↓1");
	expect(formatTrack("[behind 3]")).toBe("↓3");
	expect(formatTrack("")).toBe("");
});

test("parseWorktrees skips bare repositories and deleted folders", () => {
	const output = [
		"worktree D:/repo.git\nbare",
		"worktree D:/my repo\nHEAD aaa\nbranch refs/heads/wip/task",
		"worktree D:/detached\nHEAD bbb\ndetached",
		"worktree D:/gone\nHEAD ccc\nbranch refs/heads/old\nprunable gitdir file points to non-existent location",
		"",
	].join("\n\n");
	expect(parseWorktrees(output)).toEqual([
		{ path: "D:/my repo", head: "aaa", branch: "wip/task" },
		{ path: "D:/detached", head: "bbb", branch: undefined },
	]);
});

describe("loadGitOverview", () => {
	const root = mkdtempSync(join(tmpdir(), "startup-frontpage-"));
	const repo = join(root, "repo");
	const now = Date.now();
	const git = (cwd: string, args: string[], time = now) => {
		const date = `${Math.floor(time / 1000)} +0000`;
		execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
			cwd,
			env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
			stdio: "ignore",
			windowsHide: true,
		});
	};
	const commit = (cwd: string, subject: string, daysAgo: number) =>
		git(cwd, ["commit", "--allow-empty", "-m", subject], now - daysAgo * DAY);
	const worktree = (name: string) => {
		const path = join(root, name);
		git(repo, ["worktree", "add", "-b", name, path, "main"]);
		return path;
	};
	afterAll(() => rmSync(root, { recursive: true, force: true }));

	test("lists only the work that main does not have", async () => {
		git(root, ["init", "-b", "main", repo]);
		writeFileSync(join(repo, "base.txt"), "first\nsecond\n");
		git(repo, ["add", "base.txt"]);
		commit(repo, "Base", 90);

		commit(worktree("ahead"), "Ready to land", 1);
		const ahead = join(root, "ahead");
		writeFileSync(join(ahead, "base.txt"), "first\nstaged\n");
		git(ahead, ["add", "base.txt"]);
		writeFileSync(join(ahead, "base.txt"), "first\nfinal\nmore\n");
		writeFileSync(join(ahead, "untracked.txt"), "untracked\n");
		commit(worktree("old-worktree"), "Forgotten", 60);
		writeFileSync(join(worktree("dirty"), "new.txt"), "x");
		worktree("clean");

		commit(worktree("landed"), "Landed", 2);
		git(repo, ["merge", "--ff-only", "landed"]);

		const detached = join(root, "detached");
		git(repo, ["worktree", "add", "--detach", detached, "main"]);
		commit(detached, "On no branch", 1);
		git(repo, ["worktree", "add", "--detach", join(root, "detached-clean"), "main"]);
		const loose = join(root, "loose");
		git(repo, ["worktree", "add", "--detach", loose, "main"]);
		writeFileSync(join(loose, "base.txt"), "first\n");

		git(repo, ["checkout", "-b", "recent-branch"]);
		commit(repo, "No worktree", 3);
		git(repo, ["checkout", "-b", "ancient-branch", "main"]);
		commit(repo, "Too old", 50);
		git(repo, ["checkout", "main"]);
		// Changes in the main checkout are not a branch to merge.
		writeFileSync(join(repo, "scratch.txt"), "x");
		writeFileSync(join(repo, "base.txt"), "first\nsecond\nthird\n");

		const overview = await loadGitOverview(join(root, "dirty"), now);

		expect(overview).toMatchObject({ main: "main", track: "", detachedCount: 1, olderCount: 1 });
		expect(overview!.pending.map(({ name, ahead, uncommitted, subject }) => [name, ahead, uncommitted, subject])).toEqual([
			["ahead", 1, 2, "Ready to land"],
			["recent-branch", 1, 0, "No worktree"],
			["old-worktree", 1, 0, "Forgotten"],
			["dirty", 0, 1, "Base"],
		]);
		const rows = overviewRows(overview!, theme, now).map(({ content }) => content.trimEnd());
		expect(rows[0]).toBe("main  1 file  +1  1 new");
		expect(rows.find(row => row.includes("Ready to land"))).toMatch(/1 commit.*\+2 −1  1 new/);
		expect(rows.some(row => /dirty +1 new$/.test(row))).toBe(true);
		expect(rows.some(row => /detached.*loose +1 file +−1$/.test(row))).toBe(true);
	}, 60_000);
});

describe("overviewRows", () => {
	const empty: GitOverview = { main: "master", track: "", pending: [], detached: [], detachedCount: 0, olderCount: 0 };
	const contents = (overview: GitOverview) => overviewRows(overview, theme, 0).map((row) => row.content.trimEnd());

	test("shows only main when everything has landed", () => {
		expect(contents({ ...empty, track: "↑39" })).toEqual(["master  ↑39"]);
	});

	test("aligns the pending work and counts the rest", () => {
		const overview: GitOverview = {
			...empty,
			pending: [
				{ name: "task", ahead: 1, uncommitted: 0, subject: "Add it", time: -2 * HOUR },
				{ name: "longer-task", ahead: 2, uncommitted: 3, subject: "Fix it", time: -DAY },
				{ name: "dirty", ahead: 0, uncommitted: 5, subject: "From main", time: -DAY },
				{ name: "broken", ahead: 0, uncommitted: undefined, subject: "From main", time: -DAY },
			],
			detachedCount: 1,
			olderCount: 18,
		};
		expect(contents(overview)).toEqual([
			"master",
			"",
			"Not merged",
			"  task         1 commit                  Add it",
			"  longer-task  2 commits, 3 uncommitted  Fix it",
			"  dirty        5 uncommitted",
			"  broken       status failed",
			"  … 1 detached worktree",
			"  … 18 older branches",
		]);
		expect(overviewRows(overview, theme, 0)[3]!.age).toBe("2h");
	});
});
