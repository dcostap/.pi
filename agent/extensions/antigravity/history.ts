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
// once, as a bounded handoff block in the next prompt.

export const PROVIDER = "antigravity";
const LINK_PREFIX = "agy:";

/** Default character budget for the body inside `<conversation_history>`. */
export const HANDOFF_CHARS = 320_000;
const TOOL_ARGS_CHARS = 1_200;
const RESULT_CHARS = 2_000;
const COMPACT_TOOL_ARGS_CHARS = 300;
const COMPACT_RESULT_CHARS = 300;
const COMPACT_ERROR_RESULT_CHARS = 600;
const CLIPPED_TEXT_CHARS = 6_000;
const PINNED_USER_CHARS = 12_000;
const RECENT_TOOL_TAIL = 8;

const COMPACTION_SUMMARY_PREFIX = "The conversation history before this point was compacted into the following summary:\n\n<summary>\n";
const BRANCH_SUMMARY_PREFIX = "The following is a summary of a branch that this conversation came back from:\n\n<summary>\n";
const SUMMARY_SUFFIX = "</summary>";

type Msg = any;

export type HandoffOptions = {
	maxChars?: number;
};

export type HandoffResult = {
	text: string;
	totalMessages: number;
	keptMessages: number;
	omittedMessages: number;
	keptSummaries: number;
	clippedProse: number;
	clippedSummaries: number;
	compactedTools: number;
};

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

function clip(text: string, limit: number): { text: string; clipped: boolean } {
	if (!Number.isFinite(limit) || text.length <= limit) return { text, clipped: false };
	const safeLimit = Math.max(0, Math.floor(limit));
	return { text: `${text.slice(0, safeLimit)}\n[… ${text.length - safeLimit} more characters]`, clipped: true };
}

function imageCount(content: unknown): number {
	return Array.isArray(content) ? content.filter((part: any) => part?.type === "image").length : 0;
}

type SummaryKind = "compactionSummary" | "branchSummary";

function summaryKindOf(message: Msg): SummaryKind | undefined {
	if (message?.role === "compactionSummary") return "compactionSummary";
	if (message?.role === "branchSummary") return "branchSummary";
	if (message?.role !== "user") return undefined;
	const text = textOf(message.content);
	if (!text.trimEnd().endsWith(SUMMARY_SUFFIX)) return undefined;
	if (text.startsWith(COMPACTION_SUMMARY_PREFIX)) return "compactionSummary";
	if (text.startsWith(BRANCH_SUMMARY_PREFIX)) return "branchSummary";
	return undefined;
}

function summaryTextOf(message: Msg): string {
	if (message?.role === "compactionSummary") return `${COMPACTION_SUMMARY_PREFIX}${String(message.summary ?? "")}\n${SUMMARY_SUFFIX}`;
	if (message?.role === "branchSummary") return `${BRANCH_SUMMARY_PREFIX}${String(message.summary ?? "")}${SUMMARY_SUFFIX}`;
	return textOf(message.content);
}

type RenderPolicy = {
	textLimit: number;
	pinnedUserLimit: number;
	summaryLimit: number;
	toolArgsLimit: number;
	resultLimit: number;
	errorResultLimit: number;
	/** Indices >= this threshold keep full tool caps when compacting older tools only. */
	fullToolTailFrom: number;
};

type RenderedItem = {
	text: string;
	proseClipped: boolean;
	summaryClipped: boolean;
	toolCompacted: boolean;
};

type Item = {
	message: Msg;
	summaryKind: SummaryKind | undefined;
	isUncertain: boolean;
	isFirstRequest: boolean;
};

