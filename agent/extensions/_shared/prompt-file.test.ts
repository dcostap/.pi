import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parsePromptFile } from "./prompt-file";

test("separates frontmatter from prompt text", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "pi-prompt-file-"));
	const file = path.join(dir, "prompt.md");
	const parse = (text: string) => { writeFileSync(file, text); return parsePromptFile(file); };
	try {
		expect(parse("\uFEFFfirst\r\nsecond\r\n")).toEqual({ content: "first\nsecond" });
		expect(parse('---\r\ndescription: x\r\nargument-hint: "<file> [note]"\r\n---\r\nReview $1\r\n')).toEqual({ content: "Review $1", argumentHint: "<file> [note]" });
		expect(parse("---\nargument-hint:\n---\ntext")).toEqual({ content: "text" });
		expect(parse("---\nnever closed")).toEqual({ content: "---\nnever closed" });
		expect(parsePromptFile(path.join(dir, "missing.md"))).toBeNull();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
