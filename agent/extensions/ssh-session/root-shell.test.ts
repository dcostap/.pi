import { expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import { buildRootCommand } from "./protocol.ts";
import { RootShell } from "./root-shell.ts";

test("a command that reads stdin cannot consume its status or the next command", () => {
	const first = buildRootCommand("if read -r line; then echo unexpected-input; fi\nexit 17", "/", "BEGIN1", "END1");
	const second = buildRootCommand("printf '%s' second", "/", "BEGIN2", "END2");
	const result = Bun.spawnSync(["sh", "-s"], {
		cwd: import.meta.dir, stdin: Buffer.from(first + second + "exit\n"), timeout: 60_000,
	});
	expect(result.exitCode).toBe(0);
	expect(result.stdout.toString()).toBe("BEGIN1\n\nEND1:17\nBEGIN2\nsecond\nEND2:0\n");
	// Each command starts a login shell. Under Git Bash that can take several seconds.
}, 60_000);

test("a packet boundary cannot split a character", async () => {
	const channel = Object.assign(new EventEmitter(), {
		stderr: new EventEmitter(),
		write(input: string) {
			const begin = input.match(/__PI_SSH_BEGIN_\w+__/)![0];
			const end = input.match(/__PI_SSH_END_\w+__/)![0];
			for (const byte of Buffer.from(`${begin}\r\ncafé → ✓\r\n${end}:0\r\n`)) channel.emit("data", Buffer.from([byte]));
		},
	});
	const shell: RootShell = Reflect.construct(RootShell as any, [channel]);
	expect((await shell.execute("x", "/")).output.text.trim()).toBe("café → ✓");
});

test("a packet boundary cannot end a multi-digit exit code", async () => {
	const channel = Object.assign(new EventEmitter(), {
		stderr: new EventEmitter(),
		write(input: string) {
			const begin = input.match(/__PI_SSH_BEGIN_\w+__/)![0];
			const end = input.match(/__PI_SSH_END_\w+__/)![0];
			channel.emit("data", Buffer.from(`${begin}\r\n\r\n${end}:1`));
			channel.emit("data", Buffer.from("27\r\n# "));
		},
	});
	const shell: RootShell = Reflect.construct(RootShell as any, [channel]);
	const result = await shell.execute("exit 127", "/");
	expect(result.exitCode).toBe(127);
});

for (const reason of ["aborted", "timed out"]) {
	test(`rejects a ${reason} command without a remote acknowledgement`, async () => {
		const channel = Object.assign(new EventEmitter(), {
			stderr: new EventEmitter(), writable: true, write: mock(() => true), close: mock(() => {}),
		});
		// Inject an already authorized channel. It never sends output or close events.
		const shell: RootShell = Reflect.construct(RootShell as any, [channel]);
		const controller = new AbortController();
		const active = shell.execute("sleep 100", "/", {
			signal: controller.signal, timeoutMs: reason === "aborted" ? 3000 : 10,
		});
		const queued = shell.execute("id", "/");
		await Promise.resolve();
		expect(channel.write).toHaveBeenCalledTimes(1);
		if (reason === "aborted") controller.abort();
		await expect(active).rejects.toThrow(reason);
		await expect(queued).rejects.toThrow("not available");
		expect(channel.close).toHaveBeenCalledTimes(1);
	});
}
