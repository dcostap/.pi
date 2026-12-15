import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { AudioChunk } from "@handy-computer/recorder";

// A Braille cell has two columns. Fill the dots outwards from the middle of the two rows.
const topLeft = [0, 64, 68, 70, 71];
const topRight = [0, 128, 160, 176, 184];
const bottomLeft = [0, 1, 3, 7, 71];
const bottomRight = [0, 8, 24, 56, 184];
const columns = 96;

function height(samples: Float32Array, start: number, end: number) {
	let energy = 0;
	for (let i = start; i < end; i++) energy += samples[i] * samples[i];
	// Compress the RMS range so quiet speech still moves the meter.
	const rms = Math.sqrt(energy / (end - start));
	return Math.min(4, Math.round(10 * Math.sqrt(rms)));
}

export function waveform() {
	let top = "⢀".repeat(columns), bottom = " ".repeat(columns);
	let frames = 0;
	let seconds = 0;
	let repaint: (() => void) | undefined;

	function onChunk({ samples, sampleRate }: AudioChunk) {
		if (!repaint || samples.length < 2) return;
		const mid = samples.length >> 1;
		const a = height(samples, 0, mid);
		const b = height(samples, mid, samples.length);
		const upper = topLeft[a] | topRight[b];
		const lower = bottomLeft[a] | bottomRight[b];
		top = (top + (upper ? String.fromCharCode(0x2800 + upper) : "⢀")).slice(-columns);
		bottom = (bottom + (lower ? String.fromCharCode(0x2800 + lower) : " ")).slice(-columns);
		frames += samples.length;
		seconds = Math.floor(frames / sampleRate);
		repaint();
	}

	function widget(tui: { requestRender(): void }, theme: Theme) {
		repaint = () => tui.requestRender();
		function render(width: number) {
			const clock = [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, "0")).join(":");
			const label = ` ${theme.fg("error", "● REC")}  `;
			const hint = width >= 44 ? theme.fg("dim", "  Ctrl+Space ■") : "";
			const count = Math.min(columns, width - visibleWidth(label + hint) - 1);
			if (count < 1) return [truncateToWidth(label, width, ""), truncateToWidth(` ${clock}`, width, "")];
			function trace(row: string) {
				const text = row.slice(-count);
				const fade = Math.floor(count / 4);
				return theme.fg("dim", text.slice(0, fade)) + theme.fg("muted", text.slice(fade, fade * 2))
					+ theme.fg("accent", text.slice(fade * 2));
			}
			return [label + trace(top) + hint, ` ${clock}  ` + trace(bottom)];
		}
		return { render, invalidate() {}, dispose() { repaint = undefined; } };
	}
	return { onChunk, widget };
}
