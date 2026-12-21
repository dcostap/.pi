import { readFileSync } from "node:fs";

function unquoteYamlScalar(value: string): string {
	const trimmed = value.trim();
	const quoted = trimmed.match(/^(["'])(.*)\1$/);
	return quoted ? quoted[2]! : trimmed;
}

/** Read a prompt template and separate its frontmatter from its text. */
export function parsePromptFile(filePath: string): { content: string; argumentHint?: string } | null {
	try {
		const raw = readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
		const lines = raw.split(/\r?\n/);
		const end = lines[0]?.trim() === "---" ? lines.findIndex((line, index) => index > 0 && line.trim() === "---") : -1;
		if (end === -1) return { content: lines.join("\n").trim() };

		const hint = lines.slice(1, end).map((line) => line.match(/^argument-hint\s*:\s*(.*)$/i)?.[1]).find((value) => value !== undefined);
		const argumentHint = hint && unquoteYamlScalar(hint);
		return { content: lines.slice(end + 1).join("\n").trim(), ...(argumentHint && { argumentHint }) };
	} catch {
		return null;
	}
}
