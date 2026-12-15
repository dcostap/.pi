import type { ExtensionAPI, ProviderStreamEvent } from "@earendil-works/pi-coding-agent";
import { isAbsolute, basename } from "node:path";
import { Type } from "typebox";
import { attachmentPaths, videoFile } from "../_shared/media";
import { inspect, readSegment, inlineLimit, type Media, type Segment, type Video } from "./media";

const entry = "video-input";
const tool = "read_video";
const marker = /\[Video: [^\r\n]*? #([a-f0-9]{16})\]/g;
type Call = { type: "video_metadata_call" | "video_read_call"; id: string; call_id: string; video_id: string; execution: "client" } & Partial<Segment>;
type Exchange = { provider: string; call: Call; output?: Video["metadata"] | Media | string };

// OpenAI counts replayed media in each request. Keep the latest reads, not a lifetime quota.
export function fitRequest(input: any[], exchanges: Map<string, Exchange>) {
	let bytes = inlineLimit - 1;
	let audio = 64 * 1024 * 1024;
	for (const item of input) {
		const parts = item.content ?? item.output;
		if (!Array.isArray(parts)) continue;
		for (const part of parts) {
			const url = part.image_url ?? part.audio_url;
			if (typeof url === "string" && url.startsWith("data:")) bytes -= url.length;
		}
	}
	for (let i = input.length - 1; i >= 0; i--) {
		const item = input[i];
		if (item.type !== "video_read_call_output" || !item.output || typeof item.output === "string") continue;
		const media: Media = item.output;
		const wav = media.audio?.audio_url ?? "";
		const decoded = wav ? Buffer.byteLength(wav.slice(wav.indexOf(",") + 1), "base64") - 44 : 0;
		const size = (media.frames ?? []).reduce((n, f) => n + f.image_url.length, wav.length);
		if (size > bytes || decoded > audio) {
			item.output = "Media omitted to fit the request. Read a shorter interval or smaller frames if needed.";
			const pair = exchanges.get(item.call_id);
			if (pair) pair.output = item.output;
		} else {
			bytes -= size;
			audio -= decoded;
		}
	}
}

function references(content: any, videos: Map<string, Video>) {
	const text = typeof content === "string" ? content : Array.isArray(content) ? content.map(p => p.text).join("\n") : "";
	return [...new Set([...text.matchAll(marker)].map(m => m[1]).filter(id => videos.has(id)))];
}

export default function videoInput(pi: ExtensionAPI) {
	const videos = new Map<string, Video>();
	const active = new Set<string>();
	const rejected = new Set<string>();
	// Keep the native payload outside Pi's session log. A resumed session can ask for fresh reads.
	const exchanges = new Map<string, Exchange>();
	let native: string | undefined;
	const pending = new Map<number, Call>();
	let observing = false;

	function enable() {
		if (!videos.size) return;
		// Sessions without video do not need a callback for every provider token.
		if (!observing) pi.on("provider_stream_event", observe);
		observing = true;
		const tools = pi.getActiveTools();
		if (!tools.includes(tool)) pi.setActiveTools([...tools, tool]);
	}

	pi.on("session_start", (_, ctx) => {
		for (const item of ctx.sessionManager.getBranch()) {
			if (item.type !== "custom" || item.customType !== entry) continue;
			const video = item.data as Video;
			if (typeof video?.path === "string" && isAbsolute(video.path) && videoFile.test(video.path) && /^[a-f0-9]{16}$/.test(video.id)) videos.set(video.id, video);
		}
		enable();
	});

	pi.on("input", async (event, ctx) => {
		const refs = attachmentPaths(event.text).filter(r => videoFile.test(r.path));
		if (!refs.length) return;
		const clips: Video[] = [];
		let text = "", cursor = 0;
		for (const ref of refs) {
			text += event.text.slice(cursor, ref.start);
			cursor = ref.start + ref.token.length;
			try {
				const video = await inspect(ctx.cwd, ref.path);
				if (!video) { text += ref.token; continue; } // Audio-only WebM belongs to audio-input.
				clips.push(video);
				text += `[Video: ${basename(ref.path)} #${video.id}]`;
			} catch {
				ctx.ui.notify(`Cannot open ${basename(ref.path)}. Check the file and FFprobe.`, "error");
				if (event.source === "extension") { text += `[Video unavailable: ${basename(ref.path)}]`; continue; }
				if (event.source === "interactive" && ctx.hasUI) {
					const draft = ctx.ui.getEditorText();
					if (draft !== event.text) ctx.ui.setEditorText([draft, event.text].filter(Boolean).join("\n"));
				}
				return { action: "handled" };
			}
		}
		for (const video of clips) {
			videos.set(video.id, video);
			pi.appendEntry(entry, video);
		}
		enable();
		return { action: "transform", text: text + event.text.slice(cursor), images: event.images };
	});

	pi.on("context", ({ messages }) => {
		active.clear();
		if (!videos.size) return;
		for (const m of messages) if (m.role === "user") for (const id of references(m.content, videos)) active.add(id);
		for (const [id, pair] of exchanges) {
			if (active.has(pair.call.video_id)) continue;
			exchanges.delete(id);
		}
	});

	pi.on("before_provider_request", ({ payload }, ctx) => {
		native = undefined;
		pending.clear();
		const model = ctx.model;
		const body = payload as any;
		// Codex rejects the Responses API's video_read tool. Use Pi's image tool from the first request.
		if (!videos.size || !model || model.id !== "gpt-6.3-astra" || body?.model !== model.id || !Array.isArray(body.input)
			|| model.api !== "openai-responses" || rejected.has(model.provider)
			|| !pi.getActiveTools().includes(tool)) return;
		const ids = new Set<string>();
		for (const item of body.input) {
			if (item.role !== "user") continue;
			const refs = references(item.content, videos);
			if (!refs.length) continue;
			if (typeof item.content === "string") item.content = [{ type: "input_text", text: item.content }];
			for (const video_id of refs) {
				ids.add(video_id);
				item.content.push({ type: "input_video_reference", execution: "client", video_id });
			}
		}
		if (!ids.size) return;
		native = model.provider;
		// Pi serializes our local calls as functions. Restore the original native items for Responses replay.
		const keep = (t: any) => t.name !== tool;
		body.tools = [...(body.tools ?? []).filter(keep), { type: "video_read", execution: "client" }];
		body.input = body.input.flatMap((item: any) => {
			if (item.type === "additional_tools" || item.type === "tool_search_output") {
				item.tools = item.tools.filter(keep);
				if (!item.tools.length && item.type === "additional_tools") return [];
			}
			const pair = exchanges.get(item.call_id);
			if (!pair || pair.provider !== model.provider || !ids.has(pair.call.video_id)) return [item];
			const { call, output } = pair;
			if (item.type === "function_call" && item.name === tool) return [call];
			if (item.type !== "function_call_output") return [item];
			return [{ type: `${call.type}_output`, execution: "client", call_id: call.call_id,
				...(call.type === "video_read_call" && { status: "completed" }), output: output ?? "Video read cancelled." }];
		});
		fitRequest(body.input, exchanges);
		return body;
	});

	// Pi 1.10 does not normalize native video calls. Observe the stream without changing its events.
	function observe(event: ProviderStreamEvent) {
		if (!native || event.provider !== native) return;
		const data = event.data as any;
		if (data?.type === "response.created") pending.clear();
		if (data?.type !== "response.output_item.done") return;
		const c = data.item;
		if (c?.type !== "video_metadata_call" && c?.type !== "video_read_call") return;
		if (c.file_id || (c.execution ?? "client") !== "client" || !c.call_id || !c.video_id || exchanges.has(c.call_id)) return;
		if (c.type === "video_read_call" && c.status !== "completed") return;
		pending.set(data.output_index, { ...c, execution: "client" });
	}

	pi.on("message_end", ({ message }, ctx) => {
		if (!native || message.role !== "assistant" || message.provider !== native) return;
		const provider = native;
		native = undefined;
		if (message.stopReason === "error" && /video_read|input_video_reference|unsupported video/i.test(message.errorMessage ?? "")) {
			rejected.add(provider);
			ctx.ui.notify("Provider refused native video. Retry to use sampled images instead.", "warning");
		}
		if (!pending.size || !["stop", "toolUse"].includes(message.stopReason)) return;
		const content = [...message.content];
		for (const [index, call] of [...pending].sort(([a], [b]) => a - b)) {
			exchanges.set(call.call_id, { call, provider });
			content.splice(index, 0, { type: "toolCall", id: call.call_id, name: tool, arguments: {
				video_id: call.video_id,
				...(call.start_seconds != null && { start_seconds: call.start_seconds }),
				...(call.end_seconds != null && { end_seconds: call.end_seconds }),
				...(call.frames && { fps: call.frames.fps }),
			} });
		}
		return { message: { ...message, content, stopReason: "toolUse" as const } };
	});

	pi.registerTool({
		name: tool, label: "Read video", defaultActive: false, executionMode: "sequential",
		description: "Inspect an attached [Video: name #id]. Use the id without #. Omit times for metadata. Specify a time range for sampled images. No audio in image mode.",
		parameters: Type.Object({ video_id: Type.String(), start_seconds: Type.Optional(Type.Number()), end_seconds: Type.Optional(Type.Number()), fps: Type.Optional(Type.Number()) }),
		async execute(id, args, signal, _update, ctx) {
			const video = videos.get(args.video_id);
			const pair = exchanges.get(id);
			const result = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} });
			if (!video || !active.has(video.id) || (pair && pair.call.video_id !== video.id)) {
				if (pair) pair.output = "Unknown video ID.";
				return result("Unknown video ID. Use an attached video from this conversation.");
			}
			if (pair?.call.type === "video_metadata_call" || (!pair && args.start_seconds == null)) {
				if (pair) pair.output = video.metadata;
				return result(JSON.stringify(video.metadata));
			}
			const segment = pair ? pair.call as Segment : { start_seconds: args.start_seconds!, end_seconds: args.end_seconds!,
				modalities: ["frames"], frames: { fps: args.fps ?? 1 } };
			try {
				const media = await readSegment(ctx.cwd, video, segment, signal);
				if (!pair) return { content: media.frames!.flatMap(f => [{ type: "text" as const, text: `${f.timestamp_seconds}s` },
					{ type: "image" as const, mimeType: "image/jpeg", data: f.image_url.split(",")[1] }]), details: {} };
				pair.output = media;
				return result(`${segment.start_seconds}–${segment.end_seconds}s: ${media.frames?.length ?? 0} frames${media.audio ? " and audio" : ""}.`);
			} catch (error) {
				signal?.throwIfAborted();
				const text = error instanceof Error ? error.message : "Video read failed.";
				if (pair) pair.output = text;
				return result(text);
			}
		},
	});
}
