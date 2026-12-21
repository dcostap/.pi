import assert from "node:assert/strict";
import { test } from "bun:test";
import { CURSOR_MARKER, getKeybindings, TuiMainScreen, visibleWidth } from "@earendil-works/pi-tui";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import selectionEditor, { cleanPromptSuggestion, suggestionCacheMiss } from "../selection-editor";

function prompt() {
	const events: Record<string, Function> = {};
	selectionEditor({ on(key: string, handler: Function) { events[key] = handler; }, getCommands: () => [] } as any);
	const tui = new TuiMainScreen({ rows: 40, columns: 100, write() {}, showCursor() {}, hideCursor() {}, stop() {} } as any);
	let editor: any;
	events.session_start({}, { ui: {
		getEditorText: () => "",
		theme: { fg: (_: string, text: string) => `\x1b[36m${text}\x1b[39m` },
		setEditorComponent(factory: Function) { editor = factory(tui, { borderColor: (text: string) => text }, getKeybindings()); },
	} });
	editor.focused = true;
	return { editor, close() { events.session_shutdown(); tui.stop(); } };
}

test("audio paths light up in the editor without changing the draft, cursor or wrapping", () => {
	const { editor, close } = prompt();
	try {
		const path = '@"C:\\Users\\Dario Costa\\Documents\\demo clip.wav"';
		const draft = `Play ${path}, then @notes.MP3.`;
		editor.setText(draft);
		const rows = editor.render(100);
		assert.match(rows[0], /🎧 Audio/);
		assert.ok(rows[1].includes(`\x1b[36m${path}\x1b[39m`));
		assert.ok(rows[1].includes("\x1b[36m@notes.MP3\x1b[39m."));
		assert.equal(editor.getText(), draft);
		for (let n = 0; n < 21; n++) editor.handleInput("\x1b[D");
		const narrow = editor.render(24);
		assert.ok(narrow.every((row: string) => visibleWidth(row) <= 24));
		assert.equal(narrow.join("").split(CURSOR_MARKER).length, 2);
		assert.ok(narrow.slice(1, -1).filter((row: string) => row.includes("\x1b[36m")).length >= 2);
		editor.handleInput("\x01");
		assert.match(editor.render(100)[1], /\x1b\[7m/);
		assert.equal(editor.getText(), draft);
	} finally { close(); }
});

test("bad quotes and ordinary filenames do not look like attachments", () => {
	const { editor, close } = prompt();
	try {
		for (const text of ['"@C:\\Dario Costa\\demo.wav"', '@"demo.wav', 'plain.wav', '@demo.wav.bak', 'me@demo.wav', '@https://example.com/a.wav', '@"demo clip.mp4"']) {
			editor.setText(text);
			assert.doesNotMatch(editor.render(100).join(""), /🎬|🎧|\x1b\[36m/);
		}
	} finally { close(); }
});

test("the badge changes as the closing quote is typed and erased", () => {
	const { editor, close } = prompt();
	try {
		editor.setText("Check this:\n@'東京 demo.webm");
		assert.doesNotMatch(editor.render(80)[0], /WebM/);
		editor.handleInput("'");
		assert.match(editor.render(80)[0], /📎 WebM/);
		// Pi needs two text cells plus a cursor cell for a full-width character.
		for (let width = 3; width <= 40; width++) assert.equal(visibleWidth(editor.render(width)[0]), width);
		editor.handleInput("\x7f");
		assert.doesNotMatch(editor.render(80)[0], /WebM/);
	} finally { close(); }
});

test("a predicted prompt shows only in the empty editor and Tab, Right or Escape act on it", () => {
	const { editor, close } = prompt();
	try {
		editor.setPromptSuggestion("run the tests");
		const row = editor.render(40)[1];
		assert.ok(row.includes("\x1b[36mrun the tests\x1b[39m"));
		assert.equal(visibleWidth(row), 40);
		assert.equal(row.split(CURSOR_MARKER).length, 2);
		assert.ok(visibleWidth(editor.render(8)[1]) <= 8);

		editor.handleInput("x");
		assert.doesNotMatch(editor.render(40)[1], /run the tests/);
		editor.handleInput("\x7f");
		assert.match(editor.render(40)[1], /run the tests/);

		editor.handleInput("\t");
		assert.equal(editor.getText(), "run the tests");
		editor.setText("");
		assert.doesNotMatch(editor.render(40)[1], /run the tests/);

		editor.setPromptSuggestion("commit it");
		editor.handleInput("\x1b[C");
		assert.equal(editor.getText(), "commit it");

		editor.setText("");
		editor.setPromptSuggestion("push it");
		editor.handleInput("\x1b");
		assert.equal(editor.getText(), "");
		assert.doesNotMatch(editor.render(40)[1], /push it/);
	} finally { close(); }
});

test("empty, refusing or multi-line predictions are dropped", () => {
	assert.equal(cleanPromptSuggestion(' "run the tests" '), "run the tests");
	for (const reply of ["", " - ", "…", "Nothing.", "(none)", "fix it\nthen push", "x".repeat(301)]) {
		assert.equal(cleanPromptSuggestion(reply), null);
	}
});

test("after a run, the same model continues the last request with the instruction", async () => {
	const events: Record<string, Function> = {};
	const usage: unknown[] = [];
	selectionEditor({ on(key: string, handler: Function) { events[key] = handler; }, getCommands: () => [], appendUsage: (u: unknown) => usage.push(u) } as any);
	const tui = new TuiMainScreen({ rows: 40, columns: 100, write() {}, showCursor() {}, hideCursor() {}, stop() {} } as any);
	let editor: any;
	const calls: any[] = [];
	const notices: string[] = [];
	const agentDir = mkdtempSync(join(tmpdir(), "selection-editor-"));
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ notices: { cacheMisses: true } }));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	const model = { provider: "claude-bridge", id: "claude-opus-5-5", cost: { cacheRead: 0.5 } };
	const ctx = {
		hasUI: true,
		ui: {
			getEditorText: () => "",
			notify: (message: string, level: string) => notices.push(`${level}: ${message}`),
			theme: { fg: (_: string, text: string) => text },
			setEditorComponent(factory: Function) { editor = factory(tui, { borderColor: (text: string) => text }, getKeybindings()); },
		},
		sessionManager: { getSessionId: () => "live-session" },
		modelRegistry: {
			find: (provider: string, id: string) => provider === model.provider && id === model.id ? model : undefined,
			getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "key" }),
			complete: async (...args: any[]) => {
				calls.push(args);
				return { provider: model.provider, model: model.id, stopReason: "stop", usage: { input: 40_000, cacheRead: 0, cacheWrite: 0, cost: { input: 0.2, cacheRead: 0, cacheWrite: 0 } }, content: [{ type: "text", text: "commit it" }] };
			},
		},
	};
	try {
		events.session_start({}, ctx);
		const system = { role: "system", content: "", sections: { preamble: "p" }, timestamp: 1 };
		const user = { role: "user", content: [{ type: "text", text: "fix it" }], timestamp: 2 };
		const answer = { role: "assistant", provider: model.provider, model: model.id, thinkingLevel: "high", stopReason: "stop", usage: { input: 10, cacheRead: 39_000, cacheWrite: 900, cost: { input: 0, cacheRead: 0, cacheWrite: 0 } }, content: [{ type: "text", text: "done" }], timestamp: 3 };
		events.context_with_system({ messages: [system, user] }, ctx);
		events.agent_end({ messages: [user, answer] }, ctx);
		events.agent_settled({ aborted: false }, ctx);
		await new Promise((resolve) => setTimeout(resolve, 0));

		const [calledModel, context, options] = calls[0];
		assert.equal(calledModel, model);
		assert.deepEqual(context.messages.slice(0, 3), [system, user, answer]);
		assert.match(context.messages[3].content[0].text, /^Predict the human user's next message/);
		assert.equal(options.sessionId, "live-session");
		assert.equal(options.reasoning, "low", "the lowest level the model allows, whatever the turn used");
		assert.equal(options.cacheRetention, "none");
		assert.equal(usage.length, 1);
		assert.deepEqual(notices, ["warning: Cache miss in prompt suggestion: 40k tokens re-billed (~$0.18)"]);
		assert.match(editor.render(60)[1], /commit it/);

		events.before_agent_start({}, ctx);
		assert.doesNotMatch(editor.render(60)[1], /commit it/);
	} finally {
		events.session_shutdown();
		tui.stop();
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		rmSync(agentDir, { recursive: true, force: true });
	}
});

test("a suggestion that reads the turn's cache is no miss; one that pays for it again is", () => {
	const usage = (input: number, cacheRead: number, cacheWrite: number, inputCost = 0) => ({ usage: { input, cacheRead, cacheWrite, cost: { input: inputCost, cacheRead: cacheRead * 1e-7, cacheWrite: 0 } } });
	const answer = usage(10, 26_000, 800);
	assert.equal(suggestionCacheMiss(answer, usage(2, 26_800, 110), 0.1), null);
	assert.deepEqual(suggestionCacheMiss(answer, usage(26_900, 0, 0, 0.08), 0.1), { tokens: 26_810, cost: 26_810 * (0.08 / 26_900 - 1e-7) });
	assert.equal(suggestionCacheMiss(answer, usage(2_000, 24_800, 110, 0.006), 0.1), null, "Pi shows neither under 20k tokens nor under $0.10");
	assert.equal(suggestionCacheMiss(usage(30_000, 0, 0), usage(30_100, 0, 0), 0.1), null, "a provider without cache reports is no miss");
});
