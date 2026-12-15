import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import videoInput, { fitRequest } from "./index";
import { inspect, readSegment } from "./media";

// Exercise Pi's actual Responses serializer and agent loop. Only the HTTP peer is fake.
test.each(["responses", "codex-sse", "codex-ws", "images"])("Pi serves video calls without uploading the original (%s)", async mode => {
	const api = mode.startsWith("codex") ? "openai-codex-responses" : "openai-responses";
	const localFrames = mode !== "responses";
	const root = mkdtempSync(join(tmpdir(), "pi-video-"));
	const agent = join(root, "agent");
	const model = mode === "images" ? "image-model" : "gpt-6.3-astra";
	const requests: any[] = [];
	function reply(request: any) {
		requests.push(request);
		const video_id = requests[0].input.flatMap((m: any) => m.content ?? []).find((p: any) => p.type === "input_video_reference")?.video_id;
		const meta = { type: "video_metadata_call", id: "vmc_one", execution: "client", video_id, call_id: "call_one" };
		const read = { type: "video_read_call", id: "vrc_two", video_id, call_id: "call_two", status: "completed",
			start_seconds: 1, end_seconds: 2, modalities: ["frames", "audio"], frames: { fps: 2, size: { width: 96, height: 54 } } };
		const answer = { type: "message", id: "msg_done", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Done", annotations: [] }] };
		const fallback = { type: "function_call", id: "fc_one", name: "read_video", call_id: "call_images", status: "completed",
			arguments: JSON.stringify({ video_id: JSON.stringify(requests[0].input).match(/#([a-f0-9]{16})\]/)?.[1], start_seconds: 0, end_seconds: 1 }) };
		const item = localFrames ? (requests.length === 1 ? fallback : answer) : requests.length === 1 ? meta : requests.length === 2 ? read : answer;
		return [
			{ type: "response.created", response: { id: `resp_${requests.length}` } },
			{ type: "response.output_item.added", output_index: 0, item },
			{ type: "response.output_item.done", output_index: 0, item },
			{ type: "response.completed", response: { id: `resp_${requests.length}`, model, status: "completed", output: [item] } },
		];
	}
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0,
		websocket: { message(ws, data) { for (const event of reply(JSON.parse(data.toString()))) ws.send(JSON.stringify(event)); } },
		async fetch(req, server) {
			if (mode === "codex-ws" && server.upgrade(req)) return;
			if (req.method !== "POST") return new Response(null, { status: 405 });
			const request = req.headers.get("content-encoding") === "zstd"
				? JSON.parse(new TextDecoder().decode(Bun.zstdDecompressSync(await req.bytes()))) : await req.json();
			return new Response(reply(request).map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
		},
	});
	try {
		mkdirSync(join(agent, "audio-input"), { recursive: true });
		writeFileSync(join(agent, "audio-input", "audio-models.json"), JSON.stringify({ time: Date.now(), ids: [`openai/${model}`] }));
		const account = btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } }));
		writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { fixture: {
			api, baseUrl: `http://127.0.0.1:${server.port}/v1`, apiKey: `test.${account}.test`,
			models: [{ id: model, input: ["text", "image"] }],
		} } }));
		execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=10:d=3", "-f", "lavfi", "-i", "sine=duration=3",
			...(api === "openai-responses" ? ["-c:v", "libx264", "-c:a", "aac", "demo clip.mp4"] : ["-c:v", "libvpx-vp9", "-c:a", "libopus", "demo clip.webm"])], { cwd: root, windowsHide: true });
		const name = api === "openai-responses" ? "demo clip.mp4" : "demo clip.webm";
		const pi = Bun.spawn(["pi", "--no-extensions", "-e", join(import.meta.dir, "../audio-input/index.ts"), "-e", join(import.meta.dir, "index.ts"), "--no-session", "--model", `fixture/${model}`,
			"--mode", "json", "-p", `Inspect @"${name}" now.`], { cwd: root, env: { ...process.env, PI_CODING_AGENT_DIR: agent }, stdout: "pipe", stderr: "pipe", timeout: 25000 });
		const [code, out, err] = await Promise.all([pi.exited, new Response(pi.stdout).text(), new Response(pi.stderr).text()]);
		assert.equal(code, 0, err + out.slice(-500));
		if (localFrames) {
			if (mode === "codex-ws") assert.equal(requests[0].type, "response.create");
			assert.ok(!requests[0].tools.some((t: any) => t.type === "video_read"), "Codex error: Unsupported tool type: video_read");
			assert.doesNotMatch(JSON.stringify(requests), /input_video_reference/);
			assert.equal(requests.length, 2, err + out.slice(-800));
			assert.ok(requests[0].tools.some((t: any) => t.name === "read_video"));
			const result = requests[1].input.find((m: any) => m.type === "function_call_output");
			assert.match(JSON.stringify(result), /data:image\/jpeg;base64,/);
			assert.doesNotMatch(JSON.stringify(requests), /data:audio\//);
			return;
		}
		assert.equal(requests.length, 3, err + out.slice(-800));
		const [first, second, third] = requests;
		assert.ok(first.tools.some((t: any) => t.type === "video_read" && t.execution === "client"));
		assert.ok(!first.tools.some((t: any) => t.name === "read_video"));
		const user = first.input.find((m: any) => m.role === "user");
		assert.match(user.content[0].text, /Inspect .* now\./);
		assert.equal(user.content[1].type, "input_video_reference");
		assert.equal(user.content[1].execution, "client");
		assert.ok(user.content[1].video_id);
		assert.ok(!JSON.stringify(user).includes("base64"));
		const metadata = second.input.find((m: any) => m.type === "video_metadata_call_output");
		assert.equal(metadata.call_id, "call_one");
		assert.ok(Math.abs(metadata.output.duration_seconds - 3) < 0.02);
		assert.deepEqual({ ...metadata.output, duration_seconds: 3 }, { width: 320, height: 180, duration_seconds: 3, source_fps: 10, has_audio: true });
		if (!third.previous_response_id) assert.equal(third.input.find((m: any) => m.type === "video_read_call").execution, "client");
		const result = third.input.find((m: any) => m.type === "video_read_call_output");
		assert.equal(result.call_id, "call_two");
		assert.deepEqual(result.output.frames.map((f: any) => +f.timestamp_seconds.toFixed(1)), [1, 1.5]);
		assert.match(result.output.frames[0].image_url, /^data:image\/jpeg;base64,\/9j/);
		assert.equal(result.output.audio.start_seconds, 1);
		assert.match(result.output.audio.audio_url, /^data:audio\/wav;base64,UklG/);
		assert.doesNotMatch(out, /data:(audio|image)\//);
	} finally {
		server.stop(true);
		rmSync(root, { recursive: true, force: true });
	}
}, 30000);

