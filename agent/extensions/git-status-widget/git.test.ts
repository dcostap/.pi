import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	collectGitSnapshot,
	findGit,
	parseNumstat,
	parseStatusPorcelainV2,
	runGit,
	type GitRunner,
} from "./git.ts";

const ORDINARY_RECORD = "1 .M N... 100644 100644 100644 aaaaaaa bbbbbbb src/file with spaces.ts";
const RENAME_RECORD = "2 R. N... 100644 100644 100644 aaaaaaa bbbbbbb R100 src/new name.ts";
const CONFLICT_RECORD = "u UU N... 100644 100644 100644 100644 aaaaaaa bbbbbbb ccccccc src/conflict.ts";

describe("porcelain v2 parsing", () => {
	test("parses branch headers and all relevant record types", () => {
		const parsed = parseStatusPorcelainV2(
			[
				"# branch.oid 0123456789abcdef\0# branch.head feature/status\0",
				`${ORDINARY_RECORD}\0`,
				`${RENAME_RECORD}\0src/old name.ts\0`,
				"? newly created.txt\0",
				`${CONFLICT_RECORD}\0`,
				"! ignored.log\0",
			].join(""),
		);

		expect(parsed.branch).toBe("feature/status");
		expect(parsed.changeCount).toBe(4);
		expect(parsed.hasTrackedChanges).toBe(true);
		expect(parsed.stagedCount).toBe(1);
		expect(parsed.unstagedCount).toBe(2);
		expect(parsed.untrackedCount).toBe(1);
		expect(parsed.conflictedCount).toBe(1);
	});

	test("uses a short object id when HEAD is detached", () => {
		const parsed = parseStatusPorcelainV2(
			"# branch.oid 0123456789abcdef\0# branch.head (detached)\0",
		);
		expect(parsed.branch).toBe("detached@0123456");
		expect(parsed.changeCount).toBe(0);
	});

	test("aggregates large status output without retaining one object per path", () => {
		const records = Array.from({ length: 50_000 }, (_, index) =>
			`1 .M N... 100644 100644 100644 aaaaaaa bbbbbbb src/file-${index}.ts\0`,
		).join("");
		const parsed = parseStatusPorcelainV2(
			`# branch.oid 0123456789abcdef\0# branch.head main\0${records}`,
		);
		expect(parsed.changeCount).toBe(50_000);
		expect(parsed.unstagedCount).toBe(50_000);
	});

	test("handles an unborn branch without inventing a commit", () => {
		const parsed = parseStatusPorcelainV2("# branch.oid (initial)\0# branch.head main\0");
		expect(parsed.branch).toBe("main");
		expect(parsed.headOid).toBe("(initial)");
	});
});

describe("numstat parsing", () => {
	test("sums text changes and ignores binary markers and malformed lines", () => {
		expect(parseNumstat("12\t3\ta.ts\n-\t-\timage.png\n4\t0\tb.ts\ninvalid\n")).toEqual({
			added: 16,
			removed: 3,
		});
	});
});

