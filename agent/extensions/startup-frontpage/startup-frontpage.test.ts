import { describe, expect, test } from "bun:test";

import { formatTrack, overviewRows, parseGitOverview, type GitOverview } from "../startup-frontpage";

const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as any;
const S = "\x1f";
const HOUR = 3_600_000;

describe("parseGitOverview", () => {
	test("splits the current branch from the others and keeps worktree folders", () => {
		const overview = parseGitOverview(
			"beta-pilot\n",
			`451aa07${S}100${S}APPi packaging migration\n1b2c3d4${S}50${S}Earlier work\n`,
			[
				`beta-pilot${S}100${S}${S}D:/Projects/GLP4-beta-pilot`,
				`master${S}90${S}[ahead 75]${S}D:/Projects/GLP4`,
				`old-idea${S}10${S}[gone]${S}`,
			].join("\n") + "\n",
		);

		expect(overview.branch).toBe("beta-pilot");
		expect(overview.track).toBe("");
		expect(overview.commits).toEqual([
			{ hash: "451aa07", time: 100_000, subject: "APPi packaging migration" },
			{ hash: "1b2c3d4", time: 50_000, subject: "Earlier work" },
		]);
		expect(overview.others).toEqual([
			{ name: "master", time: 90_000, track: "↑75", worktree: "GLP4" },
			{ name: "old-idea", time: 10_000, track: "gone", worktree: undefined },
		]);
	});

	test("treats an empty current branch as detached HEAD", () => {
		const overview = parseGitOverview("", "", `main${S}1${S}${S}\n`);
		expect(overview.branch).toBeUndefined();
		expect(overview.others.map((branch) => branch.name)).toEqual(["main"]);
	});
});

test("formatTrack", () => {
	expect(formatTrack("[ahead 2, behind 1]")).toBe("↑2 ↓1");
	expect(formatTrack("[behind 3]")).toBe("↓3");
	expect(formatTrack("")).toBe("");
});

describe("overviewRows", () => {
	const branch = (name: string, hoursAgo: number) => ({ name, time: -hoursAgo * HOUR, track: "" });

	test("nests commits under the current branch and caps other branches", () => {
		const overview: GitOverview = {
			branch: "feature",
			track: "↑1",
			commits: [{ hash: "abc1234", subject: "Latest", time: -2 * HOUR }],
			others: [
				{ ...branch("main", 3), worktree: "repo" },
				branch("b", 4),
				branch("c", 5),
				branch("d", 6),
				branch("e", 7),
				branch("f", 8),
			],
		};

		const rows = overviewRows(overview, theme, 0);

		expect(rows.map((row) => row.content)).toEqual([
			"├─ feature  ↑1",
			"│  └─ abc1234  Latest",
			"├─ main  repo",
			"├─ b",
			"├─ c",
			"├─ d",
			"└─ … 2 more branches",
		]);
		expect(rows[1]!.age).toBe("2h");
	});

	test("closes the tree on the current branch when it is the only one", () => {
		const rows = overviewRows(
			{ track: "", commits: [{ hash: "abc1234", subject: "Only", time: 0 }], others: [] },
			theme,
			0,
		);

		expect(rows.map((row) => row.content)).toEqual(["└─ detached HEAD", "   └─ abc1234  Only"]);
	});
});
