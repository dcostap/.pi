// Unit tests for copying the person's agy settings. Run: node --experimental-transform-types test/settings.test.mjs

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mirrorSettings } from "../settings.ts";

const root = mkdtempSync(join(tmpdir(), "agy-settings-"));
const source = join(root, "user.json");
const gemini = join(root, "gemini");
const target = join(gemini, "config", "config.json");
const read = () => JSON.parse(readFileSync(target, "utf8"));

const tests = {
	"no user config and no bridge config writes nothing"() {
		assert.deepEqual(mirrorSettings(gemini, join(root, "missing.json")), []);
		assert.equal(existsSync(target), false);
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
	"a deleted user config returns the copied settings to agy's defaults"() {
		assert.deepEqual(mirrorSettings(gemini, join(root, "missing.json")).length, 4);
		assert.deepEqual(read(), { plugins: { other: { enabled: false } }, userSettings: {} });
		// Copy again for the next test.
		assert.equal(mirrorSettings(gemini, source).length, 4);
	},
	"an unreadable user config is reported, not taken as a reset"() {
		writeFileSync(join(root, "broken.json"), "{ not json");
		assert.throws(() => mirrorSettings(gemini, join(root, "broken.json")), (error) => /could not read your agy settings/.test(error.message) && /delete it/.test(error.hint));
		assert.equal(read().userSettings.permissionPreset, "AGENT_PERMISSION_PRESET_TURBO");
	},
	"a bridge file that cannot be written names that file and does not suggest deleting the app settings"() {
		const blocked = join(root, "blocked");
		mkdirSync(join(blocked, "config", "config.json"), { recursive: true });
		const error = (() => {
			try {
				mirrorSettings(blocked, source);
			} catch (caught) {
				return caught;
			}
		})();
		assert.match(error.message, /could not update the bridge's agy settings in .*blocked/);
		assert.doesNotMatch(error.hint, /delete/i);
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
