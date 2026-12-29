import { existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { getCapabilities, hyperlink } from "@earendil-works/pi-tui";

export function linkUrl(label: string, url: string): string {
	return getCapabilities().hyperlinks ? hyperlink(label, url) : label;
}

/** Use the full path as the target, even when the label is shortened. */
export function linkFile(label: string, path: string, cwd: string): string {
	if (!getCapabilities().hyperlinks) return label;
	const absolutePath = isAbsolute(path) ? path : resolve(cwd, path);
	return hyperlink(label, pathToFileURL(absolutePath).href);
}

/** Link only known local paths. Do not infer paths from command output. */
export function linkFilePaths(text: string, paths: readonly string[], cwd: string): string {
	const unique = [...new Set(paths.filter(Boolean))].sort((a, b) => b.length - a.length);
	if (!getCapabilities().hyperlinks || unique.length === 0) return text;
	const pattern = unique.map((path) => path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
	return text.replace(new RegExp(pattern, "g"), (path) => linkFile(path, path, cwd));
}

const FENCE = /^[\s>]*(?:(?:[-*+]|\d+[.)])\s+)*(`{3,}|~{3,})(.*)$/;
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s/;
// Links, HTML and web addresses match first, so the paths in them stay as they are.
const INLINE = /!?\[(?:[^[\]]|\[[^\]]*\])*\]\([^)]*\)|<[^>]*>|[a-z][\w+.-]+:\/\/\S+|(`+)(.+?)\1(?!`)|[^\s`<>"'|*[\]()]+/gi;
const LOCATION = /^(.+?)(?::(\d+)(?:-(\d+)|:\d+)?|#L(\d+)(?:-L(\d+))?)?$/;

/** The file URL of an existing path, with its line or range, or undefined. */
function existingFileUrl(text: string, cwd: string): string | undefined {
	const [, path, colonLine, colonEnd, hashLine, hashEnd] = LOCATION.exec(text) ?? [];
	// A plain word can also name a folder. A network path can block Pi while Windows looks for the server.
	if (!path || !/[\p{L}\p{N}]/u.test(path) || !/[\\/]|\.\w+$/.test(path) || /^[\\/]{2}/.test(path)) return undefined;
	const absolutePath = resolve(cwd, path);
	if (!existsSync(absolutePath)) return undefined;
	const line = colonLine ?? hashLine;
	const end = colonEnd ?? hashEnd;
	const url = pathToFileURL(absolutePath).href.replaceAll("(", "%28").replaceAll(")", "%29");
	return url + (line ? `#L${line}` : "") + (line && end ? `-L${end}` : "");
}

/** Turn the existing paths in Markdown prose and inline code into Markdown links. Code blocks do not change. */
export function linkMarkdownPaths(markdown: string, cwd: string): string {
	let fence: string | undefined;
	let indentedCode = false;
	let afterBlank = true;
	return markdown.split("\n").map((line) => {
		const [, marker, rest] = FENCE.exec(line) ?? [];
		if (fence) {
			if (marker?.startsWith(fence) && !rest.trim()) fence = undefined;
			return line;
		}
		if (marker && !(marker[0] === "`" && rest.includes("`"))) {
			fence = marker;
			return line;
		}
		const blank = !line.trim();
		if (!blank) indentedCode = /^(?: {4}|\t)/.test(line) && (indentedCode || afterBlank) && !LIST_ITEM.test(line);
		afterBlank = blank;
		if (blank || indentedCode || /^\s*\[[^\]]+\]:/.test(line)) return line;
		return line.replace(INLINE, (match, ticks?: string, code?: string) => {
			if (ticks) {
				const url = existingFileUrl(code!.trim(), cwd);
				return url ? `[${match}](${url})` : match;
			}
			if (/^!?\[|^<|^[a-z][\w+.-]+:\/\//i.test(match)) return match;
			const path = match.replace(/[.,;:!?]+$/, "");
			const url = existingFileUrl(path, cwd);
			return url ? `[${path}](${url})${match.slice(path.length)}` : match;
		});
	}).join("\n");
}