test("only an attached, unchanged video in this branch can supply frames", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-video-silent-"));
	try {
		const path = join(cwd, "silent.mp4");
		execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=10:d=2", "-c:v", "libx264", path], { cwd, windowsHide: true });
		const handlers: Record<string, Function> = {};
		const entries: any[] = [];
		let tools = ["read"], draft = "", tool: any;
		const ctx = { cwd, hasUI: true, model: { id: "gpt-6.3-astra", provider: "fixture", api: "openai-responses" },
			sessionManager: { getBranch: () => entries }, ui: { notify() {}, getEditorText: () => draft, setEditorText(text: string) { draft = text; } } };
		function load() {
			videoInput({ on(name: string, handler: Function) { handlers[name] = handler; },
				appendEntry(customType: string, data: any) { entries.push({ type: "custom", customType, data }); },
				getActiveTools: () => tools, setActiveTools(names: string[]) { tools = names; }, registerTool(def: any) { tool = def; },
			} as any);
			handlers.session_start({}, ctx);
		}
		load();
		const input = (text: string) => handlers.input({ text, source: "interactive" }, ctx);
		assert.equal(await input("Mention silent.mp4 without attaching it"), undefined);
		assert.equal((await input("Keep @missing.mp4 please")).action, "handled");
		assert.equal(draft, "Keep @missing.mp4 please");
		assert.deepEqual(tools, ["read"]);
		const { text } = await input("Review @silent.mp4.");
		assert.ok(tools.includes(tool.name));
		const video_id = entries[0].data.id;
		const read = (id: string) => tool.execute("local", { video_id: id, start_seconds: 0, end_seconds: 1 }, undefined, undefined, ctx);
		const context = (role: string) => handlers.context({ messages: [{ role, content: text }] }, ctx);
		context("assistant");
		assert.match((await read(video_id)).content[0].text, /Unknown video/);
		load();
		context("user");
		assert.match((await read(path)).content[0].text, /Unknown video/);
		const request = () => ({ model: ctx.model.id, tools: [{ type: "function", name: tool.name }], input: [{ role: "user", content: text }] });
		assert.ok(handlers.before_provider_request({ payload: request() }, ctx));
		handlers.message_end({ message: { role: "assistant", provider: "fixture", stopReason: "error", errorMessage: "Unknown tool video_read" } }, ctx);
		assert.equal(handlers.before_provider_request({ payload: request() }, ctx), undefined);
		assert.equal((await read(video_id)).content[1].type, "image");
		const video = await inspect(cwd, path);
		assert.ok(video);
		const range = { start_seconds: 0, end_seconds: 1, modalities: ["frames"], frames: { fps: 1 } };
		await assert.rejects(readSegment(cwd, video, { ...range, frames: { fps: 1, crop: { x: 0, y: 0, width: 321, height: 100 } } }), /Crop/);
		await assert.rejects(readSegment(cwd, video, { ...range, frames: { fps: 0 } }), /frame rate/);
		await assert.rejects(readSegment(cwd, video, range, AbortSignal.abort()), /abort/i);
		await assert.rejects(readSegment(cwd, video, { start_seconds: 0, end_seconds: 1, modalities: ["audio"] }), /No audio/);
		writeFileSync(path, "replaced");
		assert.match((await read(video_id)).content[0].text, /changed/);
	} finally { rmSync(cwd, { recursive: true, force: true }); }
});

