// What `agy` gets from pi besides the prompt: a short appended guide and pi's tools.
//
// `agy` keeps its own system prompt and its own file, search and terminal tools. pi's
// base prompt (its preamble, tool list, rules and documentation pointers) never goes to
// `agy`. The guide carries only the parts that are the person's own setup: context files,
// skills, the working directory, extension sections and `--append-system-prompt` text,
// through `agy`'s supported prompt extension (`_meta.antigravity.systemPrompt.append`).

import type { McpTool } from "./mcp.ts";

export const ACTION_TOOL = "agy_action";
export const AWAIT_TOOL = "await_result";

/**
 * The sections pi writes itself. Everything else in the system message comes from the
 * person's setup: context files, skills, extensions and `--append-system-prompt` text.
 * `agy` gets the working folder from the ACP session, so `cwd` is not needed either.
 * test/bridge.test.mjs starts a bare pi and fails when pi writes a section not listed here.
 */
const PI_OWN_SECTIONS = new Set(["preamble", "tools", "rules", "docs", "model", "cwd"]);

/** Tools `agy` has natively. Exporting them too would give the model two of each. */
const NATIVE_OVERLAP = new Set(["read", "write", "edit", "apply_patch", "bash", "ls", "find", "grep", ACTION_TOOL]);

const DESCRIPTION_CHARS = 1_200;

const BRIDGE_NOTE = `<host_tools>
Tools from the MCP server "pi" (named mcp_pi_*) belong to the host of this session and run under its rules. Use your built-in file, search and terminal tools for work in the workspace.
A host tool that runs long answers "still running" with a call_id. Then call mcp_pi_${AWAIT_TOOL} with that call_id, and repeat while it is still running. Never run the original call again.
</host_tools>`;

export function composeGuide(systemMessage: any): string {
	// The message's `content` is pi's base prompt by definition: never sent. The person's
	// own text (context files, skills, `--append-system-prompt`) comes in named sections.
	const parts: string[] = [];
	for (const [name, text] of Object.entries(systemMessage?.sections ?? {})) {
		if (PI_OWN_SECTIONS.has(name) || typeof text !== "string" || !text.trim()) continue;
		parts.push(text.trim());
	}
	parts.push(BRIDGE_NOTE);
	return parts.join("\n\n");
}

export function exportTools(tools: readonly any[]): McpTool[] {
	const exported: McpTool[] = [];
	for (const tool of tools) {
		if (!tool?.name || NATIVE_OVERLAP.has(tool.name)) continue;
		const description = String(tool.description ?? "");
		exported.push({
			name: tool.name,
			description: description.length > DESCRIPTION_CHARS ? `${description.slice(0, DESCRIPTION_CHARS)}…` : description,
			inputSchema: tool.parameters ?? { type: "object", properties: {} },
		});
	}
	exported.push({
		name: AWAIT_TOOL,
		description: "Wait for a host tool call that answered \"still running\". Pass its call_id. Answers its result, or \"still running\" again.",
		inputSchema: { type: "object", properties: { call_id: { type: "string" } }, required: ["call_id"] },
	});
	return exported;
}
