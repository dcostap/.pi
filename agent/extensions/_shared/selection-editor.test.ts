import assert from "node:assert/strict";
import { test } from "bun:test";
import { CURSOR_MARKER, getKeybindings, TuiMainScreen, visibleWidth } from "@earendil-works/pi-tui";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import selectionEditor, { cleanPromptSuggestion, extendsPrompt, suggestionCacheMiss } from "../selection-editor";

function prompt() {
	const events: Record<string, Function> = {};
	selectionEditor({ on(key: string, handler: Function) { events[key] = handler; }, getCommands: () => [], registerCommand() {}, events: { on() {} } } as any);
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
	for (const reply of ["", " - ", "…", "Nothing.", "(none)", "fix it\nthen push", "x".repeat(301), "!echo hi", '" !!echo hi"', "/reload", "a\x1b[2Jb", "a\u009bb", "a\u202eb", "a\u2028b"]) {
		assert.equal(cleanPromptSuggestion(reply), null);
	}
});

function usage(input: number, cacheRead: number, cacheWrite: number, inputCost = 0) {
	return { input, cacheRead, cacheWrite, output: 0, totalTokens: input + cacheRead + cacheWrite, cost: { input: inputCost, output: 0, cacheRead: cacheRead * 1e-7, cacheWrite: 0, total: inputCost + cacheRead * 1e-7 } };
}

const claude = { provider: "claude-bridge", id: "claude-opus-5-5", cost: { cacheRead: 0.5 } };
const codex = {
	provider: "openai-codex", api: "openai-codex-responses", id: "gpt-6.3-astra", name: "Offline", baseUrl: "https://example.invalid",
	cost: { input: 8, cacheRead: 0.4, cacheWrite: 10, output: 40 }, maxTokens: 8192, contextWindow: 200000, input: ["text"], reasoning: true,
	thinkingLevelMap: { off: null, minimal: null, low: null, medium: "medium", high: "high" }, compat: { supportsMidConvoEffort: true },
};

function setup(model: any = claude) {
	const events: Record<string, Function> = {};
	const entries: any[] = [];
	const settings = { notices: { cacheMisses: true }, images: { blockImages: false } };
	selectionEditor({
		on(key: string, handler: Function) { events[key] = handler; }, getCommands: () => [], getSettings: () => settings,
		appendUsage: (u: any) => entries.push({ type: "usage", ...u }),
		registerCommand(name: string, command: any) { events[name] = command.handler; },
		events: { on(key: string, handler: Function) { events[key] = handler; } },
	} as any);
	const tui = new TuiMainScreen({ rows: 40, columns: 100, write() {}, showCursor() {}, hideCursor() {}, stop() {} } as any);
	let editor: any;
	const calls: any[] = [];
	const notices: string[] = [];
	const reply = { provider: model.provider, model: model.id, stopReason: "stop", usage: usage(40_000, 0, 0, 0.2), content: [{ type: "text", text: "commit it" }] };
	const ctx = {
		hasUI: true,
		ui: {
			getEditorText: () => "",
			notify: (message: string, level: string) => notices.push(`${level}: ${message}`),
			theme: { fg: (_: string, text: string) => text },
			setEditorComponent(factory: Function) { editor = factory(tui, { borderColor: (text: string) => text }, getKeybindings()); },
		},
		sessionManager: { getSessionId: () => "live-session", getEntries: () => entries },
		modelRegistry: {
			find: (provider: string, id: string) => provider === model.provider && id === model.id ? model : undefined,
			streamSimple: (...args: any[]): any => {
				calls.push(args);
				return { result: async () => reply };
			},
		},
	};
	events.session_start({}, ctx);
	const system = { role: "system", content: "", sections: { preamble: "p" }, timestamp: 1 };
	const user = { role: "user", content: [{ type: "text", text: "fix it" }], timestamp: 2 };
	const answer = { role: "assistant", provider: model.provider, api: model.api, model: model.id, thinkingLevel: "high", providerThinkingLevel: "high", stopReason: "stop", usage: usage(10, 39_000, 900), content: [{ type: "text", text: "done" }], timestamp: 3 };
	const messages: any[] = [system, user];
	const run = (payload?: unknown) => {
		events.context_with_system({ messages }, ctx);
		if (payload) events.before_provider_request({ payload }, ctx);
		events.agent_end({ messages: [user, answer] }, ctx);
		events.agent_settled({ aborted: false }, ctx);
	};
	return { run, events, ctx, answer, messages, reply, calls, entries, notices, settings, editor, close() { events.session_shutdown(); tui.stop(); } };
}

