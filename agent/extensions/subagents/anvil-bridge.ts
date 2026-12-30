// What Anvil's Conversation shows of the managed subagents, and what it can do with one. Anvil's Pi extension asks
// on Pi's event bus. Without Anvil, nothing asks.
//
// `subagents:read` {id}        fills `agents` synchronously: a row for each agent. The agent `id` also has its live parts.
// `subagents:act` {id, action} sends `text` to an agent or stops it. It sets `accepted`, and calls `done(error?)`.
import type { SubagentManager } from "./index.ts";

export const ANVIL_READ_EVENT = "subagents:read";
export const ANVIL_ACT_EVENT = "subagents:act";

type AgentRecord = ReturnType<SubagentManager["get"]>;

export type ReadRequest = { id?: string; agents?: ReturnType<typeof agentRow>[] };
export type ActRequest = {
	id: string;
	action: "send" | "stop";
	text?: string;
	accepted: boolean;
	done: (error?: unknown) => void;
};

const oneLine = (text: string, max: number) => {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length <= max ? line : `${line.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
};

/** `managed`: this Pi runs the agent, so it takes messages here. The agents of a subagent belong to that subagent. */
export function agentRow(record: AgentRecord, options: { batch?: { title: string }; managed?: boolean; open?: boolean } = {}) {
	const active = record.state !== "cold";
	const status = active ? record.state : record.lastOutcome;
	const tools = [...record.activeTools.values()];
	const slash = record.modelRef.indexOf("/");
	const activity = active
		? tools.map((tool) => tool.description).join("; ") || record.recent.at(-1)?.text || ""
		: record.error ?? "";
	return {
		id: record.id,
		title: record.title,
		status,
		active,
		managed: options.managed === true,
		parent: record.parentAgentId,
		batch: record.batchId,
		batch_title: options.batch?.title,
		role: record.role,
		model: { provider: record.modelRef.slice(0, slash), id: record.modelRef.slice(slash + 1) },
		thinking: record.thinking,
		cwd: record.cwd,
		activity: oneLine(activity, 160),
		created_at: record.createdAt,
		started_at: record.startedAt,
		settled_at: record.settledAt,
		usage: { input: record.usage.input, output: record.usage.output, cache_read: record.usage.cacheRead,
			cache_write: record.usage.cacheWrite, cache_hit: record.usage.latestCacheHitRate },
		cost: record.usage.cost,
		context_tokens: record.contextTokens,
		context_window: record.contextWindow,
		todo: record.todoStatus && { completed: record.todoStatus.completed, total: record.todoStatus.total, current: record.todoStatus.current?.text },
		session_file: record.sessionFile,
		...(options.open ? {
			text: record.liveText || undefined,
			tools: [...record.activeTools].map(([id, tool]) => ({ id, name: tool.name, since: tool.startedAt })),
		} : {}),
	};
}

export function actOnAgent(manager: Pick<SubagentManager, "list" | "send" | "stop">, request: ActRequest): void {
	if (!manager.list().some((record) => record.id === request.id && !record.council)) return;
	if (request.action === "send") {
		request.accepted = true;
		manager.send(request.id, request.text ?? "").then(() => request.done(), (error) => request.done(error));
	} else if (request.action === "stop") {
		request.accepted = true;
		// A coordinator can need a minute to stop its own agents. The rows show when it ends.
		manager.stop([request.id]).catch(() => {});
		request.done();
	}
}
