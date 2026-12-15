import { extname } from "node:path";

export const audioTypes = { wav: "audio/wav", mp3: "audio/mpeg", m4a: "audio/mp4", ogg: "audio/ogg", webm: "audio/webm" };
export const videoFile = /\.(mp4|mov|m4v|webm|mkv|avi)$/i;

export function attachmentPaths(text: string) {
	const matches = [...text.matchAll(/(?<!\S)@(?:"([^"\r\n]+)"|'([^'\r\n]+)'|((?!["'])\S+?))(?=[.,;!?)]*(?:\s|$))/g)];
	return matches.map(m => ({ start: m.index, token: m[0], path: m[1] ?? m[2] ?? m[3] }));
}

// The editor checks syntax only. Never open a file or run FFprobe while the user types.
export function mediaSpans(line: string) {
	return attachmentPaths(line).flatMap(({ start, token, path }) => {
		if (/^(?:[\\/]{2}|[a-z]+:\/\/)/i.test(path)) return [];
		const ext = extname(path).slice(1).toLowerCase();
		const badge = ext === "webm" ? "📎 WebM" : videoFile.test(path) ? "🎬 Video" : Object.hasOwn(audioTypes, ext) ? "🎧 Audio" : null;
		return badge ? [{ start, end: start + token.length, badge }] : [];
	});
}

// Mono float samples to a seekable PCM16 WAV. Pipes cannot patch the WAV header on close.
export function monoWav(samples: Float32Array, rate: number) {
	const wav = Buffer.alloc(44 + samples.length * 2);
	wav.write("RIFF", 0);
	wav.writeUInt32LE(wav.length - 8, 4);
	wav.write("WAVEfmt ", 8);
	wav.writeUInt32LE(16, 16);
	wav.writeUInt16LE(1, 20);
	wav.writeUInt16LE(1, 22);
	wav.writeUInt32LE(rate, 24);
	wav.writeUInt32LE(rate * 2, 28);
	wav.writeUInt16LE(2, 32);
	wav.writeUInt16LE(16, 34);
	wav.write("data", 36);
	wav.writeUInt32LE(wav.length - 44, 40);
	for (let i = 0; i < samples.length; i++) {
		wav.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32768))), 44 + i * 2);
	}
	return wav;
}
