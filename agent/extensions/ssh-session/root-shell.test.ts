import { expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import { RootShell } from "./root-shell.ts";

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