function renderItem(item: Item, index: number, policy: RenderPolicy): RenderedItem {
	const { message, summaryKind, isUncertain, isFirstRequest } = item;
	const inFullToolTail = index >= policy.fullToolTailFrom;
	const toolArgsLimit = inFullToolTail ? TOOL_ARGS_CHARS : policy.toolArgsLimit;
	const resultLimit = inFullToolTail ? RESULT_CHARS : message.isError ? policy.errorResultLimit : policy.resultLimit;

	if (summaryKind) {
		const body = clip(summaryTextOf(message), policy.summaryLimit);
		return {
			text: `<session_summary>\n${body.text}\n</session_summary>`,
			proseClipped: false,
			summaryClipped: body.clipped,
			toolCompacted: false,
		};
	}

	switch (message.role) {
		case "user": {
			const images = imageCount(message.content);
			const limit = isFirstRequest ? policy.pinnedUserLimit : policy.textLimit;
			const body = clip(textOf(message.content), limit);
			const note = isUncertain ? "\n<note>This message reached you before, but its result is unknown. Do not act on it again unless the user asks.</note>" : "";
			return {
				text: `<user>\n${body.text}${images ? `\n[${images} image(s)]` : ""}\n</user>${note}`,
				proseClipped: body.clipped,
				summaryClipped: false,
				toolCompacted: false,
			};
		}
		case "assistant": {
			const parts: string[] = [];
			let proseClipped = false;
			let toolCompacted = false;
			for (const part of message.content ?? []) {
				if (part.type === "text" && part.text.trim()) {
					const body = clip(part.text, policy.textLimit);
					if (body.clipped) proseClipped = true;
					parts.push(`<assistant>\n${body.text}\n</assistant>`);
				} else if (part.type === "toolCall") {
					const rawArgs = JSON.stringify(part.arguments ?? {});
					const args = clip(rawArgs, toolArgsLimit);
					if (args.clipped && toolArgsLimit < TOOL_ARGS_CHARS) toolCompacted = true;
					parts.push(`<tool_call name="${part.name}">${args.text}</tool_call>`);
				}
			}
			if (message.stopReason === "aborted") parts.push("<note>This answer was stopped by the user.</note>");
			if (message.stopReason === "error") parts.push("<note>This answer failed. Check the result before repeating any action.</note>");
			return {
				text: parts.join("\n"),
				proseClipped,
				summaryClipped: false,
				toolCompacted,
			};
		}
		case "toolResult": {
			const images = imageCount(message.content);
			const body = clip(textOf(message.content), resultLimit);
			const toolCompacted = body.clipped && resultLimit < RESULT_CHARS;
			return {
				text: `<tool_result name="${message.toolName}"${message.isError ? ' error="true"' : ""}>\n${body.text}${images ? `\n[${images} image(s)]` : ""}\n</tool_result>`,
				proseClipped: false,
				summaryClipped: false,
				toolCompacted,
			};
		}
		default:
			return { text: "", proseClipped: false, summaryClipped: false, toolCompacted: false };
	}
}

function gapNote(count: number, atStart: boolean): string {
	return atStart ? `<note>${count} earlier message(s) left out for length.</note>` : `<note>${count} message(s) left out for length.</note>`;
}

function measureBody(rendered: readonly RenderedItem[], kept: ReadonlySet<number>): number {
	let total = 0;
	let segments = 0;
	let dropped = 0;
	let seenKept = false;
	const add = (len: number) => {
		if (segments > 0) total += 1;
		total += len;
		segments++;
	};
	for (let i = 0; i < rendered.length; i++) {
		if (kept.has(i)) {
			if (dropped > 0) {
				add(gapNote(dropped, !seenKept).length);
				dropped = 0;
			}
			add(rendered[i].text.length);
			seenKept = true;
		} else {
			dropped++;
		}
	}
	if (dropped > 0) add(gapNote(dropped, !seenKept).length);
	return total;
}

function formatBody(rendered: readonly RenderedItem[], kept: ReadonlySet<number>): string {
	const parts: string[] = [];
	let dropped = 0;
	let seenKept = false;
	for (let i = 0; i < rendered.length; i++) {
		if (kept.has(i)) {
			if (dropped > 0) {
				parts.push(gapNote(dropped, !seenKept));
				dropped = 0;
			}
			parts.push(rendered[i].text);
			seenKept = true;
		} else {
			dropped++;
		}
	}
	if (dropped > 0) parts.push(gapNote(dropped, !seenKept));
	return parts.join("\n");
}

function totalLength(rendered: readonly RenderedItem[]): number {
	if (rendered.length === 0) return 0;
	let sum = rendered.length - 1;
	for (const item of rendered) sum += item.text.length;
	return sum;
}

