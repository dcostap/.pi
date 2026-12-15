// Keep native inference outside Pi. Exiting releases the model and all GPU buffers.
import { spawnSync } from "node:child_process";
import { readSync } from "node:fs";
import { setPriority } from "node:os";
import { buffer } from "node:stream/consumers";
import { TranscribeModel } from "transcribe-cpp";

// Anvil supplies the frame length. On Windows its pipe can stall if Node waits for EOF.
function readFrame(length) {
	if (!Number.isSafeInteger(length) || length < 1 || length > 15 * 1024 * 1024) throw new Error("Invalid audio size.");
	const input = Buffer.alloc(length);
	for (let offset = 0; offset < length;) {
		const n = readSync(0, input, offset, length - offset);
		if (!n) throw new Error("Incomplete audio frame.");
		offset += n;
	}
	return input;
}

// Whisper detects one language per run. Give it a fresh start at a pause near
// each 30-second window boundary. Leave continuous speech to its long-form decoder.
function* sections(pcm) {
	const rate = 16000;
	const count = Math.ceil(pcm.length / (30 * rate));
	let start = 0;
	for (let n = 1; n < count; n++) {
		const target = Math.round(pcm.length * n / count);
		let best;
		let quiet = 0;
		for (let i = target - 5 * rate; i < target + 5 * rate; i++) {
			quiet = Math.abs(pcm[i]) < 0.01 ? quiet + 1 : 0;
			if (quiet < 0.3 * rate) continue;
			const cut = i - 0.15 * rate;
			if (!best || Math.abs(cut - target) < Math.abs(best - target)) best = cut;
		}
		if (best) {
			yield pcm.subarray(start, best);
			start = best;
		}
	}
	yield pcm.subarray(start);
}

try {
	setPriority(10);
	const input = process.argv[3] === undefined ? await buffer(process.stdin) : readFrame(Number(process.argv[3]));
	// Let MP4 seek to its index, but never let a playlist open another file or URL.
	const audio = spawnSync("ffmpeg", [
		"-v", "error", "-nostdin", "-protocol_whitelist", "cache,pipe", "-read_ahead_limit", "-1", "-i", "cache:pipe:0",
		"-map", "0:a:0", "-ac", "1", "-ar", "16000", "-f", "f32le", "pipe:1",
	], { input, windowsHide: true, maxBuffer: 16000 * 4 * 3600, timeout: 60000 });
	if (audio.error) throw audio.error;
	if (audio.status !== 0 || !audio.stdout.length) throw new Error("FFmpeg could not decode the audio.");
	const pcm = new Float32Array(audio.stdout.buffer, audio.stdout.byteOffset, audio.stdout.length / 4);
	const model = await TranscribeModel.load(process.argv[2]);
	try {
		const session = model.createSession({ nThreads: 4 });
		const parts = [];
		for (const section of sections(pcm)) {
			const result = await session.run(section, { task: "transcribe", timestamps: "segment" });
			parts.push(result.text.trim());
		}
		process.stdout.write(parts.join(" ").trim());
	} finally {
		model.dispose();
	}
} catch (error) {
	console.error(error.message);
	process.exitCode = 1;
}
