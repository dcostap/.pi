// Unit tests for history handoff selection, trimming, and notices.
// Run: node --experimental-transform-types --no-warnings test/history.test.mjs

import assert from "node:assert/strict";
import { buildHandoff, HANDOFF_CHARS, handoffNotice, promptBlocks, renderHandoff } from "../history.ts";

const COMPACTION_PREFIX = "The conversation history before this point was compacted into the following summary:\n\n<summary>\n";
const BRANCH_PREFIX = "The following is a summary of a branch that this conversation came back from:\n\n<summary>\n";

const user = (text, extra = []) => ({ role: "user", content: [{ type: "text", text }, ...extra], timestamp: Date.now() });
const compaction = (summary) => user(`${COMPACTION_PREFIX}${summary}\n</summary>`);
const branchSummary = (summary) => user(`${BRANCH_PREFIX}${summary}</summary>`);
const assistant = (text, { calls = [], stopReason = "stop" } = {}) => ({
	role: "assistant",
	content: [
		...(text ? [{ type: "text", text }] : []),
		...calls.map((call, i) => ({ type: "toolCall", id: `c${i}`, name: call.name, arguments: call.arguments ?? {} })),
	],
	stopReason,
	timestamp: Date.now(),
});
const toolResult = (toolName, text, { isError = false, extra = [] } = {}) => ({
	role: "toolResult",
	toolName,
	isError,
	content: [{ type: "text", text }, ...extra],
	timestamp: Date.now(),
});

