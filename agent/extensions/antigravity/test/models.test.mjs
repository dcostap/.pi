// Unit tests for model resolution. Run: node --experimental-transform-types test/models.test.mjs

import assert from "node:assert/strict";
import { MODELS, offered, pickThinking, resolveModel } from "../models.ts";

const tests = {
	"pi shows only Neon and Hydrogen"() {
		assert.deepEqual(MODELS.map((model) => model.id), ["neon", "hydrogen"]);
	},
	"the newest version of the family wins, by number, not by text"() {
		assert.equal(resolveModel("hydrogen", ["gemini-4-hydrogen", "gemini-10-hydrogen", "gemini-9.5-hydrogen", "gemini-4-neon"]), "gemini-10-hydrogen");
		assert.equal(resolveModel("neon", ["gemini-4-neon", "gemini-4.1-neon"]), "gemini-4.1-neon");
	},
	"other families, suffixes and other vendors do not count"() {
		assert.equal(resolveModel("neon", ["gemini-5-neon-preview", "gemini-pro-orchestrator-neon", "claude-neon", "gemini-4-neon"]), "gemini-4-neon");
	},
	"no model of the family fails"() {
		assert.throws(() => resolveModel("hydrogen", ["gemini-4-neon"]), /offers no Gemini hydrogen model/);
	},
	"two names for the newest version fail"() {
		assert.throws(() => resolveModel("neon", ["gemini-5-neon", "gemini-5.0-neon", "gemini-4-neon"]), /more than one newest/);
	},
	"config options give their values"() {
		const options = [{ id: "model", options: [{ value: "a" }, { value: "b" }] }, { id: "thought_level", category: "thought_level", options: ["low"] }];
		assert.deepEqual(offered(options, "model"), ["a", "b"]);
		assert.deepEqual(offered(options, "thought_level"), ["low"]);
		assert.equal(offered(undefined, "model"), undefined);
	},
	"a thinking level agy does not offer becomes the nearest lower one, else the nearest higher one"() {
		assert.equal(pickThinking("xhigh", ["low", "medium", "high"]), "high");
		assert.equal(pickThinking("low", ["medium", "high"]), "medium");
		assert.equal(pickThinking("medium", ["low", "medium"]), "medium");
		assert.equal(pickThinking("high", undefined), "high");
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
