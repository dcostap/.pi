import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AudioChunk, Recorder } from "@handy-computer/recorder";
import { chime, saveRecording } from "./local";
import { waveform } from "./waveform";

async function openMicrophone(onFailure: (error: Error) => void, onChunk?: (chunk: AudioChunk) => void) {
	const { Recorder } = await import("@handy-computer/recorder");
	// Each 80 ms chunk draws one Braille cell. The recorder still collects the entire take.
	return Recorder.open({ sampleRate: 16000, channels: "mono", framesPerChunk: 1280, onChunk, onFailure });
}

export function appendDraft(ctx: ExtensionContext, text: string) {
	const draft = ctx.ui.getEditorText();
	ctx.ui.setEditorText(draft + (/\S$/.test(draft) ? " " : "") + text);
}

export function registerRecording(pi: ExtensionAPI, dir: string, io = { openMicrophone, chime, saveRecording }) {
	let mic: Recorder | undefined;
	let busy = false;
	let closed = false;
	let limit: ReturnType<typeof setTimeout> | undefined;
	let last: string | undefined;
	let widgetUI: ExtensionContext["ui"] | undefined;

	function clearWidget() {
		widgetUI?.setWidget("microphone", undefined);
		widgetUI = undefined;
	}

	async function stop(ctx: ExtensionContext) {
		if (!mic) return;
		clearTimeout(limit);
		const active = mic;
		mic = undefined;
		busy = true;
		clearWidget();
		ctx.ui.setStatus("microphone", "Saving recording…");
		try {
			const take = await active.stop().finally(() => active.close().catch(error => ctx.ui.notify(String(error), "warning")));
			io.chime(ctx.cwd, false);
			last = await io.saveRecording(dir, ctx.cwd, take.samples);
			if (closed) return;
			if (!take.complete) ctx.ui.notify("The microphone lost part of the recording.", "warning");
			if (last.endsWith(".wav")) {
				const oversized = 44 + take.samples.length * 2 > 15 * 1024 * 1024;
				ctx.ui.notify(`MP3 encoding failed. Saved ${last}${oversized ? ". The WAV exceeds 15 MiB and was not attached." : ""}`, "warning");
				if (oversized) return;
			}
			appendDraft(ctx, `@"${last}" `);
		} catch (error) {
			ctx.ui.notify(String(error), "error");
		} finally {
			ctx.ui.setStatus("microphone", undefined);
			busy = false;
		}
	}

	pi.registerShortcut("ctrl+space", {
		description: "Start or stop a voice recording",
		async handler(ctx) {
			if (busy || closed) return;
			if (mic) return stop(ctx);
			busy = true;
			ctx.ui.setStatus("microphone", "Opening microphone…");
			try {
				const wave = ctx.mode === "tui" ? waveform() : undefined;
				const opened = await io.openMicrophone(error => {
					ctx.ui.notify(error.message, "error");
					void stop(ctx);
				}, wave?.onChunk);
				if (closed) return await opened.close();
				mic = opened;
				mic.start();
				ctx.ui.setStatus("microphone", wave ? undefined : "● Recording");
				if (wave) {
					widgetUI = ctx.ui;
					widgetUI.setWidget("microphone", wave.widget);
				}
				io.chime(ctx.cwd, true);
				// 30 minutes at 64 kb/s fits the 15 MiB attachment limit.
				limit = setTimeout(() => { void stop(ctx); }, 30 * 60_000);
			} catch (error) {
				clearWidget();
				await mic?.close().catch(() => undefined);
				mic = undefined;
				ctx.ui.setStatus("microphone", undefined);
				ctx.ui.notify(String(error), "error");
			} finally {
				busy = false;
			}
		},
	});

	pi.on("session_shutdown", async () => {
		closed = true;
		clearTimeout(limit);
		clearWidget();
		const active = mic;
		mic = undefined;
		await active?.close();
	});
	return () => last;
}
