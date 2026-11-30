import { describe, expect, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { WaitInterruptRegistry } from "../_shared/wait-interrupt.ts";

function session() {
	const handlers = new Map<string, (...args: any[]) => void>();
	const registry = WaitInterruptRegistry.forSession({
		on: (name: string, fn: (...args: any[]) => void) => handlers.set(name, fn),
		events: { on() {} },
	} as unknown as ExtensionAPI);
	let pending = 0;
	const ctx = { hasPendingMessages: () => pending > 0 };
	return {
		registry,
		queue(streamingBehavior: "steer" | "followUp") {
			handlers.get("input")!({ streamingBehavior }, ctx);
			pending++;
		},
		deliver() {
			pending--;
			handlers.get("message_start")!({ message: { role: "user" } }, ctx);
		},
		clear() { pending = 0; },
	};
}

describe("background wait interruption", () => {
	test("interrupts every wait that starts before queued steering is delivered", () => {
		const s = session();
		s.queue("steer");
		s.queue("steer");
		s.queue("followUp");
		const first = s.registry.begin();
		const second = s.registry.begin();
		expect(first.signal.aborted).toBe(true);
		expect(first.reason()).toBe("steer");
		expect(second.reason()).toBe("steer");
		first.dispose();
		second.dispose();

		s.deliver();
		const next = s.registry.begin();
		expect(next.reason()).toBe("steer");
		next.dispose();

		s.deliver();
		const afterSteering = s.registry.begin();
		expect(afterSteering.signal.aborted).toBe(false);
		afterSteering.dispose();
	});

	test("ignores steering removed from the queue", () => {
		const s = session();
		s.queue("steer");
		s.clear();
		const afterClear = s.registry.begin();
		expect(afterClear.signal.aborted).toBe(false);
		s.queue("followUp");
		const afterFollowUp = s.registry.begin();
		expect(afterFollowUp.signal.aborted).toBe(false);
		afterClear.dispose();
		afterFollowUp.dispose();
	});

	test("interrupts every active wait for steering", () => {
		const registry = new WaitInterruptRegistry();
		const first = registry.begin();
		const second = registry.begin();

		registry.interruptForSteer();

		expect(first.signal.aborted).toBe(true);
		expect(second.signal.aborted).toBe(true);
		expect(first.reason()).toBe("steer");
		first.dispose();
		second.dispose();
	});

	test("preserves ordinary agent cancellation", () => {
		const registry = new WaitInterruptRegistry();
		const controller = new AbortController();
		const wait = registry.begin(controller.signal);

		controller.abort();

		expect(wait.signal.aborted).toBe(true);
		expect(wait.reason()).toBe("abort");
		wait.dispose();
	});
});