test("the bridge only gets its checkpoint anchor and instruction; miss usage is durable", async () => {
	const { run, events, ctx, answer, calls, entries, notices, editor, close } = setup();
	try {
		run();
		await new Promise((resolve) => setTimeout(resolve, 0));

		const [calledModel, context, options] = calls[0];
		assert.equal(calledModel, claude);
		assert.deepEqual(context.messages.slice(0, -1), [answer]);
		assert.match(context.messages.at(-1).content[0].text, /^Predict the human user's next message/);
		assert.equal(options.sessionId, "live-session");
		assert.equal(options.reasoning, "low", "the lowest level the model allows, whatever the turn used");
		assert.equal(options.cacheRetention, "none");
		assert.equal(options.maxTokens, 512);
		assert.equal(options.maxRetries, 0);
		assert.equal(options.timeoutMs, 15_000);
		assert.equal(entries.length, 1);
		assert.deepEqual(notices, ["warning: Cache miss in prompt suggestion: 40k tokens re-billed (~$0.18)"]);
		assert.match(editor.render(60)[1], /commit it/);
		await events["suggestion-cache"]("", ctx);
		assert.match(notices[1], /1 cache miss, .*tokens re-billed.*0.180/);

		events.before_agent_start({}, ctx);
		assert.doesNotMatch(editor.render(60)[1], /commit it/);
	} finally { close(); }
});

test("a suggestion that reads the turn's cache is no miss; one that pays for it again is", () => {
	const answer = { usage: usage(10, 26_000, 800) };
	assert.equal(suggestionCacheMiss(answer, { usage: usage(2, 26_800, 110) }, 0.1), null);
	assert.deepEqual(suggestionCacheMiss(answer, { usage: usage(26_900, 0, 0, 0.08) }, 0.1), { tokens: 26_810, cost: 26_810 * (0.08 / 26_900 - 1e-7) });
	const cold = { usage: usage(50_000, 0, 0, 0.4) };
	assert.equal(suggestionCacheMiss({ ...cold, api: codex.api }, cold, 0.4)?.tokens, 50_000);
	const history: any[] = [{ type: "message", message: { role: "assistant", ...answer } }];
	assert.equal(suggestionCacheMiss(cold, cold, 0.4, history)?.tokens, 50_000);
	history.push({ type: "compaction" });
	assert.equal(suggestionCacheMiss(cold, cold, 0.4, history), null);
	history.push({ type: "usage", kind: "cache_warm", usage: answer.usage });
	assert.equal(suggestionCacheMiss(cold, cold, 0.4, history)?.tokens, 50_000);
});

test("Codex preserves prior effort changes and uses SSE with the live prompt key, never the live socket", async () => {
	const s = setup(codex);
	try {
		const apiKey = `fake.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "offline" } })).toString("base64url")}.fake`;
		s.messages.push({ ...s.answer, providerThinkingLevel: "medium" }, s.messages[1], s.answer, s.messages[1]);
		let original: any;
		await streamSimple(codex as any, { messages: s.messages }, {
			apiKey, sessionId: "live-session", reasoning: "high",
			onPayload(body) { original = body; throw new Error("offline"); },
		}).result();
		assert.ok(original);
		let sent: any;
		let result: Promise<any>;
		s.ctx.modelRegistry.streamSimple = (model, context, options) => {
			assert.equal(options.transport, "sse");
			assert.equal(options.disableContinuation, true);
			assert.equal(options.reasoning, "medium");
			let checked: unknown;
			const stream = streamSimple(model, context, { ...options, apiKey, onPayload(body: unknown) {
				options.onPayload(body);
				checked = body;
			}, fetch: async () => {
				sent = JSON.parse(JSON.stringify(checked));
				const response = { id: "fake", model: codex.id, status: "completed", output: [], usage: { input_tokens: 40000, input_tokens_details: { cached_tokens: 39900 }, output_tokens: 5, total_tokens: 40005 } };
				return new Response(`data: ${JSON.stringify({ type: "response.completed", response })}\n\n`, { headers: { "content-type": "text/event-stream" } });
			} });
			result = stream.result();
			return stream;
		};
		s.run(original);
		const reply = await result!;
		assert.equal(reply.stopReason, "stop", reply.errorMessage);
		assert.equal(sent.prompt_cache_key, "live-session");
		assert.equal(sent.max_output_tokens, 512);
		assert.deepEqual(sent.input.slice(0, original.input.length), JSON.parse(JSON.stringify(original.input)));
		assert.deepEqual(sent.input.filter((m: any) => m.type === "configuration_update").map((m: any) => m.reasoning.effort), ["high", "medium"]);
		assert.deepEqual(s.notices, []);

		// A provider hook appended audio or changed the system message. No network request.
		sent = undefined;
		original.input[0].content = "transformed";
		s.run(original);
		await result!;
		assert.equal(sent, undefined);
	} finally { s.close(); }
});

test("unverified requests and blocked images never reach the provider", () => {
	const s = setup(codex);
	try {
		s.run();
		s.settings.images.blockImages = true;
		s.messages[1].content.push({ type: "image", mimeType: "image/png", data: "secret" });
		s.run({ input: [{}] });
		assert.equal(s.calls.length, 0);
		const body = { messages: [{ role: "user", content: "hi" }], tools: [{ name: "edit" }] };
		const more = { ...body, messages: [...body.messages, {}] };
		assert.ok(extendsPrompt(body, more));
		assert.ok(!extendsPrompt(body, { ...more, tools: [] }));
	} finally { s.close(); }
});

test("cancelled suggestions still account for paid usage but never restore stale ghost text", async () => {
	const s = setup();
	try {
		s.run();
		s.events.before_agent_start({}, s.ctx);
		assert.ok(s.calls[0][2].signal.aborted);
		await Bun.sleep(0);
		assert.equal(s.entries.length, 1);
		assert.match(s.notices[0], /Cache miss/);
		assert.doesNotMatch(s.editor.render(60)[1], /commit it/);
	} finally { s.close(); }
});

test("Anvil reads the suggestion that the editor shows", async () => {
	const s = setup();
	const shown = () => {
		const request: { text?: string } = {};
		s.events["prompt-suggestion:read"](request);
		return request.text;
	};
	try {
		assert.equal(shown(), undefined);
		s.run();
		await Bun.sleep(0);
		assert.equal(shown(), "commit it");
		s.editor.handleInput("x");
		assert.equal(shown(), undefined);
		s.editor.handleInput("\x7f");
		assert.equal(shown(), "commit it");
		s.events.before_agent_start({}, s.ctx);
		assert.equal(shown(), undefined);
	} finally { s.close(); }
});

test("session shutdown drains an interrupted suggestion before replacing the session", async () => {
	const s = setup();
	try {
		s.ctx.modelRegistry.streamSimple = (_model, _context, { signal }) => ({
			result: () => new Promise(resolve => signal.addEventListener("abort", () => resolve({ ...s.reply, stopReason: "aborted" }))),
		});
		s.run();
		await s.events.session_shutdown();
		assert.equal(s.entries.length, 1);
		assert.match(s.notices[0], /Cache miss/);
	} finally { s.close(); }
});

test("thresholds and effective notice settings only mute alerts, not accounting", async () => {
	const s = setup();
	try {
		s.reply.stopReason = "error";
		s.settings.notices.cacheMisses = false;
		s.run();
		await Bun.sleep(0);
		s.settings.notices.cacheMisses = true;
		s.reply.usage = usage(2_000, 38_000, 0, 0.006);
		s.run();
		await Bun.sleep(0);
		assert.equal(s.entries.length, 2);
		assert.deepEqual(s.notices, []);
		await s.events["suggestion-cache"]("", s.ctx);
		assert.match(s.notices[0], /2 cache misses/);
	} finally { s.close(); }
});

test("distinguishes a skipped checkpoint from a request with unknown usage", async () => {
	const s = setup();
	try {
		s.reply.usage = usage(0, 0, 0);
		s.reply.stopReason = "error";
		Object.assign(s.reply, { rawStopReason: "cached_sample_skipped" });
		s.run();
		await Bun.sleep(0);
		assert.deepEqual(s.notices, []);
		assert.deepEqual(s.entries, []);
		Object.assign(s.reply, { rawStopReason: undefined, stopReason: "aborted" });
		s.run();
		await Bun.sleep(0);
		assert.match(s.notices[0], /cache hit unknown/);
		await s.events["suggestion-cache"]("", s.ctx);
		assert.match(s.notices[1], /1 unknown/);
	} finally { s.close(); }
});