const tests = {
	"fits within default budget without clipping long user or assistant prose"() {
		const longUser = `REQ-START ${"u".repeat(15_000)} REQ-END`;
		const longAssistant = `ANS-START ${"a".repeat(15_000)} ANS-END`;
		const result = buildHandoff([user(longUser), assistant(longAssistant)], true);
		assert.equal(result.totalMessages, 2);
		assert.equal(result.keptMessages, 2);
		assert.equal(result.omittedMessages, 0);
		assert.equal(result.clippedProse, 0);
		assert.equal(result.clippedSummaries, 0);
		assert.ok(result.text.includes("REQ-START") && result.text.includes("REQ-END"));
		assert.ok(result.text.includes("ANS-START") && result.text.includes("ANS-END"));
		assert.equal(handoffNotice(result), undefined);
	},

	"caps large tool arguments and tool results while preserving tool names, error flags, and images"() {
		const messages = [
			user("check image", [{ type: "image", data: "abc", mimeType: "image/png" }]),
			assistant("writing file", { calls: [{ name: "write", arguments: { path: "a.ts", content: "x".repeat(50_000) } }] }),
			toolResult("bash", "e".repeat(10_000), { isError: true, extra: [{ type: "image", data: "def", mimeType: "image/png" }] }),
		];
		const result = buildHandoff(messages, true);
		assert.equal(result.omittedMessages, 0);
		assert.equal(result.clippedProse, 0);
		assert.match(result.text, /\[1 image\(s\)\][\s\S]*<\/user>/);
		assert.match(result.text, /<tool_call name="write">[\s\S]*more characters\]<\/tool_call>/);
		assert.match(result.text, /<tool_result name="bash" error="true">[\s\S]*more characters\][\s\S]*\[1 image\(s\)\]\n<\/tool_result>/);
		assert.ok(result.text.length < 10_000);
	},

	"shrinks older tool outputs before clipping any user or assistant prose"() {
		const messages = [];
		for (let i = 0; i < 12; i++) {
			messages.push(user(`USER-${i} ${"u".repeat(250)}`));
			messages.push(assistant(`ASST-${i} ${"a".repeat(250)}`, { calls: [{ name: "read", arguments: { path: `f${i}.ts`, extra: "p".repeat(1_000) } }] }));
			messages.push(toolResult("read", `TOOL-${i} ${"t".repeat(1_900)}`));
		}
		// Large enough for full prose + compacted tools, too small for full 2000-char tool results.
		const result = buildHandoff(messages, true, new Set(), { maxChars: 18_000 });
		assert.equal(result.omittedMessages, 0);
		assert.equal(result.clippedProse, 0);
		assert.ok(result.compactedTools > 0);
		assert.equal(handoffNotice(result), undefined);
		for (let i = 0; i < 12; i++) {
			assert.ok(result.text.includes(`USER-${i}`), `missing USER-${i}`);
			assert.ok(result.text.includes(`ASST-${i}`), `missing ASST-${i}`);
		}
	},

	"clips long prose before dropping messages, while leaving Pi compaction summaries uncut"() {
		const summaryText = `SUMMARY-START ${"s".repeat(3_000)} SUMMARY-END`;
		const messages = [
			compaction(summaryText),
			user(`LONG-USER-START ${"u".repeat(8_000)} LONG-USER-END`),
			assistant(`LONG-ASST-START ${"a".repeat(8_000)} LONG-ASST-END`),
		];
		const result = buildHandoff(messages, true, new Set(), { maxChars: 16_000 });
		assert.equal(result.omittedMessages, 0);
		assert.equal(result.keptSummaries, 1);
		assert.equal(result.clippedSummaries, 0);
		assert.equal(result.clippedProse, 2);
		assert.match(result.text, /<session_summary>[\s\S]*SUMMARY-START[\s\S]*SUMMARY-END[\s\S]*<\/session_summary>/);
		assert.ok(!result.text.includes("LONG-USER-END"));
		assert.ok(!result.text.includes("LONG-ASST-END"));
		const notice = handoffNotice(result);
		assert.equal(notice?.kind, "info");
		assert.match(notice?.text ?? "", /clipped 2 long messages/);
	},

	"preserves Pi compaction summary uncut and drops oldest unpinned messages when over budget"() {
		const summaryText = `CRITICAL-SUMMARY ${"s".repeat(1_200)} END-SUMMARY`;
		const messages = [compaction(summaryText)];
		for (let i = 0; i < 20; i++) {
			messages.push(user(`TURN-${i} ${"u".repeat(300)}`));
			messages.push(assistant(`REPLY-${i} ${"a".repeat(300)}`));
		}
		const result = buildHandoff(messages, true, new Set(), { maxChars: 4_000 });
		assert.equal(result.keptSummaries, 1);
		assert.equal(result.clippedSummaries, 0);
		assert.ok(result.omittedMessages > 0);
		assert.ok(result.text.includes("CRITICAL-SUMMARY") && result.text.includes("END-SUMMARY"));
		assert.ok(result.text.includes("REPLY-19"), "newest reply should survive");
		assert.ok(!result.text.includes("TURN-0"), "oldest unpinned turn should be dropped");
		assert.match(result.text, /<session_summary>[\s\S]*<\/session_summary>\n<note>\d+ message\(s\) left out for length\.<\/note>/);
		const notice = handoffNotice(result);
		assert.equal(notice?.kind, "warning");
		assert.match(notice?.text ?? "", /sent the session summary and \d+ messages; omitted \d+ earlier/);
		assert.match(notice?.text ?? "", /\/compact-with-model/);
	},

	"pins the first user request on uncompacted fresh handoffs without starving recent messages"() {
		const messages = [user(`ORIGINAL-GOAL ${"g".repeat(2_000)} GOAL-TAIL`)];
		for (let i = 1; i <= 20; i++) {
			messages.push(user(`STEP-${i} ${"u".repeat(250)}`));
			messages.push(assistant(`DONE-${i} ${"a".repeat(250)}`));
		}
		const result = buildHandoff(messages, true, new Set(), { maxChars: 3_000 });
		assert.ok(result.omittedMessages > 0);
		assert.ok(result.text.includes("ORIGINAL-GOAL"), "first user request should be pinned");
		assert.ok(result.text.includes("DONE-20"), "newest assistant message should still fit");
		assert.ok(!result.text.includes("STEP-1 "), "middle turn should be omitted");
		const notice = handoffNotice(result);
		assert.equal(notice?.kind, "warning");
		assert.match(notice?.text ?? "", /omitted \d+ older messages/);
	},

	"does not pin the first delta message on a resumed native conversation"() {
		const messages = [];
		for (let i = 0; i < 20; i++) {
			messages.push(user(`DELTA-${i} ${"u".repeat(300)}`));
			messages.push(assistant(`ANS-${i} ${"a".repeat(300)}`));
		}
		const result = buildHandoff(messages, false, new Set(), { maxChars: 2_000 });
		assert.ok(result.omittedMessages > 0);
		assert.ok(!result.text.includes("DELTA-0"), "first delta message should drop like any older message");
		assert.ok(result.text.includes("ANS-19"), "newest message should survive");
		assert.match(result.text, /<conversation_history>\n<note>\d+ earlier message\(s\) left out for length\.<\/note>/);
	},

	"pins both branchSummary and the first user request when no compaction summary exists"() {
		const messages = [
			user("ROOT-TASK build the feature"),
			assistant("ok starting"),
			branchSummary("BRANCH-DECISION keep zero dependencies"),
		];
		for (let i = 0; i < 15; i++) {
			messages.push(user(`MID-${i} ${"u".repeat(300)}`));
			messages.push(assistant(`RES-${i} ${"a".repeat(300)}`));
		}
		const result = buildHandoff(messages, true, new Set(), { maxChars: 2_500 });
		assert.equal(result.keptSummaries, 1);
		assert.ok(result.text.includes("ROOT-TASK"));
		assert.ok(result.text.includes("BRANCH-DECISION"));
		assert.ok(result.text.includes("RES-14"));
		assert.ok(!result.text.includes("MID-0"));
	},

	"preserves crash-recovery uncertain warnings and aborted/error notes under extreme pressure"() {
		const crashed = user(`DEPLOY-CMD ${"x".repeat(4_000)}`);
		const messages = [
			user("early"),
			crashed,
			assistant("partial", { stopReason: "aborted" }),
			assistant("", { stopReason: "error" }),
		];
		const result = buildHandoff(messages, true, new Set([crashed]), { maxChars: 900 });
		assert.match(result.text, /DEPLOY-CMD/);
		assert.match(result.text, /<note>This message reached you before, but its result is unknown\. Do not act on it again unless the user asks\.<\/note>/);
		assert.match(result.text, /This answer failed/);
	},

	"clips an oversized summary cleanly and warns instead of throwing or breaking XML tags"() {
		const hugeSummary = compaction(`HUGE-START ${"s".repeat(5_000)} HUGE-END`);
		const result = buildHandoff([hugeSummary, user("later"), assistant("reply")], true, new Set(), { maxChars: 800 });
		assert.equal(result.keptSummaries, 1);
		assert.equal(result.clippedSummaries, 1);
		assert.match(result.text, /<session_summary>\n[\s\S]*HUGE-START[\s\S]*more characters\]\n<\/session_summary>/);
		const notice = handoffNotice(result);
		assert.equal(notice?.kind, "warning");
		assert.match(notice?.text ?? "", /clipped a long session summary/);
		assert.match(notice?.text ?? "", /\/compact-with-model/);
	},

	"keeps at least the newest message when no pinned items exist and budget is tiny"() {
		const messages = [user(`old ${"o".repeat(120)}`), assistant("n".repeat(2_000))];
		const result = buildHandoff(messages, false, new Set(), { maxChars: 220 });
		assert.equal(result.keptMessages, 1);
		assert.equal(result.omittedMessages, 1);
		assert.match(result.text, /<assistant>[\s\S]*more characters\]\n<\/assistant>/);
	},

	"handles empty history, thinking-only messages, and invalid maxChars safely"() {
		const empty = buildHandoff([{ role: "assistant", content: [{ type: "thinking", thinking: "secret" }], stopReason: "stop" }], true, new Set(), { maxChars: -5 });
		assert.equal(empty.text, "");
		assert.equal(empty.totalMessages, 0);
		assert.equal(handoffNotice(empty), undefined);

		const normal = renderHandoff([user("hello")], true, new Set(), { maxChars: Number.NaN });
		assert.match(normal, /<user>\nhello\n<\/user>/);
		assert.equal(HANDOFF_CHARS, 320_000);

		const blocks = promptBlocks([user("prior")], [user("now")], true);
		assert.equal(blocks.length, 2);
		assert.match(String(blocks[0].text), /prior/);
		assert.equal(blocks[1].text, "now");
	},
};

let failed = 0;
for (const [name, test] of Object.entries(tests)) {
	try {
		await test();
		console.log(`ok   ${name}`);
	} catch (error) {
		failed++;
		console.log(`FAIL ${name}\n${error.stack}`);
	}
}
process.exitCode = failed ? 1 : 0;
