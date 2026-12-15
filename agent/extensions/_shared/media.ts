export function attachmentPaths(text: string) {
	const matches = [...text.matchAll(/(?<!\S)@(?:"([^"\r\n]+)"|'([^'\r\n]+)'|(\S+?))(?=[.,;!?)]*(?:\s|$))/g)];
	return matches.map(m => ({ start: m.index, token: m[0], path: m[1] ?? m[2] ?? m[3] }));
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
