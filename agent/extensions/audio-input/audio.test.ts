import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "bun:test";
import { registerAudioInput } from "./audio";

const codex = { provider: "openai-codex", id: "gpt-6.3-astra", api: "openai-codex-responses" };
const router = { provider: "openrouter", id: "google/gemini-3.8-flash", api: "openai-completions" };
const claude = { provider: "claude-bridge", id: "claude-opus-5-5", api: "claude-bridge" };
const agy = { provider: "antigravity", id: "gemini-4-neon", api: "antigravity" };
const clip = "voice note.wav";
const audio = Buffer.from("RIFF-audio");
const data = audio.toString("base64");
let dir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "audio-input-"));
	writeFileSync(join(dir, clip), audio);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function setup({ entries = [] as any[], models = [codex], role = undefined as typeof router | undefined, offline = false, fail = false } = {}) {
	const handlers: Record<string, (event: any, ctx: any) => any> = {};
	const requests: any[] = [];
	const notices: string[] = [];
	let fetches = 0;
	const pi = {
		on: (event: string, handler: any) => { handlers[event] = handler; },
		appendEntry: (customType: string, data: any) => entries.push({ type: "custom", customType, data }),
	};
	registerAudioInput(pi as any, {
		dir: join(dir, "state"),
		transcriberRole: async () => role && { provider: role.provider, model: role.id },
		fetch: (async () => {
			fetches++;
			if (offline) throw new Error("offline");
			return Response.json({ data: [`openai/${codex.id}`, router.id, "nvidia/omni:free"].map(id => ({ id, architecture: { input_modalities: ["audio"] } })) });
		}) as typeof fetch,
	});
	const ctx = (model: typeof codex) => ({
		model, cwd: dir, scopedModels: models.map(model => ({ model })),
		sessionManager: { getEntries: () => entries, getBranch: () => entries },
		ui: { notify: (message: string) => notices.push(message) },
		modelRegistry: {
			find: (provider: string, id: string) => [codex, router, agy, claude].find(m => m.provider === provider && m.id === id),
			hasConfiguredAuth: () => true,
			complete: async (target: any, context: any, options: any) => {
				const key = target.api === "openai-completions" ? "messages" : "input";
				const payload = { model: target.id, [key]: [{ role: "user", content: context.messages[0].content }] };
				requests.push(await options.onPayload(payload) ?? payload);
				return fail ? { stopReason: "error", errorMessage: "quota" } : { stopReason: "stop", content: [{ type: "text", text: "Buenos días, rename it." }] };
			},
		},
	});
	handlers.session_start?.({}, ctx(codex));
	return {
		requests, notices, entries, fetches: () => fetches,
		input: async (text = clip) => {
			const result = await handlers.input({ text, source: "interactive" }, ctx(codex));
			return result?.action === "handled" ? undefined : result?.text ?? text;
		},
		context: async (model: typeof codex, content: any) => {
			const messages = [{ role: "user", content }];
			return ((await handlers.context({ messages }, ctx(model)))?.messages ?? messages)[0].content;
		},
		request: async (model: typeof codex, payload: any) => await handlers.before_provider_request({ payload }, ctx(model)) ?? payload,
	};
}

test("ordinary prompts, filenames in prose and old prompts never trigger a file upload or a catalog call", async () => {
	const pi = setup();
	for (const text of ["hello", `Don't send \"${clip}\"`, "see notes.txt", "https://example.com/note.wav"]) {
		assert.equal(await pi.input(text), text);
		assert.equal(await pi.context(codex, text), text);
	}
	const message = { role: "user", content: `@\"${clip}\"` };
	const payload = { model: router.id, messages: [message] };
	assert.deepEqual(await pi.request(router, structuredClone(payload)), payload);
	assert.equal(pi.fetches(), 0);
	assert.equal(pi.entries.length, 0);
});

test("a quoted attachment reaches only the correct Responses user message and survives resume", async () => {
	const pi = setup();
	writeFileSync(join(dir, "note.wav"), "unrelated");
	const text = await pi.input(`Answer @\"${clip}\".`);
	assert.match(text, /Answer /);
	const content = [{ type: "input_text", text }, { type: "input_image", image_url: "a" }];
	const payload = { model: codex.id, input: [{ role: "developer", content: text }, { role: "user", content }] };
	assert.deepEqual(await pi.request(codex, { ...structuredClone(payload), model: "other" }), { ...payload, model: "other" });
	for (const session of [pi, setup({ entries: pi.entries, offline: true })]) {
		const result = await session.request(codex, structuredClone(payload));
		assert.equal(result.input[0].content, text);
		assert.deepEqual(result.input[1].content, [...content, { type: "input_audio", audio_url: `data:audio/wav;base64,${data}` }]);
	}
	assert.ok(!JSON.stringify(pi.entries).includes(data));
});

