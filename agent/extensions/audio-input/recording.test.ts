import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveRecording } from "./local";
import { test } from "bun:test";
import { registerRecording } from "./recording";

test("a failed MP3 encoder leaves a playable WAV with the original samples", async () => {
	const folder = mkdtempSync(join(tmpdir(), "audio-save-"));
	try {
		const path = await saveRecording(folder, join(folder, "missing-cwd"), new Float32Array([-1, 0, 1]));
		assert.match(path, /\.wav$/);
		const bytes = readFileSync(path);
		assert.equal(bytes.toString("ascii", 8, 12), "WAVE");
		assert.equal(bytes.readUInt32LE(24), 16000);
		assert.equal(bytes.readUInt32LE(40), 6);
		assert.deepEqual([44, 46, 48].map(i => bytes.readInt16LE(i)), [-32768, 0, 32767]);
	} finally { rmSync(folder, { recursive: true, force: true }); }
});

function session() {
	const events: string[] = [];
	let draft = "First";
	let shortcut: any;
	let shutdown: any;
	let interrupt: any;
	const ctx = {
		cwd: "project",
		ui: {
			setStatus: (_key: string, value: string) => events.push(value ?? "idle"),
			notify: (text: string) => events.push(text),
			getEditorText: () => draft,
			setEditorText: (text: string) => { draft = text; },
		},
	};
	const pi = {
		registerShortcut(key: string, spec: any) {
			assert.equal(key, "ctrl+space");
			shortcut = spec.handler;
		},
		on(event: string, handler: any) {
			assert.equal(event, "session_shutdown");
			shutdown = handler;
		},
	};
	const samples = new Float32Array([0.1]);
	const last = registerRecording(pi as any, "state", {
		async openMicrophone(onFailure) {
			interrupt = onFailure;
			return {
				start() { events.push("start"); },
				async stop() { events.push("stop"); return { complete: true, samples }; },
				async close() { events.push("close"); },
			} as any;
		},
		chime(_cwd, start) { events.push(start ? "up" : "down"); },
		async saveRecording(dir, cwd, pcm) {
			assert.equal(dir, "state");
			assert.equal(cwd, "project");
			assert.equal(pcm, samples);
			return "voice notes/test.mp3";
		},
	});
	return {
		events, last, ui: ctx.ui,
		toggle: () => shortcut(ctx),
		shutdown: () => shutdown(),
		interrupt: () => interrupt(new Error("device lost")),
	};
}

test("only the original Pi shortcut stops recording and appends to the latest draft", async () => {
	const a = session();
	const b = session();
	await a.toggle();
	a.ui.setEditorText("Edited draft");
	await b.toggle();
	await b.toggle();
	assert.equal(a.last(), undefined);
	assert.equal(a.ui.getEditorText(), "Edited draft");
	assert.deepEqual(a.events.slice(-2), ["● Recording", "up"]);
	await a.toggle();
	assert.equal(a.last(), "voice notes/test.mp3");
	assert.equal(a.ui.getEditorText(), 'Edited draft @"voice notes/test.mp3" ');
	assert.deepEqual(a.events, ["Opening microphone…", "start", "● Recording", "up", "Saving recording…", "stop", "close", "down", "idle"]);
});

test("shutdown releases an active microphone without attaching audio to another session", async () => {
	const pi = session();
	await pi.toggle();
	await pi.shutdown();
	await pi.shutdown();
	assert.equal(pi.events.filter(e => e === "close").length, 1);
	assert.equal(pi.ui.getEditorText(), "First");
});

test("shutdown while the microphone opens never starts recording", async () => {
	const pi = session();
	await Promise.all([pi.toggle(), pi.shutdown()]);
	assert.ok(!pi.events.includes("start"));
	assert.ok(pi.events.includes("close"));
});

test("device failure stops capture and keeps the partial take", async () => {
	const pi = session();
	await pi.toggle();
	pi.interrupt();
	await new Promise(resolve => setImmediate(resolve));
	assert.ok(pi.events.includes("device lost"));
	assert.equal(pi.events.at(-1), "idle");
	assert.equal(pi.last(), "voice notes/test.mp3");
});
