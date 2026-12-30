const MESSAGE_UPDATE_PREFIX = "{\"type\":\"message_update\",";
const TOOL_UPDATE_PREFIX = "{\"type\":\"tool_execution_update\",";

const UNUSED_MESSAGE_DELTAS = [
	"\"assistantMessageEvent\":{\"type\":\"thinking_delta\"",
	"\"assistantMessageEvent\":{\"type\":\"text_delta\"",
	"\"assistantMessageEvent\":{\"type\":\"toolcall_delta\"",
] as const;

/**
 * Identify high-volume RPC events that managed subagents do not consume.
 *
 * This deliberately matches only Pi's canonical JSON.stringify output. Any
 * protocol shape or property-order change falls back to normal JSON parsing.
 */
export function isUnusedRpcStreamEvent(line: string): boolean {
	if (line.startsWith(TOOL_UPDATE_PREFIX)) return true;
	if (!line.startsWith(MESSAGE_UPDATE_PREFIX)) return false;
	return UNUSED_MESSAGE_DELTAS.some((marker) => line.includes(marker));
}

const TEXT_DELTA = "\"assistantMessageEvent\":{\"type\":\"text_delta\"";
const DELTA_KEY = "\"delta\":";

/**
 * The new text of a `text_delta` line, without parsing the rest of it. A quote inside a JSON string has a backslash,
 * so the key matches only as a key. Another shape gives undefined, and the text shows when its message ends.
 */
export function streamedText(line: string): string | undefined {
	if (!line.startsWith(MESSAGE_UPDATE_PREFIX) || !line.includes(TEXT_DELTA)) return undefined;
	const at = line.indexOf(DELTA_KEY, line.indexOf(TEXT_DELTA));
	if (at < 0 || !line.endsWith("}}")) return undefined;
	try {
		const text = JSON.parse(line.slice(at + DELTA_KEY.length, -2));
		return typeof text === "string" ? text : undefined;
	} catch {
		return undefined;
	}
}
