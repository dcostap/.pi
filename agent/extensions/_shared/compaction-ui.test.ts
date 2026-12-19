import assert from "node:assert/strict";
import { spyOn, test } from "bun:test";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { getMarkdownTheme, initTheme, InteractiveMode, SessionManager } from "@earendil-works/pi-coding-agent";
import { Container } from "@earendil-works/pi-tui";
import compactionUi from "../compaction-ui.ts";

initTheme("dark", false);

// Exercise Pi's actual indicator, session storage, and summary components without a terminal or provider.
test("spinner times compaction and replays each saved duration, including summaries no longer rendered", async () => {
	const handlers = new Map<string, any>();
	const on = (name: string, handler: any) => handlers.set(name, handler);
	const pi = { on, events: { on } } as any;
	compactionUi(pi);
	const manager = SessionManager.inMemory();
	const mode = Object.create(InteractiveMode.prototype);
	Object.defineProperties(mode, {
		session: { value: { model: { provider: "test", id: "chat" }, thinkingLevel: "high" } },
		sessionManager: { value: manager },
		settingsManager: { value: { getShowTerminalProgress: () => false, getShowCacheMissNotices: () => true, getNotices: () => ({ compactionCosts: true }) } },
	});
	Object.assign(mode, {
		isInitialized: true, ui: { requestRender() {} }, footer: { invalidate() {} },
		programStatus: { handleEvent() {} }, editor: {}, defaultEditor: {}, options: {},
		chatContainer: new Container(), statusContainer: new Container(), setEditorWorkingStatusIndicator: () => false,
		getMarkdownThemeWithSettings: getMarkdownTheme, getMarkdownTransformers: () => [],
	});
	const render = (component: Container) => Bun.stripANSI(component.render(150).join("\n"));
	const start = async () => {
		await mode.handleEvent({ type: "compaction_start", reason: "manual" });
		mode.activeStatusIndicator.stop();
	};
	const draw = (id?: string) => {
		mode.chatContainer.clear();
		mode.addMessageToChat({ role: "compactionSummary", summary: "Summary", tokensBefore: 100 }, { messageId: id });
		return render(mode.chatContainer);
	};
	const clock = spyOn(performance, "now").mockReturnValue(1000);
	try {
		await start();
		assert.match(render(mode.statusContainer), /test\/chat \(high\)\.\.\. 0s/);
		handlers.get("compaction:model")({ model: { provider: "test", id: "summary" }, thinkingLevel: "low" });
		const stream = createAssistantMessageEventStream();
		const watching = handlers.get("compaction:stream")(stream);
		stream.push({ type: "text_delta", delta: "abcdef" } as any);
		stream.push({ type: "thinking_delta", delta: "ghi" } as any);
		const message = { role: "assistant", timestamp: Date.now() } as any;
		stream.push({ type: "done", message } as any);
		assert.equal(await stream.result(), message);
		await watching;
		clock.mockReturnValue(64_000);
		mode.activeStatusIndicator.updateDisplay();
		assert.match(render(mode.statusContainer), /test\/summary \(low\)\.\.\. 1m 3s · ↓~3 .*to cancel/);
		const kept = manager.appendCustomEntry("kept");
		const usage = { input: 20, output: 4, cacheRead: 50, cacheWrite: 0, cost: { total: 0 } } as any;
		const first = manager.appendCompaction("Summary", kept, 100, { readFiles: ["a"] }, true, usage);
		handlers.get("session_compact")();
		assert.deepEqual((manager.getEntry(first) as any).details, { readFiles: ["a"], durationMs: 63_000 });
		assert.match(draw(), /Compaction #1 1m 3s · ↓4/);
		mode.addCompactionCostNotice({ kind: "compaction", usage });
		assert.match(render(mode.chatContainer), /24 tokens billed \+ 50 cache reads/);

		await start();
		clock.mockReturnValue(80_000);
		handlers.get("session_compact_failed")();
		compactionUi(pi); // Extension reload must not double-patch the UI.
		await start();
		assert.doesNotMatch(render(mode.statusContainer), /↓|test\/summary/);
		clock.mockReturnValue(88_000);
		const second = manager.appendCompaction("Summary", manager.appendCustomEntry("new"), 100);
		handlers.get("session_compact")();
		assert.match(draw(second), /Compaction #2 8s · Earlier: #1 1m 3s/);
		assert.match(draw(first), /Compaction #1 1m 3s · ↓4/);
		assert.doesNotMatch(draw(first), /#2/);
	} finally {
		mode.activeStatusIndicator?.dispose();
		handlers.get("session_shutdown")();
		clock.mockRestore();
	}
});