test("long and high-rate reads return the entire requested interval", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-video-range-"));
	try {
		for (const [seconds, fps] of [[125, 1], [1, 144]]) {
			const name = `clip-${fps}.mp4`;
			execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", `testsrc2=s=128x72:r=${fps}:d=${seconds}`, "-c:v", "libx264", name], { cwd, windowsHide: true });
			const video = await inspect(cwd, name);
			assert.ok(video);
			const media = await readSegment(cwd, video, { start_seconds: 0, end_seconds: seconds, modalities: ["frames"], frames: { fps } });
			assert.equal(media.frames?.length, seconds * fps);
			assert.ok(Math.abs(media.frames!.at(-1)!.timestamp_seconds - (seconds - 1 / fps)) < 0.001);
		}
	} finally { rmSync(cwd, { recursive: true, force: true }); }
});

test("native replay keeps the latest frames and releases old media without dropping call IDs", () => {
	// Reuse a single string to exercise the exact 512 MiB boundary without allocating it.
	const image_url = "data:image/jpeg;base64,".padEnd(1024 * 1024, "A");
	const other = { role: "user", content: Array(510).fill({ image_url }) };
	const outputs = ["old", "new"].map(call_id => ({ type: "video_read_call_output", call_id, output: { frames: [{ image_url }] } }));
	const cache = new Map<string, any>(outputs.map(item => [item.call_id, { output: item.output }]));
	fitRequest([other, ...outputs], cache);
	assert.match(cache.get("old").output, /omitted/i);
	assert.equal(outputs[0].output, cache.get("old").output);
	assert.equal(outputs[0].call_id, "old");
	assert.equal(outputs[1].output.frames[0].image_url, image_url);
	assert.equal(cache.get("new").output, outputs[1].output);
});

test("native soundtrack clips must contain at least 12.5 ms of audio", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-video-audio-"));
	try {
		execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=64x64:d=1", "-f", "lavfi", "-i", "sine=duration=1", "clip.mp4"], { cwd, windowsHide: true });
		const clip = await inspect(cwd, "clip.mp4");
		assert.ok(clip);
		const audio = (end_seconds: number) => readSegment(cwd, clip, { start_seconds: 0, end_seconds, modalities: ["audio"] });
		await assert.rejects(audio(0.01), /12.5 ms/);
		assert.ok((await audio(0.0125)).audio);
	} finally { rmSync(cwd, { recursive: true, force: true }); }
});