function shrinkSingleItem(item: Item, current: RenderedItem, index: number, policy: RenderPolicy, maxLen: number): RenderedItem {
	if (current.text.length <= maxLen) return current;
	const rawText = item.summaryKind ? summaryTextOf(item.message) : textOf(item.message.content);
	const wrapperOverhead = Math.max(0, current.text.length - rawText.length) + 40;
	const targetTextLimit = Math.max(0, maxLen - wrapperOverhead);
	if (item.summaryKind) {
		return renderItem(item, index, { ...policy, summaryLimit: targetTextLimit });
	}
	if (item.message.role === "user") {
		return renderItem(item, index, { ...policy, textLimit: targetTextLimit, pinnedUserLimit: targetTextLimit });
	}
	if (item.message.role === "toolResult") {
		return renderItem(item, index, { ...policy, fullToolTailFrom: Infinity, resultLimit: targetTextLimit, errorResultLimit: targetTextLimit });
	}
	// Assistant message: divide budget across text and tool-call parts.
	const parts = Array.isArray(item.message.content) ? item.message.content.filter((part: any) => (part.type === "text" && part.text.trim()) || part.type === "toolCall") : [];
	const perPart = Math.max(40, Math.floor(targetTextLimit / Math.max(1, parts.length)));
	return renderItem(item, index, {
		...policy,
		fullToolTailFrom: Infinity,
		textLimit: perPart,
		toolArgsLimit: Math.min(policy.toolArgsLimit, perPart),
	});
}

function wrapHandoff(body: string, fresh: boolean): string {
	const header = fresh
		? "Earlier conversation in this session, for context. You did not see it before. Continue from it."
		: "Messages in this session that you did not see (another model answered in between), for context:";
	return `${header}\n<conversation_history>\n${body}\n</conversation_history>`;
}

function summarizeResult(items: readonly Item[], rendered: readonly RenderedItem[], kept: ReadonlySet<number>, fresh: boolean): HandoffResult {
	let keptSummaries = 0;
	let clippedProse = 0;
	let clippedSummaries = 0;
	let compactedTools = 0;
	for (const index of kept) {
		if (items[index].summaryKind) keptSummaries++;
		if (rendered[index].proseClipped) clippedProse++;
		if (rendered[index].summaryClipped) clippedSummaries++;
		if (rendered[index].toolCompacted) compactedTools++;
	}
	const body = formatBody(rendered, kept);
	return {
		text: wrapHandoff(body, fresh),
		totalMessages: items.length,
		keptMessages: kept.size,
		omittedMessages: items.length - kept.size,
		keptSummaries,
		clippedProse,
		clippedSummaries,
		compactedTools,
	};
}

/**
 * Builds the bounded handoff block for `agy`, with progressive trimming:
 * 1. Keep all prose and summaries uncut if the history fits.
 * 2. Shrink older tool outputs (and then recent tool outputs) before touching prose.
 * 3. Clip long non-summary prose while keeping summaries uncut.
 * 4. Drop oldest unpinned messages, preserving summaries, crash-recovery notes,
 *    the first user request on uncompacted fresh handoffs, and the newest messages.
 */
