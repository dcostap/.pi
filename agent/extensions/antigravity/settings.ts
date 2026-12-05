// The bridge runs `agy` with its own data folder, so `agy` would not see the person's
// own settings. Before each start, the bridge copies the few settings that decide how
// `agy` acts (permissions, terminal sandbox, files outside the workspace) from the
// person's `agy` config. Changes in the Antigravity app carry over, on any computer.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { writeAtomic } from "./atomic.ts";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const MIRRORED = ["permissionPreset", "autoExecutionPolicy", "nonWorkspaceFileAccessPolicy", "enableTerminalSandbox"];

export function userConfigPath(): string {
	return process.env.AGY_BRIDGE_USER_CONFIG ?? join(homedir(), ".gemini", "config", "config.json");
}

function readJson(path: string): any {
	// The Antigravity app may write a UTF-8 byte order mark.
	return JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
}

/** A settings failure, with the file and what the person can do about it. */
export class SettingsError extends Error {
	constructor(message: string, readonly hint: string) {
		super(message);
	}
}

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Copies the mirrored settings into `<geminiDir>/config/config.json`. Answers what changed. */
export function mirrorSettings(geminiDir: string, source = userConfigPath()): string[] {
	// No config (never made, or deleted to reset the app) means agy's defaults: the
	// copied keys go away. Any other read error stops the start.
	let from: any = {};
	try {
		from = readJson(source)?.userSettings ?? {};
	} catch (error: any) {
		if (error?.code !== "ENOENT") throw new SettingsError(`could not read your agy settings in ${source} (${reason(error)})`, "Fix that file in the Antigravity app or an editor, or delete it to use agy's defaults.");
	}
	const target = join(geminiDir, "config", "config.json");
	try {
		return writeMirror(target, from);
	} catch (error) {
		throw new SettingsError(`could not update the bridge's agy settings in ${target} (${reason(error)})`, "Check that pi can read and write that file.");
	}
}

function writeMirror(target: string, from: any): string[] {
	const config = existsSync(target) ? readJson(target) : {};
	const settings = (config.userSettings ??= {});
	const changed: string[] = [];
	for (const key of MIRRORED) {
		if (JSON.stringify(settings[key]) === JSON.stringify(from[key])) continue;
		if (from[key] === undefined) delete settings[key];
		else settings[key] = from[key];
		changed.push(key);
	}
	if (changed.length === 0) return [];
	mkdirSync(dirname(target), { recursive: true });
	writeAtomic(target, `${JSON.stringify(config, null, 2)}\n`);
	return changed;
}
