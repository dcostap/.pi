import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { monoWav } from "../_shared/media";

const run = promisify(execFile);
export const inlineLimit = 512 * 1024 * 1024; // OpenAI Responses, after base64 encoding.
const mediaLimit = 50 * 1024 * 1024; // One source JPEG or encoded audio URL.
const formats = ["-protocol_whitelist", "file", "-format_whitelist", "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi"];
const remote = /^[\\/]{2}/;
export const videoFile = /\.(mp4|mov|m4v|webm|mkv|avi)$/i;

async function revision(path: string) {
	const info = await stat(path, { bigint: true });
	if (!info.isFile() || !info.size) throw new Error("Choose a nonempty video file.");
	return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

export async function inspect(cwd: string, name: string) {
	if (remote.test(name) || !videoFile.test(name)) throw new Error("Choose a local video.");
	const path = await realpath(resolve(cwd, name.replace(/^~(?=[\\/])/, homedir())));
	if (remote.test(path)) throw new Error("Choose a local video.");
	const version = await revision(path);
	const { stdout } = await run("ffprobe", ["-v", "error", ...formats, "-show_entries",
		"stream=codec_type,width,height,avg_frame_rate,r_frame_rate,duration:stream_disposition=attached_pic:stream_side_data=rotation:format=duration",
		"-of", "json", path], { cwd, windowsHide: true, timeout: 10000 });
	const { streams, format } = JSON.parse(stdout);
	const video = streams.find((s: any) => s.codec_type === "video" && !s.disposition?.attached_pic);
	if (!video && /\.webm$/i.test(name)) return undefined;
	if (!video) throw new Error("No video stream.");
	const rate = (fraction: string) => { const [n, d] = fraction.split("/").map(Number); return n / d; };
	const source_fps = rate(video.avg_frame_rate) || rate(video.r_frame_rate);
	const duration_seconds = Number(format.duration || video.duration);
	let { width, height } = video as { width: number; height: number };
	if (video.side_data_list?.some((d: any) => Math.abs(d.rotation) % 180 === 90)) [width, height] = [height, width];
	if (![source_fps, duration_seconds, width, height].every(n => Number.isFinite(n) && n > 0)) throw new Error("Invalid video metadata.");
	const has_audio = streams.some((s: any) => s.codec_type === "audio");
	return { path, version, id: randomBytes(8).toString("hex"), metadata: { width, height, duration_seconds, source_fps, has_audio } };
}

export type Video = NonNullable<Awaited<ReturnType<typeof inspect>>>;
type Size = { width: number; height: number };
export type Segment = {
	start_seconds: number; end_seconds: number; modalities: string[];
	frames?: { fps: number; size?: Size; crop?: Size & { x: number; y: number } };
};
export type Media = {
	frames?: { timestamp_seconds: number; image_url: string }[];
	audio?: { start_seconds: number; audio_url: string };
};

function frameFilter({ fps, size, crop }: NonNullable<Segment["frames"]>, video: Video, duration: number) {
	if (!Number.isFinite(fps) || fps <= 0) throw new Error("Specify a positive frame rate.");
	// Select original frames, not synthetic fps-filter timestamps. showinfo gives the presentation times after seeking.
	const filters = [`trim=duration=${duration}`, `select='isnan(prev_selected_t)+gt(floor(t*${fps}+0.00001),floor(prev_selected_t*${fps}+0.00001))'`];
	if (crop) {
		const { x, y, width, height } = crop;
		if (![x, y, width, height].every(Number.isSafeInteger) || x < 0 || y < 0 || width < 1 || height < 1 ||
			x + width > video.metadata.width || y + height > video.metadata.height) throw new Error("Crop outside video.");
		filters.push(`crop=${width}:${height}:${x}:${y}:exact=1`);
	}
	const { width, height } = size ?? crop ?? video.metadata;
	if (![width, height].every(n => Number.isSafeInteger(n) && n > 0 && n <= 65535)) throw new Error("Invalid JPEG dimensions.");
	if (size) filters.push(`scale=${width}:${height}`);
	return [...filters, "showinfo"].join(",");
}

export async function readSegment(cwd: string, video: Video, segment: Segment, signal?: AbortSignal): Promise<Media> {
	const { start_seconds: start, end_seconds, modalities, frames } = segment;
	const duration = Math.min(end_seconds, video.metadata.duration_seconds) - start;
	if (!Number.isFinite(start) || !Number.isFinite(end_seconds) || start < 0 || duration <= 0) throw new Error("Choose a nonempty interval inside the video.");
	if (!Array.isArray(modalities) || modalities.some(m => m !== "frames" && m !== "audio") || modalities.includes("frames") !== !!frames) throw new Error("Invalid video modalities.");
	const filter = frames && frameFilter(frames, video, duration);
	const decode = async (args: string[]) => {
		signal?.throwIfAborted();
		if (await revision(video.path).catch(() => undefined) !== video.version) throw new Error("Video changed or missing. Attach it again.");
		try {
			return await run("ffmpeg", ["-hide_banner", "-nostdin", "-nostats", ...formats, "-threads", "2", "-filter_threads", "1",
				"-ss", String(start), "-t", String(duration), "-i", video.path, ...args, "pipe:1"],
			{ cwd, signal, encoding: "buffer", windowsHide: true, maxBuffer: inlineLimit * 3 / 4 });
		} catch {
			signal?.throwIfAborted();
			// Decoder errors can contain private paths and file contents.
			throw new Error("Video read failed. Try a shorter interval or smaller frames.");
		}
	};
	const output: Media = {};
	if (filter) {
		const { stdout, stderr } = await decode(["-map", "0:V:0", "-vf", filter, "-fps_mode", "passthrough",
			"-threads", "1", "-c:v", "mjpeg", "-q:v", "3", "-f", "image2pipe"]);
		const endMarker = Buffer.from([0xff, 0xd9]);
		const times = stderr.toString().matchAll(/\[Parsed_showinfo_[^\]]+\]\s+n:\s*\d+\s+pts:.*?pts_time:\s*(\S+)/g);
		let offset = 0;
		output.frames = [];
		for (const [, stamp] of times) {
			const end = stdout.indexOf(endMarker, offset);
			const time = Number(stamp);
			if (end < 0 || !(time >= 0 && time < duration)) throw new Error("Invalid video timestamps.");
			if (end + 2 - offset > mediaLimit) throw new Error("JPEG exceeds 50 MiB. Request smaller frames.");
			output.frames.push({ timestamp_seconds: start + time, image_url: `data:image/jpeg;base64,${stdout.toString("base64", offset, end + 2)}` });
			offset = end + 2;
		}
		if (!offset || offset !== stdout.length) throw new Error("No complete frame in this interval.");
	}
	if (modalities.includes("audio") && video.metadata.has_audio) {
		const samplesWanted = Math.round(duration * 24000);
		if ("data:audio/wav;base64,".length + 4 * Math.ceil((44 + 2 * samplesWanted) / 3) > mediaLimit) {
			throw new Error("Encoded audio exceeds 50 MiB. Request a shorter interval.");
		}
		const { stdout } = await decode(["-map", "0:a:0", "-af", "aresample=24000:async=1:first_pts=0", "-ac", "1", "-f", "f32le"]);
		if (stdout.length) {
			const samples = new Float32Array(stdout.buffer, stdout.byteOffset, Math.min(stdout.length / 4, samplesWanted));
			output.audio = { start_seconds: start, audio_url: `data:audio/wav;base64,${monoWav(samples, 24000).toString("base64")}` };
		}
	}
	if (!output.frames && !output.audio) throw new Error("No audio in this interval.");
	return output;
}