export function buildHandoff(news: Msg[], fresh: boolean, uncertain: ReadonlySet<Msg> = new Set(), options?: HandoffOptions): HandoffResult {
	const rawMax = options?.maxChars;
	const maxChars = typeof rawMax === "number" && Number.isFinite(rawMax) && rawMax > 0 ? Math.floor(rawMax) : HANDOFF_CHARS;

	const stage0Policy: RenderPolicy = {
		textLimit: Infinity,
		pinnedUserLimit: Infinity,
		summaryLimit: Infinity,
		toolArgsLimit: TOOL_ARGS_CHARS,
		resultLimit: RESULT_CHARS,
		errorResultLimit: RESULT_CHARS,
		fullToolTailFrom: 0,
	};

	const rawItems: Item[] = [];
	let hasCompactionSummary = false;
	for (const message of news) {
		const summaryKind = summaryKindOf(message);
		if (summaryKind === "compactionSummary") hasCompactionSummary = true;
		const candidate: Item = { message, summaryKind, isUncertain: uncertain.has(message), isFirstRequest: false };
		if (renderItem(candidate, 0, stage0Policy).text) rawItems.push(candidate);
	}
	if (rawItems.length === 0) {
		return { text: "", totalMessages: 0, keptMessages: 0, omittedMessages: 0, keptSummaries: 0, clippedProse: 0, clippedSummaries: 0, compactedTools: 0 };
	}

	if (fresh && !hasCompactionSummary) {
		const firstUser = rawItems.find((item) => !item.summaryKind && item.message.role === "user");
		if (firstUser) firstUser.isFirstRequest = true;
	}

	const allKept = new Set<number>(rawItems.map((_, index) => index));
	const renderAll = (policy: RenderPolicy) => rawItems.map((item, index) => renderItem(item, index, policy));

	// Stage 0: Full prose and summaries, standard tool caps.
	let rendered = renderAll(stage0Policy);
	if (totalLength(rendered) <= maxChars) return summarizeResult(rawItems, rendered, allKept, fresh);

	// Stage 1a: Shrink older tool calls and results; keep recent tool tail and all prose intact.
	const tailStart = Math.max(0, rawItems.length - RECENT_TOOL_TAIL);
	const stage1aPolicy: RenderPolicy = {
		...stage0Policy,
		toolArgsLimit: COMPACT_TOOL_ARGS_CHARS,
		resultLimit: COMPACT_RESULT_CHARS,
		errorResultLimit: COMPACT_ERROR_RESULT_CHARS,
		fullToolTailFrom: tailStart,
	};
	if (tailStart > 0) {
		rendered = renderAll(stage1aPolicy);
		if (totalLength(rendered) <= maxChars) return summarizeResult(rawItems, rendered, allKept, fresh);
	}

	// Stage 1b: Shrink all tool calls and results; keep all prose and summaries intact.
	const stage1bPolicy: RenderPolicy = {
		...stage1aPolicy,
		fullToolTailFrom: rawItems.length,
	};
	rendered = renderAll(stage1bPolicy);
	if (totalLength(rendered) <= maxChars) return summarizeResult(rawItems, rendered, allKept, fresh);

	// Stage 2: Clip long non-summary prose; keep summaries uncut.
	const stage2Policy: RenderPolicy = {
		...stage1bPolicy,
		textLimit: Math.min(CLIPPED_TEXT_CHARS, Math.max(200, Math.floor(maxChars * 0.5))),
		pinnedUserLimit: Math.min(PINNED_USER_CHARS, Math.max(200, Math.floor(maxChars * 0.25))),
	};
	rendered = renderAll(stage2Policy);
	if (totalLength(rendered) <= maxChars) return summarizeResult(rawItems, rendered, allKept, fresh);

	// Stage 3: Protect pinned items and keep the newest unpinned suffix that fits.
	const pinned = new Set<number>();
	let firstRequestIndex = -1;
	for (let i = 0; i < rawItems.length; i++) {
		const item = rawItems[i];
		if (item.summaryKind || item.isUncertain || item.isFirstRequest) {
			pinned.add(i);
			if (item.isFirstRequest) firstRequestIndex = i;
		}
	}

	// If pinned items alone exceed maxChars, drop the non-summary first-request pin first.
	if (pinned.size > 0 && measureBody(rendered, pinned) > maxChars && firstRequestIndex >= 0 && !rawItems[firstRequestIndex].isUncertain) {
		pinned.delete(firstRequestIndex);
		rendered[firstRequestIndex] = renderItem({ ...rawItems[firstRequestIndex], isFirstRequest: false }, firstRequestIndex, stage2Policy);
	}

	// If summaries or crash-recovery notes still exceed maxChars, clip oversized pinned items cleanly.
	if (pinned.size > 0 && measureBody(rendered, pinned) > maxChars) {
		const pinnedList = [...pinned].sort((a, b) => a - b);
		const noteReserve = pinned.size < rawItems.length ? 60 : 0;
		const available = Math.max(120, maxChars - noteReserve - Math.max(0, pinnedList.length - 1));
		// Distribute budget: keep small pinned items as-is, split remaining space among oversized ones.
		const sortedBySize = [...pinnedList].sort((a, b) => rendered[a].text.length - rendered[b].text.length);
		let remainingBudget = available;
		let remainingCount = sortedBySize.length;
		for (const idx of sortedBySize) {
			const fairShare = Math.floor(remainingBudget / remainingCount);
			if (rendered[idx].text.length > fairShare) {
				rendered[idx] = shrinkSingleItem(rawItems[idx], rendered[idx], idx, stage2Policy, fairShare);
			}
			remainingBudget = Math.max(0, remainingBudget - rendered[idx].text.length);
			remainingCount--;
		}
	}

	const kept = new Set<number>(pinned);
	for (let i = rawItems.length - 1; i >= 0; i--) {
		if (kept.has(i)) continue;
		kept.add(i);
		if (measureBody(rendered, kept) > maxChars) {
			kept.delete(i);
			break;
		}
	}

	// Never return empty when history exists: keep at least the newest message (clipped if needed).
	if (kept.size === 0) {
		const last = rawItems.length - 1;
		const noteReserve = rawItems.length > 1 ? gapNote(rawItems.length - 1, true).length + 1 : 0;
		const limit = Math.max(80, maxChars - noteReserve);
		rendered[last] = shrinkSingleItem(rawItems[last], rendered[last], last, stage2Policy, limit);
		kept.add(last);
	}

	return summarizeResult(rawItems, rendered, kept, fresh);
}

