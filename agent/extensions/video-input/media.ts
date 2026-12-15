import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { randomBytes } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { monoWav, videoFile } from "../_shared/media";

const run = promisify(execFile);
export const inlineLimit = 512 * 1024 * 1024; // OpenAI Responses, after base64 encoding.
const mediaLimit = 50 * 1024 * 1024; // One source JPEG or encoded audio URL.
const formats = ["-protocol_whitelist", "file", "-format_whitelist", "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi"];
const remote = /^[\\/]{2}/;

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
		"-of", "json", path], { cwd, windowsHide: true });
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
	// pts_time loses precision on long clips. Read integer microseconds instead.
	return [...filters, "settb=AVTB", "showinfo=checksum=0"].join(",");
}

// Convert one JPEG at a time. Do not retain the entire FFmpeg output alongside the data URLs.
async function decodeFrames(cwd: string, args: string[], start: number, duration: number, signal?: AbortSignal) {
	const child = spawn("ffmpeg", args, { cwd, signal, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
	const times: number[] = [];
	createInterface({ input: child.stderr }).on("line", line => {
		const match = line.match(/\[Parsed_showinfo_[^\]]+\]\s+n:\s*\d+\s+pts:\s*(-?\d+)/);
		if (match) times.push(Number(match[1]) / 1e6);
	});
	const images: string[] = [];
	let bytes = 0;
	const collect = async () => {
		const endMarker = Buffer.from([0xff, 0xd9]);
		let parts: Buffer[] = [], length = 0;
		for await (const chunk of child.stdout) {
			let data: Buffer = chunk;
			while (data.length) {
				// The two bytes of the JPEG end marker can arrive in separate chunks.
				const split = parts.at(-1)?.at(-1) === 0xff && data[0] === 0xd9;
				const marker = split ? -1 : data.indexOf(endMarker);
				const end = split ? 1 : marker < 0 ? undefined : marker + 2;
				const part = data.subarray(0, end);
				length += part.length;
				if (length > mediaLimit) throw new Error("JPEG exceeds 50 MiB. Request smaller frames.");
				parts.push(part);
				if (end === undefined) break;
				const url = `data:image/jpeg;base64,${Buffer.concat(parts, length).toString("base64")}`;
				bytes += url.length;
				if (bytes >= inlineLimit) throw new Error("Media exceeds the request size. Request fewer or smaller frames.");
				images.push(url);
				data = data.subarray(end);
				parts = [];
				length = 0;
			}
		}
		if (length) throw new Error("Incomplete video frame.");
	};
	try {
		const [[code]] = await Promise.all([once(child, "close"), collect()]);
		if (code || !images.length || images.length !== times.length) throw new Error("No complete frame in this interval.");
	} catch {
		child.kill();
		signal?.throwIfAborted();
		throw new Error("Video read failed. Try a shorter interval or smaller frames.");
	}
	return images.map((image_url, i) => {
		const time = times[i];
		if (!(time >= 0 && time < duration) || (i > 0 && time <= times[i - 1])) throw new Error("Invalid video timestamps.");
		return { timestamp_seconds: start + time, image_url };
	});
}

export async function readSegment(cwd: string, video: Video, segment: Segment, signal?: AbortSignal): Promise<Media> {
	const { start_seconds: start, end_seconds, modalities, frames } = segment;
	const duration = Math.min(end_seconds, video.metadata.duration_seconds) - start;
	if (!Number.isFinite(start) || !Number.isFinite(end_seconds) || start < 0 || duration <= 0) throw new Error("Choose a nonempty interval inside the video.");
	if (!Array.isArray(modalities) || modalities.some(m => m !== "frames" && m !== "audio") || modalities.includes("frames") !== !!frames) throw new Error("Invalid video modalities.");
	const filter = frames && frameFilter(frames, video, duration);
	const input = async () => {
		signal?.throwIfAborted();
		if (await revision(video.path).catch(() => undefined) !== video.version) throw new Error("Video changed or missing. Attach it again.");
		return ["-hide_banner", "-nostdin", "-nostats", ...formats, "-threads", "2", "-filter_threads", "1",
			"-ss", String(start), "-t", String(duration), "-i", video.path];
	};
	const output: Media = {};
	if (filter) {
		output.frames = await decodeFrames(cwd, [...await input(), "-map", "0:V:0", "-vf", filter, "-fps_mode", "passthrough",
			"-threads", "1", "-c:v", "mjpeg", "-q:v", "3", "-f", "image2pipe", "pipe:1"], start, duration, signal);
	}
	if (modalities.includes("audio") && video.metadata.has_audio) {
		const samplesWanted = Math.round(duration * 24000);
		if ("data:audio/wav;base64,".length + 4 * Math.ceil((44 + 2 * samplesWanted) / 3) > mediaLimit) {
			throw new Error("Encoded audio exceeds 50 MiB. Request a shorter interval.");
		}
		const { stdout } = await run("ffmpeg", [...await input(), "-map", "0:a:0", "-af", "aresample=24000:async=1:first_pts=0", "-ac", "1", "-f", "f32le", "pipe:1"],
			{ cwd, signal, encoding: "buffer", windowsHide: true, maxBuffer: mediaLimit * 2 }).catch(() => {
				signal?.throwIfAborted();
				throw new Error("Cannot read the soundtrack.");
			});
		const samples = new Float32Array(stdout.buffer, stdout.byteOffset, Math.min(stdout.length / 4, samplesWanted));
		if (samples.length < 300) throw new Error("Request at least 12.5 ms of audio.");
		output.audio = { start_seconds: start, audio_url: `data:audio/wav;base64,${monoWav(samples, 24000).toString("base64")}` };
	}
	if (!output.frames && !output.audio) throw new Error("No audio in this interval.");
	return output;
}
