import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export type WaitInterruptReason = "steer" | "abort";

export type InterruptibleWait = {
	signal: AbortSignal;
	reason: () => WaitInterruptReason | undefined;
	dispose: () => void;
};

type WaitEntry = {
	controller: AbortController;
	reason?: WaitInterruptReason;
	removeOuterAbort: () => void;
};

export class WaitInterruptRegistry {
	private readonly entries = new Set<WaitEntry>();

	constructor(private readonly hasQueuedSteer: () => boolean = () => false) {}

	static forSession(pi: ExtensionAPI): WaitInterruptRegistry {
		// Pi exposes a combined queue check. Count user steers so follow-ups do not interrupt waits.
		let queuedSteers = 0;
		let hasPendingMessages = () => false;
		const waits = new WaitInterruptRegistry(() => queuedSteers > 0 && hasPendingMessages());
		pi.on("input", (event, ctx) => {
			hasPendingMessages = ctx.hasPendingMessages;
			if (!hasPendingMessages()) queuedSteers = 0;
			if (event.streamingBehavior === "steer") {
				queuedSteers++;
				waits.interruptForSteer();
			}
		});
		pi.on("message_start", ({ message }) => {
			if (message.role === "user" && queuedSteers > 0) queuedSteers--;
		});
		pi.on("agent_settled", () => { queuedSteers = 0; });
		// Anvil queues agent messages as custom messages, not user input.
		pi.events.on("anvil:agent-steer", () => waits.interruptForSteer());
		return waits;
	}

	begin(outerSignal?: AbortSignal): InterruptibleWait {
		const entry: WaitEntry = {
			controller: new AbortController(),
			removeOuterAbort: () => {},
		};
		const onAbort = () => {
			entry.reason = "abort";
			entry.controller.abort();
		};
		if (outerSignal) {
			if (outerSignal.aborted) onAbort();
			else {
				outerSignal.addEventListener("abort", onAbort, { once: true });
				entry.removeOuterAbort = () => outerSignal.removeEventListener("abort", onAbort);
			}
		}
		if (!entry.controller.signal.aborted && this.hasQueuedSteer()) {
			entry.reason = "steer";
			entry.controller.abort();
		}
		this.entries.add(entry);
		return {
			signal: entry.controller.signal,
			reason: () => entry.reason,
			dispose: () => {
				entry.removeOuterAbort();
				this.entries.delete(entry);
			},
		};
	}

	interruptForSteer(): void {
		for (const entry of this.entries) {
			entry.reason = "steer";
			entry.controller.abort();
		}
	}

	abortAll(): void {
		for (const entry of this.entries) {
			entry.reason = "abort";
			entry.controller.abort();
		}
		this.entries.clear();
	}
}
