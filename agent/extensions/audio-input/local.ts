import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const worker = fileURLToPath(new URL("./whisper.mjs", import.meta.url));
const model = "whisper-large-v3-Q4_K_M.gguf";

function run(cwd: string, program: string, args: string[], input: Buffer, signal?: AbortSignal): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const child = execFile(program, args, { cwd, windowsHide: true, signal, encoding: "buffer", maxBuffer: 16 * 1024 * 1024 },
			(error, out, err) => {
				if (error) reject(new Error(err?.toString().trim().slice(-500) || error.message));
				else resolve(out);
			});
		child.stdin?.on("error", reject).end(input);
	});
}

export async function whisper(dir: string, cwd: string, bytes: Buffer, signal: AbortSignal) {
	const path = join(dir, model);
	if ((await stat(path).catch(() => undefined))?.size !== 997303008) {
		throw new Error(`Install Whisper Large v3 Q4_K_M at ${path}. See audio-input/README.md.`);
	}
	signal.throwIfAborted();
	const text = (await run(cwd, "node", [worker, path], bytes, signal)).toString().trim();
	if (!text) throw new Error("Whisper found no speech.");
	return text;
}

// Keep the take even when the MP3 encoder is missing or fails. The recorder supplies mono 16 kHz PCM.
function recoveryWav(samples: Float32Array) {
	const wav = Buffer.alloc(44 + samples.length * 2);
	wav.write("RIFF", 0);
	wav.writeUInt32LE(wav.length - 8, 4);
	wav.write("WAVEfmt ", 8);
	wav.writeUInt32LE(16, 16);
	wav.writeUInt16LE(1, 20);
	wav.writeUInt16LE(1, 22);
	wav.writeUInt32LE(16000, 24);
	wav.writeUInt32LE(32000, 28);
	wav.writeUInt16LE(2, 32);
	wav.writeUInt16LE(16, 34);
	wav.write("data", 36);
	wav.writeUInt32LE(wav.length - 44, 40);
	for (let i = 0; i < samples.length; i++) {
		wav.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32768))), 44 + i * 2);
	}
	return wav;
}

export async function saveRecording(dir: string, cwd: string, samples: Float32Array) {
	if (!samples.length) throw new Error("The microphone returned no audio.");
	const mp3 = await run(cwd, "ffmpeg", [
		"-v", "error", "-nostdin", "-f", "f32le", "-ar", "16000", "-ac", "1", "-i", "pipe:0",
		"-c:a", "libmp3lame", "-b:a", "64k", "-f", "mp3", "pipe:1",
	], Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength)).catch(() => undefined);
	const folder = join(dir, "recordings");
	await mkdir(folder, { recursive: true, mode: 0o700 });
	const path = join(folder, `${new Date().toISOString().replaceAll(":", "-")}-${randomUUID().slice(0, 8)}.${mp3?.length ? "mp3" : "wav"}`);
	await writeFile(path, mp3?.length ? mp3 : recoveryWav(samples), { flag: "wx", mode: 0o600 });
	return path;
}

export function chime(cwd: string, start: boolean) {
	const [a, b] = start ? [523, 784] : [784, 523];
	const tone = `aevalsrc=0.055*sin(2*PI*(${a}*t+${(b - a) / 0.3}*t*t))*sin(PI*t/0.15)^2:d=0.15`;
	spawn("ffplay", ["-nodisp", "-autoexit", "-f", "lavfi", tone], { cwd, stdio: "ignore", windowsHide: true })
		.on("error", () => { /* The footer still shows the microphone state without FFplay. */ }).unref();
}
