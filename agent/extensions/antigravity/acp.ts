// One Agent Client Protocol connection to the real `agy acp` program: JSON-RPC 2.0,
// one message per line over its stdin and stdout. Adapted from Infinitary's
// acpConnection.ts. It speaks the framing only; the session logic lives in index.ts.

import { type ChildProcess, spawn } from "node:child_process";

export class AcpError extends Error {
	constructor(readonly code: number, message: string, readonly data?: unknown) {
		super(message);
		this.name = "AcpError";
	}
}

/** The protocol's code for a session that needs a sign-in first (ACP `auth_required`). */
export const ACP_AUTH_REQUIRED = -32000;

export type AcpRequestHandler = (method: string, params: any) => Promise<unknown>;

type Pending = { resolve: (value: any) => void; reject: (error: Error) => void };

export class AcpConnection {
	private readonly child: ChildProcess;
	private readonly pending = new Map<number, Pending>();
	private nextId = 1;
	private buffer = "";
	private paused = false;
	private readonly stderr: string[] = [];
	private exited = false;
	private readonly exitPromise: Promise<void>;
	onNotification: (method: string, params: any) => void = () => {};
	onExit: () => void = () => {};

	constructor(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, private readonly onRequest: AcpRequestHandler) {
		this.child = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
		this.exitPromise = new Promise<void>((resolve) => {
			const done = () => {
				if (this.exited) return;
				this.exited = true;
				const error = new Error(this.stoppedText());
				for (const waiting of this.pending.values()) waiting.reject(error);
				this.pending.clear();
				this.onExit();
				resolve();
			};
			this.child.once("exit", () => setTimeout(done, 100));
			this.child.once("error", (error) => {
				this.stderr.push(error.message);
				done();
			});
		});
		this.child.stdout?.setEncoding("utf8");
		this.child.stdout?.on("data", (chunk: string) => this.read(chunk));
		this.child.stderr?.setEncoding("utf8");
		this.child.stderr?.on("data", (chunk: string) => {
			for (const line of chunk.split("\n")) {
				if (!line.trim()) continue;
				this.stderr.push(line.trim());
				if (this.stderr.length > 20) this.stderr.shift();
			}
		});
		this.child.stdin?.on("error", () => {});
	}

	get alive(): boolean {
		return !this.exited;
	}

	request(method: string, params: unknown, waitMs?: number): Promise<any> {
		if (this.exited) return Promise.reject(new Error(this.stoppedText()));
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			const timer = waitMs === undefined ? undefined : setTimeout(() => {
				if (!this.pending.delete(id)) return;
				void this.close(500).then(() => reject(new Error(`Antigravity did not answer ${method} in ${Math.round(waitMs / 1000)}s.`)));
			}, waitMs);
			timer?.unref?.();
			this.pending.set(id, {
				resolve: (value) => { clearTimeout(timer); resolve(value); },
				reject: (error) => { clearTimeout(timer); reject(error); },
			});
			this.send({ jsonrpc: "2.0", id, method, params });
		});
	}

	notify(method: string, params: unknown): void {
		if (!this.exited) this.send({ jsonrpc: "2.0", method, params });
	}

	/** Ends the program: its input first, then a kill if it lingers. */
	async close(graceMs = 2_000): Promise<void> {
		if (this.exited) return;
		this.child.stdin?.end();
		const timer = setTimeout(() => { if (!this.exited) this.child.kill(); }, graceMs);
		await this.exitPromise;
		clearTimeout(timer);
	}

	/** Stops the program at once, for process exit. */
	kill(): void {
		if (!this.exited) this.child.kill();
	}

	stoppedText(): string {
		const tail = this.stderr.slice(-3).join(" ").trim();
		return tail ? `Antigravity stopped: ${tail}` : "Antigravity stopped.";
	}

	private send(message: Record<string, unknown>): void {
		this.child.stdin?.write(`${JSON.stringify(message)}\n`);
	}

	private read(chunk: string): void {
		this.buffer += chunk;
		if (this.paused) return;
		let newline = this.buffer.indexOf("\n");
		while (newline >= 0) {
			const line = this.buffer.slice(0, newline).trim();
			this.buffer = this.buffer.slice(newline + 1);
			if (line && this.dispatch(line)) {
				// A response settles a promise, and its callbacks run later. The lines after it
				// wait for them, so they see the state the response left (a prompt that ended).
				this.paused = true;
				setImmediate(() => {
					this.paused = false;
					this.read("");
				});
				return;
			}
			newline = this.buffer.indexOf("\n");
		}
	}

	/** Handles one line. Answers whether it was a response to one of our requests. */
	private dispatch(line: string): boolean {
		let message: any;
		try {
			message = JSON.parse(line);
		} catch {
			return false;
		}
		if (!message || typeof message !== "object" || message.jsonrpc !== "2.0") return false;
		const { id, method } = message;
		if (typeof method === "string") {
			if (id === undefined || id === null) {
				this.onNotification(method, message.params);
				return false;
			}
			void this.answer(id, method, message.params);
			return false;
		}
		if (typeof id !== "number") return false;
		const waiting = this.pending.get(id);
		if (!waiting) return false;
		this.pending.delete(id);
		if (message.error && typeof message.error === "object") {
			const { code, message: words, data } = message.error;
			waiting.reject(new AcpError(typeof code === "number" ? code : 0, typeof words === "string" ? words : "Antigravity refused the request.", data));
			return true;
		}
		waiting.resolve(message.result);
		return true;
	}

	private async answer(id: unknown, method: string, params: unknown): Promise<void> {
		try {
			const result = await this.onRequest(method, params);
			this.send({ jsonrpc: "2.0", id, result: result ?? null });
		} catch (caught) {
			this.send({ jsonrpc: "2.0", id, error: { code: -32601, message: caught instanceof Error ? caught.message : String(caught) } });
		}
	}
}