test("Chat Completions supports multiple audio files without an OpenAI login", async () => {
	const pi = setup({ models: [router] });
	writeFileSync(join(dir, "other.mp3"), "second");
	const content = await pi.input(`@other.mp3 and @\"${clip}\"`);
	const payload = await pi.request(router, { model: router.id, messages: [{ role: "user", content }] });
	assert.deepEqual(payload.messages[0].content, [
		{ type: "text", text: content },
		{ type: "input_audio", input_audio: { format: "mp3", data: Buffer.from("second").toString("base64") } },
		{ type: "input_audio", input_audio: { format: "wav", data } },
	]);
	assert.equal(pi.requests.length, 0);
	const reverse = await pi.input(`@\"${clip}\" then @other.mp3`);
	const next = await pi.request(router, { model: router.id, messages: [{ role: "user", content: reverse }] });
	assert.equal(next.messages[0].content[1].input_audio.format, "wav");
});

test("the Google API receives inline audio, and the same model on OpenRouter accepts M4A", async () => {
	const google = { provider: "google", id: "gemini-3.8-flash", api: "google-generative-ai" };
	const pi = setup({ models: [google] });
	writeFileSync(join(dir, "note.m4a"), audio);
	const text = await pi.input("@note.m4a");
	const result = await pi.request(google, { model: google.id, contents: [{ role: "user", parts: [{ text }] }] });
	assert.deepEqual(result.contents[0].parts[1], { inlineData: { mimeType: "audio/mp4", data } });
	const chat = await pi.request(router, { model: router.id, messages: [{ role: "user", content: text }] });
	assert.deepEqual(chat.messages[0].content[1].input_audio, { format: "m4a", data });
});

test("unsupported Chat formats use a transcript, not invalid input_audio", async () => {
	const pi = setup();
	writeFileSync(join(dir, "note.ogg"), audio);
	const content = await pi.input("@note.ogg");
	const model = { ...router, id: "nvidia/omni:free" };
	const payload = await pi.request(model, { model: model.id, messages: [{ role: "user", content }] });
	assert.match(payload.messages[0].content.at(-1).text, /Buenos días/);
	assert.equal(pi.requests[0].input[0].content.at(-1).audio_url, `data:audio/ogg;base64,${data}`);
});

test("Antigravity receives native ACP audio on turns and steers without a catalog lookup", async () => {
	const pi = setup({ models: [agy], offline: true });
	const text = await pi.input();
	assert.equal(await pi.context(agy, text), text);
	const prompt = [{ type: "text", text }];
	const result = await pi.request(agy, { supportsAudio: true, prompt, toolResults: ["ok"] });
	assert.deepEqual(result.prompt.at(-1), { type: "audio", mimeType: "audio/wav", data });
	assert.deepEqual(result.toolResults, ["ok"]);
	assert.equal(pi.fetches(), 0);
});

test("Claude and older ACP versions share one transcript from the configured model", async () => {
	const pi = setup({ role: router });
	const text = await pi.input();
	const content = await pi.context(claude, [{ type: "text", text }]);
	assert.match(content.at(-1).text, /Buenos días/);
	assert.deepEqual(pi.requests[0].messages[0].content.at(-1).input_audio, { format: "wav", data });
	const result = await pi.request(agy, { supportsAudio: false, prompt: [{ type: "text", text }] });
	assert.match(result.prompt.at(-1).text, /Buenos días/);
	assert.equal(pi.requests.length, 1);
	const later = setup({ entries: pi.entries });
	assert.match(await later.context(claude, text), /Buenos días/);
	assert.equal(later.requests.length, 0);
});

test("a replacement file never changes what a prior message sends", async () => {
	const pi = setup();
	const content = await pi.input();
	writeFileSync(join(dir, clip), "replacement");
	const payload = await pi.request(codex, { model: codex.id, input: [{ role: "user", content }] });
	assert.ok(!JSON.stringify(payload).includes("input_audio"));
	assert.ok(pi.notices.length);
});

test("missing, empty and oversized files do not start a turn", async () => {
	const pi = setup();
	writeFileSync(join(dir, "empty.wav"), "");
	writeFileSync(join(dir, "big.wav"), Buffer.alloc(16 * 1024 * 1024));
	for (const name of ["@missing.wav", "@empty.wav", "@big.wav"]) assert.equal(await pi.input(name), undefined);
	assert.equal(pi.fetches(), 0);
});

test("a failed or missing transcriber gives an explicit error and never uses an unscoped provider", async () => {
	for (const models of [[claude, agy], [router]]) {
		const pi = setup({ models, fail: true });
		const text = await pi.input();
		const content = await pi.context(claude, text);
		// A tool loop must not keep retrying a failed paid request.
		await pi.context(claude, text);
		assert.equal(pi.requests.length, models.includes(router) ? 1 : 0);
		assert.match(content, /unavailable/i);
		assert.ok(pi.notices.length);
	}
});
