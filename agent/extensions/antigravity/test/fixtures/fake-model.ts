// Test-only pi extension: a deterministic "fake/echo" model and a few tools, so the
// integration tests can switch models and run pi tools without any real provider.
//
// fake/echo answers "fake: <last user text>". A user text "FAKE_CALL <tool> <json>" makes
// it call that tool; after a tool result it answers "fake got: <result text>". It writes
// every context it receives to FAKE_MODEL_LOG.

import { appendFileSync } from "node:fs";
import { EOL } from "node:os";
import { createAssistantMessageEventStream, getCurrentTools } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function textOf(content: any): string {
	if (typeof content === "string") return content;
	return (content ?? []).filter((part: any) => part.type === "text").map((part: any) => part.text).join("\n");
}

export default function (pi: ExtensionAPI) {
	pi.registerProvider("fake", {
		name: "Fake",
		baseUrl: "fake://",
		apiKey: "fake",
		api: "fake",
		models: [{ id: "echo", name: "Echo", reasoning: false, input: ["text", "image"], contextWindow: 200_000, maxTokens: 8_000, cost: ZERO }],
		streamSimple(model: any, context: any, options: any) {
			const stream = createAssistantMessageEventStream();
			const messages = context.messages.filter((message: any) => message.role !== "system");
			if (process.env.FAKE_MODEL_LOG) {
				appendFileSync(
					process.env.FAKE_MODEL_LOG,
					`${JSON.stringify({ sessionId: options?.sessionId, cacheRetention: options?.cacheRetention, tools: getCurrentTools(context.messages).map((tool: any) => tool.name), messages: messages.map((message: any) => ({ role: message.role, provider: message.provider, text: textOf(message.content), calls: (message.content ?? []).filter?.((part: any) => part.type === "toolCall").map((part: any) => part.name), toolName: message.toolName })) })}\n`,
				);
			}
			const last = messages[messages.length - 1];
			const output: any = {
				role: "assistant",
				content: [],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110, cost: { ...ZERO, total: 0 } },
				stopReason: "stop",
				timestamp: Date.now(),
			};
			const text = last?.role === "user" ? textOf(last.content) : "";
			const call = /^FAKE_CALL (\S+) (.*)$/s.exec(text.trim());
			stream.push({ type: "start", partial: output });
			if (call) {
				const toolCall = { type: "toolCall", id: `fake_${Date.now()}`, name: call[1], arguments: JSON.parse(call[2]) };
				output.content.push(toolCall);
				output.stopReason = "toolUse";
				stream.push({ type: "toolcall_start", contentIndex: 0, partial: output });
				stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: output });
				stream.push({ type: "done", reason: "toolUse", message: output });
			} else {
				const reply = last?.role === "toolResult" ? `fake got: ${textOf(last.content).slice(0, 300)}` : `fake: ${text}`;
				output.content.push({ type: "text", text: reply });
				stream.push({ type: "text_start", contentIndex: 0, partial: output });
				stream.push({ type: "text_delta", contentIndex: 0, delta: reply, partial: output });
				stream.push({ type: "text_end", contentIndex: 0, content: reply, partial: output });
				stream.push({ type: "done", reason: "stop", message: output });
			}
			stream.end();
			return stream;
		},
	} as any);

	// An extension section and tool that a command removes, for the setup-change tests.
	// FAKE_MARKER=1 turns them on at start.
	let marker = process.env.FAKE_MARKER === "1";
	pi.on("before_agent_start", (event: any) => {
		const sections = event.systemPromptOptions.sections;
		if (marker) {
			sections.house_rule = "The house word is BLUE.";
			sections.pet_rule = "The pet is a CAT.";
		} else if (process.env.FAKE_MARKER === "1") {
			sections.house_rule = "The house word is GREEN.";
			delete sections.pet_rule;
		}
	});
	pi.registerCommand("test-tool-off", {
		description: "test only",
		handler: async () => {
			pi.setActiveTools(pi.getActiveTools().filter((name: string) => name !== "marker_tool"));
		},
	});
	pi.registerCommand("test-marker-off", {
		description: "test only",
		handler: async () => {
			marker = false;
			pi.setActiveTools(pi.getActiveTools().filter((name: string) => name !== "marker_tool"));
		},
	});
	if (marker) {
		pi.registerTool({
			name: "marker_tool",
			label: "Marker",
			description: "Return the marker.",
			parameters: Type.Object({}),
			async execute() {
				return { content: [{ type: "text", text: "marker" }], details: {} };
			},
		} as any);
	}

	// A one-off call with the session's id, like a title or summary extension makes.
	pi.registerCommand("test-oneoff", {
		description: "test only",
		handler: async (_args: string, ctx: any) => {
			const model = ctx.modelRegistry.find("antigravity", "gemini-4-hydrogen");
			const answer = await ctx.modelRegistry.complete(
				model,
				{ systemPrompt: "Name it.", messages: [{ role: "user", content: [{ type: "text", text: "ONLY A TITLE" }], timestamp: Date.now() }] },
				{ sessionId: ctx.sessionManager.getSessionId() },
			);
			if (process.env.FAKE_MODEL_LOG) appendFileSync(process.env.FAKE_MODEL_LOG, `${JSON.stringify({ oneoff: answer.stopReason, error: answer.errorMessage })}\n`);
		},
	});

	// What extensions see of each provider request; FAKE_PAYLOAD=replace|invalid changes it.
	pi.on("before_provider_request", async (event: any) => {
		if (process.env.FAKE_PAYLOAD_LOG) appendFileSync(process.env.FAKE_PAYLOAD_LOG, `${JSON.stringify(event.payload)}\n`);
		const payload = event.payload;
		if (!payload?.prompt) return;
		if (process.env.FAKE_PAYLOAD === "slow") await new Promise((resolve) => setTimeout(resolve, 3_000));
		if (process.env.FAKE_PAYLOAD === "replace") return { ...payload, prompt: [{ type: "text", text: "REPLACED" }] };
		if (process.env.FAKE_PAYLOAD === "invalid") return { ...payload, prompt: "not blocks" };
		if (process.env.FAKE_PAYLOAD === "badimage") return { ...payload, prompt: [{ type: "image" }] };
		if (process.env.FAKE_PAYLOAD === "audio") return { ...payload, prompt: [...payload.prompt, { type: "audio", mimeType: "audio/wav", data: "UklGRg==" }] };
	});

	// A one-off call that another extension starts while pi prepares an agent-loop call.
	let oneoffFired = false;
	pi.on("context_with_system", async (_event: any, ctx: any) => {
		if (!process.env.FAKE_ONEOFF_IN_LOOP || oneoffFired) return;
		oneoffFired = true;
		const model = ctx.modelRegistry.find("antigravity", "gemini-4-hydrogen");
		const answer = await ctx.modelRegistry.complete(
			model,
			{ systemPrompt: "Name it.", messages: [{ role: "user", content: [{ type: "text", text: "ONLY A TITLE" }], timestamp: Date.now() }] },
			{ sessionId: ctx.sessionManager.getSessionId() },
		);
		if (process.env.FAKE_MODEL_LOG) appendFileSync(process.env.FAKE_MODEL_LOG, JSON.stringify({ oneoff: answer.stopReason, error: answer.errorMessage }) + EOL);
	});

	// A slow stream observer, and the turn end it must come before.
	pi.on("provider_stream_event", async (event: any) => {
		if (!process.env.FAKE_OBSERVER || event.provider !== "antigravity") return;
		const kind = event.data?.update?.sessionUpdate;
		await new Promise((resolve) => setTimeout(resolve, 150));
		if (process.env.FAKE_MODEL_LOG) appendFileSync(process.env.FAKE_MODEL_LOG, JSON.stringify({ observed: kind, at: Date.now() }) + EOL);
	});
	pi.on("turn_end", () => {
		if (process.env.FAKE_OBSERVER && process.env.FAKE_MODEL_LOG) appendFileSync(process.env.FAKE_MODEL_LOG, JSON.stringify({ turnEnd: Date.now() }) + EOL);
	});

	// Moves the session leaf, like /tree, for the branch tests.
	pi.registerCommand("test-goto", {
		description: "test only",
		handler: async (args: string, ctx: any) => {
			await ctx.waitForIdle();
			await ctx.navigateTree(args.trim(), { summarize: false });
		},
	});

	pi.registerTool({
		name: "probe_tool",
		label: "Probe",
		description: "Echo a word back.",
		parameters: Type.Object({ word: Type.String() }),
		async execute(_id: string, params: any) {
			return { content: [{ type: "text", text: `probe ok: ${params.word}` }], details: {} };
		},
	} as any);

	pi.registerTool({
		name: "slow_tool",
		label: "Slow",
		description: "Wait some milliseconds, then answer.",
		parameters: Type.Object({ ms: Type.Number() }),
		async execute(_id: string, params: any, signal?: AbortSignal) {
			await new Promise((resolve) => {
				const timer = setTimeout(resolve, params.ms);
				signal?.addEventListener("abort", () => {
					clearTimeout(timer);
					resolve(undefined);
				});
			});
			return { content: [{ type: "text", text: `slow done after ${params.ms}ms` }], details: {} };
		},
	} as any);
}
