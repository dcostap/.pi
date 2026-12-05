// What `agy` has seen of a pi session, and what to tell it about the rest.
//
// Every assistant message this provider writes carries
// `responseId: "agy:<conversation id>:<token>"`, with a new token per message. The bridge
// keeps the token of the newest message of each native conversation (its tip). The last
// such message on the current branch links the pi session to the native conversation,
// but only when it is the tip: after a rewind, a fork or a reload onto an older branch,
// the native conversation holds answers this branch does not have, so a new conversation
// starts and gets this branch's history instead.
// Messages after the link are news to `agy` (another model answered). Those go to `agy`
// once, as a capped handoff block in the next prompt.

export const PROVIDER = "antigravity";
const LINK_PREFIX = "agy:";
const HANDOFF_CHARS = 80_000;
const RESULT_CHARS = 1_500;
const TEXT_CHARS = 6_000;

type Msg = any;

export function linkId(conversationId: string, token: string): string {
	return `${LINK_PREFIX}${conversationId}:${token}`;
}

function linkOf(message: Msg): { conversationId: string; token: string } | undefined {
	if (message?.role !== "assistant" || message.provider !== PROVIDER) return undefined;
	const match = typeof message.responseId === "string" ? /^agy:([^:]+):([^:]+)$/.exec(message.responseId) : null;
	return match ? { conversationId: match[1], token: match[2] } : undefined;
}

export type Link = {
	/** The native conversation of the branch's last Antigravity message, if any. */
	conversationId?: string;
	/** That message's token. The link holds only when it is the conversation's tip. */
	token?: string;
	/** Index in `messages` of the last message `agy` saw; -1 when it saw none of them. */
	seenThrough: number;
};

/**
 * The link for a new turn. `messages` is pi's context without system messages. After a
 * compaction that removed every linked message, there is no link: the next turn starts a
 * new conversation from the compacted context, as the compaction intends.
 */
export function findLink(messages: Msg[]): Link {
	for (let i = messages.length - 1; i >= 0; i--) {
		const link = linkOf(messages[i]);
		if (link) return { ...link, seenThrough: i };
	}
	return { seenThrough: -1 };
}

export function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part: any) => part?.type === "text" && typeof part.text === "string")
		.map((part: any) => part.text)
		.join("\n");
}

function clip(text: string, limit: number): string {
	return text.length <= limit ? text : `${text.slice(0, limit)}\n[… ${text.length - limit} more characters]`;
}

function imageCount(content: unknown): number {
	return Array.isArray(content) ? content.filter((part: any) => part?.type === "image").length : 0;
}

function renderOne(message: Msg, uncertain: ReadonlySet<Msg>): string {
	switch (message.role) {
		case "user": {
			const images = imageCount(message.content);
			const note = uncertain.has(message) ? "\n<note>This message reached you before, but its result is unknown. Do not act on it again unless the user asks.</note>" : "";
			return `<user>\n${clip(textOf(message.content), TEXT_CHARS)}${images ? `\n[${images} image(s)]` : ""}\n</user>${note}`;
		}
		case "assistant": {
			const parts: string[] = [];
			for (const part of message.content ?? []) {
				if (part.type === "text" && part.text.trim()) parts.push(`<assistant>\n${clip(part.text, TEXT_CHARS)}\n</assistant>`);
				else if (part.type === "toolCall") parts.push(`<tool_call name="${part.name}">${clip(JSON.stringify(part.arguments ?? {}), 800)}</tool_call>`);
			}
			if (message.stopReason === "aborted") parts.push("<note>This answer was stopped by the user.</note>");
			if (message.stopReason === "error") parts.push("<note>This answer failed. Check the result before repeating any action.</note>");
			return parts.join("\n");
		}
		case "toolResult":
			return `<tool_result name="${message.toolName}"${message.isError ? ' error="true"' : ""}>\n${clip(textOf(message.content), RESULT_CHARS)}\n</tool_result>`;
		default:
			return "";
	}
}

/** The news as one block, newest kept when it is too long. Empty when there is none. */
export function renderHandoff(news: Msg[], fresh: boolean, uncertain: ReadonlySet<Msg> = new Set()): string {
	const rendered = news.map((message) => renderOne(message, uncertain)).filter(Boolean);
	if (rendered.length === 0) return "";
	const kept: string[] = [];
	let size = 0;
	for (let i = rendered.length - 1; i >= 0; i--) {
		if (size + rendered[i].length > HANDOFF_CHARS && kept.length > 0) {
			kept.unshift(`<note>${i + 1} earlier message(s) left out for length.</note>`);
			break;
		}
		kept.unshift(rendered[i]);
		size += rendered[i].length;
	}
	const header = fresh
		? "Earlier conversation in this session, for context. You did not see it before. Continue from it."
		: "Messages in this session that you did not see (another model answered in between), for context:";
	return `${header}\n<conversation_history>\n${kept.join("\n")}\n</conversation_history>`;
}

/** The ACP prompt blocks of one user message. */
export function userBlocks(message: Msg): Record<string, unknown>[] {
	if (typeof message.content === "string") return [{ type: "text", text: message.content }];
	return (message.content ?? []).map((part: any) =>
		part.type === "image" ? { type: "image", data: part.data, mimeType: part.mimeType } : { type: "text", text: part.text ?? "" },
	);
}

/**
 * The prompt for a new turn: `history` goes in as one handoff block, `active` (the new
 * user messages, never empty) as themselves. `uncertain` marks history messages that
 * reached `agy` before with an unknown result.
 */
export function promptBlocks(history: Msg[], active: Msg[], fresh: boolean, uncertain: ReadonlySet<Msg> = new Set()): Record<string, unknown>[] {
	const blocks: Record<string, unknown>[] = [];
	const handoff = renderHandoff(history, fresh, uncertain);
	if (handoff) blocks.push({ type: "text", text: handoff });
	for (const message of active) blocks.push(...userBlocks(message));
	return blocks;
}
