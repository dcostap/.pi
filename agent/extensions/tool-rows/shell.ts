import { homedir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";

// A rough shell splitter for display. It splits a command at top-level `&&`, `||`, `;`, `&` and new lines.
// Quotes, `$(...)`, loops and `if` blocks stay whole. A heredoc body becomes a line count. Comments go away.

const OPEN = new Set(["for", "while", "until", "if", "case", "select"]);
const CLOSE = new Set(["done", "fi", "esac"]);

export function splitCommand(command: string): string[] {
	const parts: string[] = [];
	let current = "";
	let quote = "";
	let parens = 0;
	let blocks = 0;
	let commandStart = true;
	const heredocs: { delimiter: string; strip: boolean }[] = [];

	const push = (prefix = "") => {
		const text = current.replace(/\s+/g, " ").trim();
		if (text) parts.push(text);
		current = prefix;
		commandStart = true;
	};
	const topLevel = () => !quote && parens === 0 && blocks === 0;

	for (let index = 0; index < command.length; index++) {
		const char = command[index]!;
		const next = command[index + 1];
		if (quote) {
			current += char;
			if (char === "\\" && quote !== "'" && next !== undefined) current += command[++index];
			else if (char === quote) quote = "";
			continue;
		}
		if (char === "\\" && next === "\n") {
			current += " ";
			index++;
			continue;
		}
		if (char === "\\" && next !== undefined) {
			current += char + next;
			index++;
			commandStart = false;
			continue;
		}
		if (char === "'" || char === "\"" || char === "`") {
			quote = char;
			current += char;
			commandStart = false;
			continue;
		}
		if (char === "#" && /(^|\s)$/.test(current)) {
			while (index + 1 < command.length && command[index + 1] !== "\n") index++;
			continue;
		}
		if (char === "<" && next === "<" && command[index + 2] === "<") {
			// A here-string has no body.
			current += "<<<";
			index += 2;
			continue;
		}
		if (char === "<" && next === "<") {
			const match = /^<<(-?)\s*(['"]?)([\w.-]+)\2/.exec(command.slice(index));
			if (match) {
				heredocs.push({ delimiter: match[3]!, strip: match[1] === "-" });
				current += match[0];
				index += match[0].length - 1;
				continue;
			}
		}
		if (char === "\n") {
			let lines = 0;
			for (const heredoc of heredocs.splice(0)) {
				while (index < command.length) {
					const end = command.indexOf("\n", index + 1);
					const line = command.slice(index + 1, end < 0 ? command.length : end);
					index = end < 0 ? command.length : end;
					const bare = line.replace(/\r$/, "");
					if ((heredoc.strip ? bare.replace(/^\t+/, "") : bare) === heredoc.delimiter) break;
					lines++;
				}
			}
			if (lines) current += ` ⋯ ${lines} line${lines === 1 ? "" : "s"}`;
			if (topLevel()) push();
			else {
				// Inside a loop or block, a new line ends a command too. Show it as `;` where bash would need one.
				current = current.trimEnd();
				current += /(^|\s)(do|then|else)$|[{(|&;]$/.test(current) ? " " : "; ";
				commandStart = true;
			}
			continue;
		}
		if (char === "(") parens++;
		if (char === ")" && parens > 0) parens--;
		if (commandStart && /[a-z]/.test(char)) {
			const word = /^[a-z]+/.exec(command.slice(index))![0];
			const after = command[index + word.length];
			if (after === undefined || /[\s;&|)]/.test(after)) {
				if (OPEN.has(word)) blocks++;
				else if (CLOSE.has(word) && blocks > 0) blocks--;
			}
			commandStart = word === "do" || word === "then" || word === "else" || word === "elif";
			current += word;
			index += word.length - 1;
			continue;
		}
		if (topLevel()) {
			if ((char === "&" || char === "|") && next === char) {
				push(char === "|" ? "|| " : "");
				index++;
				continue;
			}
			if (char === ";" || (char === "&" && next !== ">" && !/[<>|]$/.test(current))) {
				push();
				continue;
			}
		}
		current += char;
		if (/[;&|({]/.test(char)) commandStart = true;
		else if (!/\s/.test(char)) commandStart = false;
	}
	push();
	return parts;
}

// After these words, the next word is a command too.
const LEADING = new Set(["if", "then", "do", "else", "elif", "while", "until", "!", "{", "time"]);
// After these words, the next word is not a command.
const NOT_LEADING = new Set(["for", "case", "select", "function", "done", "fi", "esac", "}"]);

/** The end of the shell word that starts at `start`. Quotes stay inside the word. */
function wordEnd(line: string, start: number): number {
	let index = start;
	while (index < line.length) {
		const char = line[index]!;
		if (char === "'" || char === "\"") {
			let close = index + 1;
			while (close < line.length && line[close] !== char) close += char === "\"" && line[close] === "\\" ? 2 : 1;
			index = close + 1;
		} else if (char === "\\") index += 2;
		else if (/[\s;&|()<>`]/.test(char) || (char === "$" && line[index + 1] === "(")) break;
		else index++;
	}
	return Math.min(index, line.length);
}

/** The start and end of each word in command position: after a separator, a pipe, `$(`, a keyword or assignments. */
export function programSpans(line: string): [number, number][] {
	const spans: [number, number][] = [];
	let command = true;
	// Inside NAME=value, a space ends the value and the next word is the command.
	let assignment = false;
	let quote = "";
	let backtick = false;
	const outer: { assignment: boolean; quote: string }[] = [];
	for (let index = 0; index < line.length; index++) {
		const char = line[index]!;
		const next = line[index + 1];
		if (quote === "'") {
			if (char === "'") quote = "";
			continue;
		}
		if (char === "\\") {
			index++;
			continue;
		}
		if (char === "$" && next === "(" && line[index + 2] === "(") {
			// Arithmetic holds no commands.
			const close = line.indexOf("))", index);
			index = close < 0 ? line.length : close + 1;
			continue;
		}
		if (char === "$" && next === "(") {
			outer.push({ assignment, quote });
			assignment = false;
			quote = "";
			command = true;
			index++;
			continue;
		}
		if (quote === "\"") {
			if (char === "\"") quote = "";
			continue;
		}
		if (/\s/.test(char)) {
			if (assignment) command = true;
			assignment = false;
			continue;
		}
		if (char === ")" && outer.length) {
			({ assignment, quote } = outer.pop()!);
			command = false;
			continue;
		}
		if (char === "`") {
			backtick = !backtick;
			command = backtick;
			continue;
		}
		if (char === "&" && (next === ">" || line[index - 1] === ">")) continue;
		if (/[;&|(]/.test(char)) {
			command = true;
			continue;
		}
		if (!command) {
			if (char === "'" || char === "\"") quote = char;
			continue;
		}
		const end = wordEnd(line, index);
		if (end === index) continue;
		const word = line.slice(index, end);
		if (/^[A-Za-z_]\w*=/.test(word)) {
			// Read the value as usual, so that `$(` in it finds its commands.
			assignment = true;
			command = false;
			index += word.indexOf("=");
			continue;
		}
		if (LEADING.has(word)) command = true;
		else if (NOT_LEADING.has(word)) command = false;
		else {
			spans.push([index, end]);
			command = false;
		}
		index = end - 1;
	}
	return spans;
}

/** The command parts to show. A first `cd` to the project folder adds nothing, so it goes away. */
export function commandLines(command: string, cwd: string): string[] {
	const parts = splitCommand(command);
	const cd = /^cd\s+(\S.*)$/.exec(parts[0] ?? "");
	if (cd) {
		const inside = folderInside(cd[1]!, cwd);
		if (inside === "") parts.shift();
		else if (inside) parts[0] = `cd ${inside}`;
	}
	return parts;
}

/** The folder relative to cwd: "" for cwd itself, undefined for a folder outside cwd or one that needs the shell. */
function folderInside(raw: string, cwd: string): string | undefined {
	const quoted = /^(["'])(.*)\1$/.exec(raw.trim());
	let path = quoted ? quoted[2]! : raw.trim().replace(/\\(.)/g, "$1");
	if (/[$`*?]/.test(path)) return undefined;
	path = path.replace(/^~(?=\/|$)/, homedir());
	// Git Bash writes C:\ as /c/.
	if (process.platform === "win32") path = path.replace(/^\/([a-zA-Z])(?=\/|$)/, "$1:");
	const inside = relative(cwd, resolve(cwd, path));
	if (inside.startsWith("..") || isAbsolute(inside)) return undefined;
	return inside.replaceAll("\\", "/");
}