describe("snapshot collection", () => {
	test("does not diff a clean worktree", async () => {
		const calls: string[][] = [];
		const fakeRunGit: GitRunner = async (args) => {
			calls.push([...args]);
			return args[0] === "status" ? "# branch.oid 0123456789abcdef\0# branch.head main\0" : "";
		};

		const snapshot = await collectGitSnapshot("C:/repo", { runGit: fakeRunGit });
		expect(snapshot).toMatchObject({ branch: "main", added: 0, removed: 0, lineStatsComplete: true });
		expect(calls.some((args) => args[0] === "diff")).toBe(false);
	});

	test("names a linked worktree and compares it with the local main branch", async () => {
		const root = mkdtempSync(join(tmpdir(), "git-status-widget-"));
		try {
			const main = join(root, "main");
			const linked = join(root, "task-tree");
			const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
			git("init", "-q", "-b", "main", main);
			const commit = (cwd: string, message: string) =>
				git("-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", message);
			commit(main, "init");
			git("-C", main, "worktree", "add", "-q", "-b", "task", linked);

			commit(main, "main 1");
			commit(main, "main 2");
			commit(linked, "task 1");

			const mainSnapshot = await collectGitSnapshot(main);
			expect(mainSnapshot.worktree).toBeUndefined();
			expect(mainSnapshot.divergence).toBeUndefined();
			expect(await collectGitSnapshot(linked)).toMatchObject({
				worktree: "task-tree",
				branch: "task",
				divergence: { main: "main", ahead: 1, behind: 2 },
			});
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 60_000); // It starts about ten git processes. That can take several seconds on a busy Windows PC.

	test("combines staged and unstaged line activity and marks untracked lines approximate", async () => {
		const calls: string[][] = [];
		const fakeRunGit: GitRunner = async (args) => {
			calls.push([...args]);
			if (args[0] === "status") {
				return `# branch.oid 0123456789abcdef\0# branch.head main\0${ORDINARY_RECORD}\0? new file.txt\0`;
			}
			return args.includes("--cached")
				? "2\t1\tsrc/file with spaces.ts\n"
				: "5\t2\tsrc/file with spaces.ts\n";
		};

		const snapshot = await collectGitSnapshot("C:/repo", { runGit: fakeRunGit });
		expect(snapshot).toMatchObject({ added: 7, removed: 3, lineStatsComplete: false });
		expect(calls.filter((args) => args[0] === "diff")).toHaveLength(2);
		expect(calls).toContainEqual(["diff", "--numstat", "--"]);
		expect(calls).toContainEqual(["diff", "--cached", "--numstat", "--"]);
	});

	test("marks line totals incomplete when normal untracked output contains a directory", async () => {
		const fakeRunGit: GitRunner = async () =>
			"# branch.oid 0123456789abcdef\0# branch.head main\0? generated/\0";
		const snapshot = await collectGitSnapshot("C:/repo", { runGit: fakeRunGit });
		expect(snapshot.lineStatsComplete).toBe(false);
	});

	test("uses the same staged plus unstaged semantics for an unborn repository", async () => {
		const calls: string[][] = [];
		const fakeRunGit: GitRunner = async (args) => {
			calls.push([...args]);
			if (args[0] === "status") {
				return "# branch.oid (initial)\0# branch.head main\u00001 AM N... 000000 100644 100644 0000000 aaaaaaa first.txt\0";
			}
			return args.includes("--cached") ? "2\t0\tfirst.txt\n" : "1\t1\tfirst.txt\n";
		};

		const snapshot = await collectGitSnapshot("C:/repo", { runGit: fakeRunGit });
		expect(snapshot).toMatchObject({ added: 3, removed: 1 });
		expect(calls.filter((args) => args[0] === "diff")).toEqual([
			["diff", "--numstat", "--"],
			["diff", "--cached", "--numstat", "--"],
		]);
	});

	test("does not scan tracked files when the worktree only has untracked entries", async () => {
		const calls: string[][] = [];
		const fakeRunGit: GitRunner = async (args) => {
			calls.push([...args]);
			return args[0] === "status"
				? "# branch.oid 0123456789abcdef\0# branch.head main\0? generated/\0"
				: "C:/repo";
		};
		await collectGitSnapshot("C:/repo", { runGit: fakeRunGit });
		expect(calls.some((args) => args[0] === "diff")).toBe(false);
	});

	test.if(process.platform === "win32")("starts the real Git, not the wrapper that opens a console", async () => {
		const program = await findGit();
		expect(program).toMatch(/[\\/]bin[\\/]git\.exe$/);
		expect(program).not.toMatch(/[\\/]cmd[\\/]/);
		expect(await runGit(["--version"], process.cwd())).toStartWith("git version");
		await expect(runGit(["no-such-command"], process.cwd())).rejects.toThrow("no-such-command");
	});

	test("honors an already-aborted signal before spawning Git", async () => {
		const controller = new AbortController();
		controller.abort();
		await expect(runGit(["status"], process.cwd(), controller.signal)).rejects.toMatchObject({
			name: "AbortError",
		});
	});
});