/** The news as one block, bounded with progressive trimming. Empty when there is none. */
export function renderHandoff(news: Msg[], fresh: boolean, uncertain: ReadonlySet<Msg> = new Set(), options?: HandoffOptions): string {
	return buildHandoff(news, fresh, uncertain, options).text;
}

function plural(count: number, word: string): string {
	return count === 1 ? word : `${word}s`;
}

/** A short UI notice when a handoff dropped messages or clipped prose/summaries. */
export function handoffNotice(result: HandoffResult): { text: string; kind: "info" | "warning" } | undefined {
	if (result.totalMessages === 0) return undefined;
	if (result.clippedSummaries > 0) {
		if (result.omittedMessages > 0) {
			return {
				kind: "warning",
				text: `Antigravity: omitted ${result.omittedMessages} of ${result.totalMessages} earlier messages and clipped a long session summary for length. Use /compact-with-model to make a shorter summary.`,
			};
		}
		return {
			kind: "warning",
			text: "Antigravity: clipped a long session summary for length. Use /compact-with-model to make a shorter summary.",
		};
	}
	if (result.omittedMessages > 0) {
		if (result.keptSummaries > 0) {
			const other = result.keptMessages - result.keptSummaries;
			const keptPart = other > 0 ? `the session summary and ${other} ${plural(other, "message")}` : "the session summary";
			return {
				kind: "warning",
				text: `Antigravity: sent ${keptPart}; omitted ${result.omittedMessages} earlier ${plural(result.omittedMessages, "message")} for length. Use /compact-with-model to keep more context.`,
			};
		}
		return {
			kind: "warning",
			text: `Antigravity: sent ${result.keptMessages} of ${result.totalMessages} earlier messages; omitted ${result.omittedMessages} older ${plural(result.omittedMessages, "message")} for length. Use /compact-with-model to keep earlier context.`,
		};
	}
	if (result.clippedProse > 0) {
		return {
			kind: "info",
			text: `Antigravity: sent all ${result.totalMessages} earlier ${plural(result.totalMessages, "message")}; clipped ${result.clippedProse} long ${plural(result.clippedProse, "message")} for length.`,
		};
	}
	return undefined;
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
export function promptBlocks(history: Msg[], active: Msg[], fresh: boolean, uncertain: ReadonlySet<Msg> = new Set(), options?: HandoffOptions): Record<string, unknown>[] {
	const blocks: Record<string, unknown>[] = [];
	const handoff = renderHandoff(history, fresh, uncertain, options);
	if (handoff) blocks.push({ type: "text", text: handoff });
	for (const message of active) blocks.push(...userBlocks(message));
	return blocks;
}
