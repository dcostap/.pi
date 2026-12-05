// Unit tests for copying the person's agy settings. Run: node --experimental-transform-types test/settings.test.mjs

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mirrorSettings } from "../settings.ts";

const root = mkdtempSync(join(tmpdir(), "agy-settings-"));
const source = join(root, "user.json");
const gemini = join(root, "gemini");
const target = join(gemini, "config", "config.json");
const read = () => JSON.parse(readFileSync(target, "utf8"));

const tests = {
	"no user config leaves the bridge folder alone"() {
		assert.deepEqual(mirrorSettings(gemini, join(root, "missing.json")), []);
	},
	"the four settings are copied, with a byte order mark, and nothing else"() {
		writeFileSync(source, `\uFEFF${JSON.stringify({ userSettings: { permissionPreset: "AGENT_PERMISSION_PRESET_TURBO", autoExecutionPolicy: "EAGER", nonWorkspaceFileAccessPolicy: "ALLOW", enableTerminalSandbox: false, fontSize: 16, globalPermissionGrants: { allow: ["x"] } }, plugins: { swarm: { enabled: true } } })}`);
		mkdirSync(join(gemini, "config"), { recursive: true });
		writeFileSync(target, JSON.stringify({ plugins: { other: { enabled: false } } }));
		assert.equal(mirrorSettings(gemini, source).length, 4);
		assert.deepEqual(read(), {
			plugins: { other: { enabled: false } },
			userSettings: { permissionPreset: "AGENT_PERMISSION_PRESET_TURBO", autoExecutionPolicy: "EAGER", nonWorkspaceFileAccessPolicy: "ALLOW", enableTerminalSandbox: false },
		});
	},
	"an unchanged config is not written again"() {
		const before = statSync(target).mtimeMs;
		assert.deepEqual(mirrorSettings(gemini, source), []);
		assert.equal(statSync(target).mtimeMs, before);
	},
	"a setting removed in the app returns to agy's default"() {
		writeFileSync(source, JSON.stringify({ userSettings: { permissionPreset: "AGENT_PERMISSION_PRESET_TURBO" } }));
		assert.deepEqual(mirrorSettings(gemini, source).sort(), ["autoExecutionPolicy", "enableTerminalSandbox", "nonWorkspaceFileAccessPolicy"]);
		assert.deepEqual(read().userSettings, { permissionPreset: "AGENT_PERMISSION_PRESET_TURBO" });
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
