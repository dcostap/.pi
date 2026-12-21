// Moves real Pi sessions in a temporary profile. A fake model replaces the provider.
// This finds Pi changes that the mocks in move-session.test.ts cannot show.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const extension = (path) => fileURLToPath(new URL(path, import.meta.url));
const PI = process.env.PI_BIN ?? (process.platform === "win32" ? "C:\\Program Files\\pi\\pi.exe" : "pi");
const LIMIT = 90_000;

async function withPi(run, extraExtension) {
	const root = realpathSync.native(mkdtempSync(join(tmpdir(), "move-session-rpc-")));
	const [agentDir, oldDir, newDir] = ["agent", "old", "New dir"].map((name) => join(root, name));
	for (const dir of [agentDir, oldDir, newDir]) mkdirSync(dir);
	const extensions = [extension("../move-session.ts"), extension("../antigravity/test/fixtures/fake-model.ts")];
	if (extraExtension) {
		extensions.push(join(root, "extra.ts"));
		writeFileSync(extensions.at(-1), extraExtension);
	}
	const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir };
	delete env.PI_SUBAGENT_CURRENT_AGENT_ID;
	const child = spawn(PI, ["--mode", "rpc", "--no-extensions", ...extensions.flatMap((path) => ["-e", path]), "--model", "fake/echo"], { cwd: oldDir, env, windowsHide: true });
	const messages = [];
	let buffer = "", stderr = "", changed = () => {};
	child.stdout.setEncoding("utf8").on("data", (chunk) => {
		const lines = (buffer += chunk).split("\n");
		buffer = lines.pop();
		for (const line of lines) if (line.trim().startsWith("{")) messages.push(JSON.parse(line));
		changed();
	});
	child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
	const exited = new Promise((resolve) => child.once("exit", resolve));
	const waitFor = async (find) => {
		const deadline = Date.now() + LIMIT;
		for (;;) {
			const found = messages.find(find);
			if (found) return found;
			if (Date.now() > deadline || child.exitCode !== null) throw new Error(`Pi did not get there.\n${stderr.slice(-2000)}\n${JSON.stringify(messages).slice(-3000)}`);
			await new Promise((resolve) => { changed = resolve; setTimeout(resolve, 250); });
		}
	};
	let nextId = 0;
	const command = async (body) => {
		const id = `c${++nextId}`;
		child.stdin.write(`${JSON.stringify({ id, ...body })}\n`);
		return (await waitFor((message) => message.type === "response" && message.id === id)).data;
	};
	const said = (text) => waitFor((message) => message.type === "message_end" && JSON.stringify(message.message.content).includes(text));
	const sessionFiles = () => readdirSync(join(agentDir, "sessions"), { recursive: true }).filter((file) => file.endsWith(".jsonl"));
	try {
		await run({ command, said, sessionFiles, oldDir, newDir });
	} finally {
		child.kill();
		await exited;
		rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
	}
}

const call = (tool, args) => `FAKE_CALL ${tool} ${JSON.stringify(args)}`;

test("the agent continues in the target with the same session", { timeout: LIMIT }, () => withPi(async ({ command, said, sessionFiles, oldDir, newDir }) => {
	const before = await command({ type: "get_state" });
	const path = process.platform === "win32" ? `/${newDir[0].toLowerCase()}${newDir.slice(2).replaceAll("\\", "/").toLowerCase()}` : newDir;
	await command({ type: "prompt", message: call("move_session", { path }) });
	// Pi can run this queued message before the move. Its tool must not run in the old directory.
	await command({ type: "follow_up", message: call("write", { path: "marker.txt", content: "x" }) });
	await said("Your working directory is now");
	const after = await command({ type: "get_state" });
	assert.equal(after.sessionId, before.sessionId);
	assert.notEqual(after.sessionFile, before.sessionFile);
	const header = JSON.parse(readFileSync(after.sessionFile, "utf8").split("\n")[0]);
	assert.equal(header.cwd, newDir);
	assert.equal(header.parentSession, undefined);
	await command({ type: "prompt", message: call("write", { path: "after.txt", content: "x" }), streamingBehavior: "followUp" });
	await said("after.txt");
	for (let i = 0; i < 100 && !existsSync(join(newDir, "after.txt")); i++) await new Promise((resolve) => setTimeout(resolve, 100));
	assert.ok(existsSync(join(newDir, "after.txt")));
	assert.deepEqual(readdirSync(oldDir), []);
	for (let i = 0; i < 300 && sessionFiles().length > 1; i++) await new Promise((resolve) => setTimeout(resolve, 100));
	assert.equal(sessionFiles().length, 1);
}));

test("a cancelled move leaves one session file and the agent continues", { timeout: LIMIT }, () => withPi(async ({ command, said, sessionFiles, newDir }) => {
	const before = await command({ type: "get_state" });
	await command({ type: "prompt", message: call("move_session", { path: newDir }) });
	await said("The session did not move: the switch was cancelled");
	assert.equal((await command({ type: "get_state" })).sessionFile, before.sessionFile);
	assert.equal(sessionFiles().length, 1);
}, 'export default (pi) => pi.on("session_before_switch", () => ({ cancel: true }));'));
