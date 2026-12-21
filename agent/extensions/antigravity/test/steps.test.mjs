// Unit tests for the step list widget. Run: node --experimental-transform-types test/steps.test.mjs

import assert from "node:assert/strict";
import { registerSteps } from "../steps.ts";

const call = (steps) => ({ type: "toolCall", id: "x", name: "agy_action", arguments: { tool: "update_steps", title: "Run update_steps", kind: "other", input: { steps } } });
const message = (...content) => ({ role: "assistant", content });
const theme = { fg: (_color, text) => text, bold: (text) => text };

function setup(branch = []) {
	const handlers = {};
	const statuses = [];
	let widget;
	registerSteps({ on: (name, fn) => { handlers[name] = fn; }, events: { emit: (_name, event) => statuses.push(event.status) } });
	const ctx = {
		hasUI: true,
		model: { provider: "antigravity", id: "gemini-4-neon" },
		sessionManager: { getBranch: () => branch.map((message) => ({ type: "message", message })) },
		ui: { setWidget: (_key, factory) => { widget = factory?.(undefined, theme); } },
	};
	return {
		handlers, ctx, statuses,
		lines: () => widget?.render(80).map((line) => line.trimEnd()),
		end: (m) => handlers.message_end({ message: m }, ctx),
	};
}

const tests = {
	"the newest list shows until every step is done"() {
		const s = setup();
		s.handlers.session_start({}, s.ctx);
		assert.equal(s.lines(), undefined);
		assert.deepEqual(s.statuses, []);
		s.end(message(call([{ status: "done", title: "Read" }, { status: "in_progress", title: "Edit" }, { status: "pending", title: "Test" }])));
		assert.deepEqual(s.lines(), [" Steps 1/3", "   ✓ Read", "   ▶ Edit", "   ○ Test"]);
		assert.deepEqual(s.statuses.at(-1), { completed: 1, total: 3, current: { id: "2", text: "Edit" } });
		s.end(message({ type: "text", text: "no steps here" }));
		assert.equal(s.lines()?.length, 4);
		s.end(message(call([{ status: "done", title: "Read" }, { status: "done", title: "Edit" }, { status: "done", title: "Test" }])));
		assert.equal(s.lines(), undefined);
		assert.equal(s.statuses.at(-1), undefined);
	},
	"a session start or tree move reads the branch"() {
		const branch = [message(call([{ status: "pending", title: "Old" }])), message(call([{ status: "in_progress", title: "New" }]))];
		const s = setup(branch);
		s.handlers.session_start({}, s.ctx);
		assert.deepEqual(s.lines(), [" Steps 0/1", "   ▶ New"]);
		branch.pop();
		s.handlers.session_tree({}, s.ctx);
		assert.deepEqual(s.lines(), [" Steps 0/1", "   ○ Old"]);
	},
	"switching providers clears Gemini progress and switching back restores it"() {
		const steps = message(call([{ status: "in_progress", title: "Edit" }]));
		const s = setup([steps]);
		const neon = s.ctx.model;
		s.handlers.session_start({}, s.ctx);
		assert.deepEqual(s.lines(), [" Steps 0/1", "   ▶ Edit"]);
		s.ctx.model = { provider: "openai-codex", id: "gpt-6.3-astra" };
		s.handlers.model_select({ model: s.ctx.model }, s.ctx);
		assert.equal(s.lines(), undefined);
		assert.equal(s.statuses.at(-1), undefined);
		s.end(steps); // A final message from the old turn can arrive after the switch.
		assert.equal(s.lines(), undefined);
		s.ctx.model = neon;
		s.handlers.model_select({ model: neon }, s.ctx);
		assert.deepEqual(s.lines(), [" Steps 0/1", "   ▶ Edit"]);
		assert.equal(s.statuses.at(-1).current.text, "Edit");
	},
	"resume and tree navigation on another provider ignore Gemini steps"() {
		const s = setup([message(call([{ status: "pending", title: "Old" }]))]);
		s.ctx.model = { provider: "openai-codex", id: "gpt-6.3-astra" };
		s.handlers.session_start({ reason: "resume" }, s.ctx);
		s.handlers.session_tree({}, s.ctx);
		assert.equal(s.lines(), undefined);
		assert.deepEqual(s.statuses, []);
	},
	"a long list folds its first done steps"() {
		const s = setup();
		const steps = Array.from({ length: 10 }, (_, i) => ({ status: i < 5 ? "done" : i === 5 ? "in_progress" : "pending", title: `S${i + 1}` }));
		s.end(message(call(steps)));
		assert.deepEqual(s.lines(), [" Steps 5/10", "   ✓ 3 done", "   ✓ S4", "   ✓ S5", "   ▶ S6", "   ○ S7", "   ○ S8", "   ○ S9", "   ○ S10"]);
	},
};

let failed = 0;
for (const [name, test] of Object.entries(tests)) {
	try {
		test();
		console.log(`ok   ${name}`);
	} catch (error) {
		failed++;
		console.log(`FAIL ${name}\n${error.stack}`);
	}
}
process.exitCode = failed ? 1 : 0;
