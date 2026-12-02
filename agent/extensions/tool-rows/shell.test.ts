import { expect, test } from "bun:test";
import { homedir } from "node:os";
import { commandLines, programSpans, splitCommand } from "./shell.ts";

test("splits at top-level separators and keeps pipes and redirections", () => {
	expect(splitCommand("rg -n 'a;b' src | head -5; git status 2>&1 && ls &> /dev/null & echo \"x && y\""))
		.toEqual(["rg -n 'a;b' src | head -5", "git status 2>&1", "ls &> /dev/null", "echo \"x && y\""]);
	expect(splitCommand("test -f a || echo missing")).toEqual(["test -f a", "|| echo missing"]);
});

test("keeps loops, blocks and command substitutions whole", () => {
	expect(splitCommand("for f in a b; do echo $f; done; if [ -d x ]; then ls x; fi"))
		.toEqual(["for f in a b; do echo $f; done", "if [ -d x ]; then ls x; fi"]);
	expect(splitCommand("f=$(ls; pwd); echo done")).toEqual(["f=$(ls; pwd)", "echo done"]);
	expect(splitCommand("echo done; echo for")).toEqual(["echo done", "echo for"]);
});

test("counts heredoc lines and drops comments and line continuations", () => {
	expect(splitCommand("cd x && python - <<'PY'\nimport a\nprint(1)\nPY\n# check\nls \\\n  -la")).toEqual([
		"cd x", "python - <<'PY' ⋯ 2 lines", "ls -la",
	]);
	expect(splitCommand("cat <<-EOF > a\n\tone\n\tEOF")).toEqual(["cat <<-EOF > a ⋯ 1 line"]);
	expect(splitCommand("echo $# ${#a} 'a # b'")).toEqual(["echo $# ${#a} 'a # b'"]);
	expect(splitCommand("cat <<<word\nprintf done")).toEqual(["cat <<<word", "printf done"]);
	expect(splitCommand("cat <<-EOF\n\tone\n  EOF\n\tEOF\necho after")).toEqual(["cat <<-EOF ⋯ 2 lines", "echo after"]);
});

test("multi-line blocks stay one line and end where bash ends them", () => {
	expect(splitCommand("for f in a b\ndo\n  echo $f\n  ls $f\ndone\necho ok")).toEqual(["for f in a b; do echo $f; ls $f; done", "echo ok"]);
	expect(splitCommand("if true; then\n  a |\n  b\nfi")).toEqual(["if true; then a | b; fi"]);
	expect(splitCommand("make |& tail -3; ls")).toEqual(["make |& tail -3", "ls"]);
});

test("finds every word in command position", () => {
	const programs = (line: string) => programSpans(line).map(([start, end]) => line.slice(start, end));
	expect(programs("grep 'a|b' \"$f\" | head -1 | node -e 'x;y' 2>&1")).toEqual(["grep", "head", "node"]);
	expect(programs("f=$(ls -t *.jsonl | head -1)")).toEqual(["ls", "head"]);
	expect(programs("|| echo \"in $(pwd) now\"")).toEqual(["echo", "pwd"]);
	expect(programs("LANG=C FOO= sort -u a > out &> /dev/null")).toEqual(["sort"]);
	expect(programs("\"$adb\" -s x shell 'a; b'; $q query")).toEqual(["\"$adb\"", "$q"]);
	expect(programs("for f in a b; do echo $f; done; if [ -d x ]; then ls; fi")).toEqual(["echo", "[", "ls"]);
	expect(programs("echo $((1 + 2)) `date` <(sort a)")).toEqual(["echo", "date", "sort"]);
	expect(programs("q=.pi/run.sh")).toEqual([]);
});

test("drops a first cd to the project folder and shortens a cd inside it", () => {
	const cwd = process.platform === "win32" ? "D:\\Projects\\GLP4" : "/d/Projects/GLP4";
	expect(commandLines("cd /d/Projects/GLP4 && ls", cwd)).toEqual(["ls"]);
	expect(commandLines("cd \"/d/Projects/GLP4/tmp\"; ls", cwd)).toEqual(["cd tmp", "ls"]);
	expect(commandLines("cd /elsewhere && ls", cwd)).toEqual(["cd /elsewhere", "ls"]);
	expect(commandLines("cd $HOME && ls", cwd)).toEqual(["cd $HOME", "ls"]);
	expect(commandLines("cd tmp/My\\ Folder && ls", cwd)).toEqual(["cd tmp/My Folder", "ls"]);
	expect(commandLines("cd ~/x && ls", `${homedir()}/x`)).toEqual(["ls"]);
});
