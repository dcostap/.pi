import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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

function setup({ entries = [] as any[], offline = false, fail = false } = {}) {
	const handlers: Record<string, (event: any, ctx: any) => any> = {};
	const requests: Buffer[] = [];
	const notices: string[] = [];
	let draft = "";
	let tool: any;
	let command: any;
	let fetches = 0;
	const pi = {
		on: (event: string, handler: any) => { handlers[event] = handler; },
		registerTool: (definition: any) => { tool = definition; },
		registerCommand: (name: string, definition: any) => { assert.equal(name, "transcribe"); command = definition; },
		appendEntry: (customType: string, data: any) => entries.push({ type: "custom", customType, data }),
	};
	registerAudioInput(pi as any, {
		dir: join(dir, "state"),
		lastRecording: () => join(dir, clip),
		transcribe: async (_state, cwd, bytes, signal) => {
			assert.equal(cwd, dir);
			signal.throwIfAborted();
			requests.push(bytes);
			if (fail) throw new Error("Whisper missing");
			return "Buenos días, rename it.";
		},
		fetch: (async () => {
			fetches++;
			if (offline) throw new Error("offline");
			return Response.json({ data: [`openai/${codex.id}`, router.id, "nvidia/omni:free"].map(id => ({ id, architecture: { input_modalities: ["audio"] } })) });
		}) as typeof fetch,
	});
	const ctx = (model: typeof codex) => ({
		model, cwd: dir, hasUI: true,
		sessionManager: { getEntries: () => entries, getBranch: () => entries },
		ui: {
			setStatus: () => {},
			notify: (message: string) => notices.push(message),
			getEditorText: () => draft,
			setEditorText: (text: string) => { draft = text; },
		},
	});
	handlers.session_start?.({}, ctx(codex));
	return {
		requests, notices, entries, fetches: () => fetches,
		command: async (args: string, initial = "") => {
			draft = initial;
			await command.handler(args, ctx(codex));
			return draft;
		},
		tool: async (path: string, signal?: AbortSignal) => {
			assert.equal(tool.name, "transcribe");
			return (await tool.execute("id", { path }, signal, undefined, ctx(codex))).content[0].text;
		},
		draft: () => draft,
		error: (model: typeof codex, errorMessage: string) => handlers.message_end?.({ message: {
			role: "assistant", provider: model.provider, model: model.id, stopReason: "error", errorMessage,
		} }, ctx(model)),
		input: async (text = clip, source = "interactive") => {
			const result = await handlers.input({ text, source }, ctx(codex));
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

test("video files stay in the prompt as plain text, even when they contain audio", async () => {
	execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=64x64:d=0.25", "-f", "lavfi", "-i", "sine=duration=0.25", "screen.webm"], { cwd: dir, windowsHide: true });
	const pi = setup();
	const text = 'Check @screen.webm and @"demo clip.mp4"';
	assert.equal(await pi.input(text), text);
	assert.equal(pi.entries.length, 0);
});

test("an audio-only WebM remains a voice attachment", async () => {
	execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=duration=0.25", "-c:a", "libopus", "voice.webm"], { cwd: dir, windowsHide: true });
	const pi = setup();
	const text = await pi.input("Listen to @voice.webm");
	assert.match(text, /\[Audio: voice.webm/);
	const result = await pi.request(codex, { model: codex.id, input: [{ role: "user", content: text }] });
	assert.match(result.input[0].content[1].audio_url, /^data:audio\/webm;base64,/);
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
	const pi = setup();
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
	const pi = setup();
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
	assert.deepEqual(pi.requests, [audio]);
});

test("Antigravity receives native ACP audio on turns and steers without a catalog lookup", async () => {
	const pi = setup({ offline: true });
	const text = await pi.input();
	assert.equal(await pi.context(agy, text), text);
	const prompt = [{ type: "text", text }];
	const result = await pi.request(agy, { supportsAudio: true, prompt, toolResults: ["ok"] });
	assert.deepEqual(result.prompt.at(-1), { type: "audio", mimeType: "audio/wav", data });
	assert.deepEqual(result.toolResults, ["ok"]);
	assert.equal(pi.fetches(), 0);
});

test("Claude and older ACP versions share one local transcript, including after resume", async () => {
	const pi = setup();
	const text = await pi.input();
	const content = await pi.context(claude, [{ type: "text", text }]);
	assert.match(content.at(-1).text, /Buenos días/);
	assert.deepEqual(pi.requests, [audio]);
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

test("failed attachments preserve interactive drafts and do not swallow Companion messages", async () => {
	const pi = setup();
	const prompt = `Compare @missing.wav and @"${clip}"`;
	assert.equal(await pi.input(prompt), undefined);
	assert.equal(pi.draft(), prompt);
	assert.equal(pi.entries.length, 0);
	const sent = await pi.input(prompt, "extension");
	assert.match(sent, /^Compare \[Audio unavailable: missing.wav\] and \[Audio: voice note.wav #/);
	assert.equal(pi.entries.length, 1);
});

test("native replay uses a saved transcript after the Machine removes its temporary file", async () => {
	const pi = setup();
	const content = await pi.input();
	await pi.context(claude, content);
	rmSync(join(dir, clip));
	const resumed = setup({ entries: pi.entries });
	const payload = await resumed.request(codex, { model: codex.id, input: [{ role: "user", content }] });
	assert.match(payload.input[0].content.at(-1).text, /Buenos días/);
	assert.equal(resumed.requests.length, 0);
});

test("only an audio rejection changes subsequent requests to that provider and model", async () => {
	const pi = setup();
	const content = await pi.input();
	const send = async (model: typeof codex) => (await pi.request(model, { model: model.id, input: [{ role: "user", content }] })).input[0].content.at(-1);
	assert.equal((await send(codex)).type, "input_audio");
	pi.error(codex, "Rate limit reached");
	assert.equal((await send(codex)).type, "input_audio");
	pi.error(codex, "Invalid value: 'input_audio'. Supported values are 'input_text' and 'input_image'.");
	assert.equal(pi.requests.length, 0);
	assert.match((await send(codex)).text, /Buenos días/);
	assert.equal((await send({ ...codex, provider: "other" })).type, "input_audio");
});

test("a failed local transcriber warns once and never calls a provider", async () => {
	const pi = setup({ fail: true });
	const text = await pi.input();
	assert.match(await pi.context(claude, text), /unavailable/i);
	await pi.context(claude, text);
	assert.equal(pi.requests.length, 1);
	assert.equal(pi.fetches(), 0);
	assert.match(pi.notices[0], /Whisper missing/);
});

test("Astra to Sol to Astra: transcribe lazily, then replay native audio", async () => {
	const pi = setup();
	const content = await pi.input();
	const sol = { ...codex, id: "gpt-6.2-sol" };
	const send = async (model: typeof codex) => (await pi.request(model, { model: model.id, input: [{ role: "user", content }] })).input[0].content.at(-1);
	assert.equal((await send(codex)).type, "input_audio");
	assert.equal(pi.requests.length, 0);
	assert.match((await send(sol)).text, /Buenos días/);
	assert.match((await send(sol)).text, /Buenos días/);
	assert.equal((await send(codex)).type, "input_audio");
	assert.deepEqual(pi.requests, [audio]);
});

test("the command and tool share Whisper without a catalog lookup, attachment or turn", async () => {
	const pi = setup();
	const text = "Buenos días, rename it.";
	assert.equal(await pi.command(`Please @"${clip}" Then @"${clip}"`), `Please ${text} Then ${text}`);
	assert.equal(await pi.command("", `Draft @"${clip}"`), `Draft ${text}`);
	assert.equal(await pi.command(""), text);
	assert.equal(await pi.command(clip, "New edits"), `New edits ${text}`);
	assert.equal(await pi.tool(clip), text);
	assert.deepEqual(pi.requests, [audio]);
	assert.equal(pi.fetches(), 0);
	assert.equal(pi.entries.length, 0);
});

test("the command restores a failed draft; the tool rejects non-audio and cancellation", async () => {
	const pi = setup({ fail: true });
	assert.equal(await pi.command(clip), `/transcribe ${clip}`);
	await assert.rejects(() => pi.tool("secret.txt"), /Select a WAV/);
	await assert.rejects(() => pi.tool(clip, AbortSignal.abort()), /abort/i);
	assert.equal(pi.requests.length, 1);
});
