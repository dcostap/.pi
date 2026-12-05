// Test harness: runs pi in RPC mode with the bridge and the fake `agy`, in a temporary
// agent folder, so the tests use no real provider, no quota and none of the person's setup.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const EXTENSION = join(HERE, "..", "index.ts");
const FIXTURE = join(HERE, "fixtures", "fake-model.ts");
const FAKE_AGY = join(HERE, "fake-agy.mjs");
const PI = process.env.PI_BIN ?? (process.platform === "win32" ? "C:\\Program Files\\pi\\pi.exe" : "pi");

export const HYDROGEN = { provider: "antigravity", modelId: "gemini-4-hydrogen" };
export const ECHO = { provider: "fake", modelId: "echo" };

/** One test's world: folders, logs and the fake's script. */
export function world(name, rules, extra = {}) {
	const root = mkdtempSync(join(tmpdir(), `agy-test-${name}-`));
	const paths = {
		root,
		agentDir: join(root, "agent"),
		sessions: join(root, "sessions"),
		work: join(root, "work"),
		agyLog: join(root, "fake-agy.jsonl"),
		agyState: join(root, "agy-state"),
		script: join(root, "script.json"),
		modelLog: join(root, "fake-model.jsonl"),
		payloadLog: join(root, "payloads.jsonl"),
		bridgeLog: join(root, "bridge.log"),
	};
	for (const dir of [paths.agentDir, paths.sessions, paths.work]) mkdirSync(dir, { recursive: true });
	writeFileSync(paths.script, JSON.stringify({ rules, ...extra }));
	return paths;
}

export function env(paths, more = {}) {
	return {
		...process.env,
		PI_CODING_AGENT_DIR: paths.agentDir,
		AGY_BRIDGE_COMMAND: JSON.stringify([process.execPath, FAKE_AGY]),
		AGY_BRIDGE_GEMINI_DIR: join(paths.root, "gemini"),
		AGY_BRIDGE_TIPS_DIR: join(paths.root, "tips"),
		AGY_BRIDGE_LOG: paths.bridgeLog,
		AGY_BRIDGE_USER_CONFIG: join(paths.root, "user-config.json"),
		FAKE_AGY_LOG: paths.agyLog,
		FAKE_AGY_STATE: paths.agyState,
		FAKE_AGY_SCRIPT: paths.script,
		FAKE_MODEL_LOG: paths.modelLog,
		FAKE_PAYLOAD_LOG: paths.payloadLog,
		...more,
	};
}

export class Pi {
	constructor(paths, { session, model = HYDROGEN, thinking = "medium", args = [], envMore = {} } = {}) {
		this.events = [];
		this.waiters = [];
		this.pending = new Map();
		this.nextId = 1;
		this.stderr = "";
		const sessionArgs = session ? ["--session", session] : ["--session-dir", paths.sessions];
		this.child = spawn(
			PI,
			["--mode", "rpc", "--no-extensions", "-e", EXTENSION, "-e", FIXTURE, ...sessionArgs, "--model", `${model.provider}/${model.modelId}`, "--thinking", thinking, ...args],
			{ cwd: paths.work, env: env(paths, envMore), stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
		);
		let buffer = "";
		this.child.stdout.setEncoding("utf8");
		this.child.stdout.on("data", (chunk) => {
			buffer += chunk;
			let newline;
			while ((newline = buffer.indexOf("\n")) >= 0) {
				const line = buffer.slice(0, newline).trim();
				buffer = buffer.slice(newline + 1);
				if (line) this.onLine(line);
			}
		});
		this.child.stderr.setEncoding("utf8");
		this.child.stderr.on("data", (chunk) => (this.stderr += chunk));
		this.exited = new Promise((resolve) => this.child.once("exit", resolve));
	}

	onLine(line) {
		let message;
		try {
			message = JSON.parse(line);
		} catch {
			return;
		}
		if (message.type === "response" && this.pending.has(message.id)) {
			this.pending.get(message.id)(message);
			this.pending.delete(message.id);
			return;
		}
		this.events.push(message);
		for (const waiter of [...this.waiters]) waiter();
	}

	command(body, timeoutMs = 30_000) {
		const id = `c${this.nextId++}`;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`no response to ${body.type} in ${timeoutMs}ms\n${this.stderr.slice(-2000)}`)), timeoutMs);
			this.pending.set(id, (message) => {
				clearTimeout(timer);
				resolve(message);
			});
			this.child.stdin.write(`${JSON.stringify({ id, ...body })}\n`);
		});
	}

	/** Waits for an event after index `from` that matches. */
	waitEvent(match, { from = 0, timeoutMs = 30_000 } = {}) {
		return new Promise((resolve, reject) => {
			const check = () => {
				for (let i = from; i < this.events.length; i++) {
					if (match(this.events[i])) {
						this.waiters = this.waiters.filter((waiter) => waiter !== check);
						clearTimeout(timer);
						resolve(this.events[i]);
						return true;
					}
				}
				return false;
			};
			const timer = setTimeout(() => {
				this.waiters = this.waiters.filter((waiter) => waiter !== check);
				reject(new Error(`event not seen in ${timeoutMs}ms; last events: ${this.events.slice(-5).map((event) => event.type).join(", ")}\n${this.stderr.slice(-2000)}`));
			}, timeoutMs);
			if (!check()) this.waiters.push(check);
		});
	}

	/** Sends a prompt and waits until pi settles. */
	async prompt(message, { timeoutMs = 30_000 } = {}) {
		const from = this.events.length;
		const response = await this.command({ type: "prompt", message });
		if (!response.success) throw new Error(`prompt refused: ${JSON.stringify(response)}`);
		if (response.data?.disposition === "handled") return;
		await this.waitEvent((event) => event.type === "agent_settled", { from, timeoutMs });
	}

	async messages() {
		return (await this.command({ type: "get_messages" })).data.messages;
	}

	async state() {
		return (await this.command({ type: "get_state" })).data;
	}

	async close() {
		this.child.stdin.end();
		const timer = setTimeout(() => this.child.kill(), 5_000);
		await this.exited;
		clearTimeout(timer);
	}

	kill() {
		this.child.kill("SIGKILL");
		return this.exited;
	}
}

export function readJsonl(file) {
	if (!existsSync(file)) return [];
	return readFileSync(file, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
}

/** The fake `agy` messages it received, by method. */
export function agyReceived(paths, method) {
	return readJsonl(paths.agyLog).filter((entry) => entry.event === "recv" && (!method || entry.params && entry.method === method));
}

export function promptTexts(entry) {
	return (entry.params.prompt ?? []).filter((block) => block.type === "text").map((block) => block.text);
}

export function textOf(content) {
	if (typeof content === "string") return content;
	return (content ?? []).filter((part) => part.type === "text").map((part) => part.text).join("\n");
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitFor(check, timeoutMs = 10_000, what = "condition") {
	const end = Date.now() + timeoutMs;
	while (Date.now() < end) {
		const value = await check();
		if (value) return value;
		await sleep(50);
	}
	throw new Error(`timed out waiting for ${what}`);
}
