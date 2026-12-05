// pi's tools for one Antigravity conversation, served to `agy` as an MCP server on
// this computer's loopback (MCP streamable HTTP, JSON answers only). The same
// shape as Infinitary's acpToolServer.ts: each server has its own 256-bit key, and a
// request without the key, with another host, or with an origin is refused.
//
// The server does not run tools. Each call goes to `onCall`, which hands it to pi's
// agent loop and answers when pi delivers the tool result.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export type McpTool = { name: string; description: string; inputSchema: unknown };
export type McpContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
export type McpResult = { content: McpContent[]; isError?: boolean };

/** Tool arguments from `agy` are small; a larger body is refused. */
const MAX_BODY_CHARS = 16 * 1024 * 1024;

export class ToolServer {
	private readonly key = randomBytes(32).toString("hex");
	private server: Server | undefined;
	private port = 0;
	tools: McpTool[] = [];

	constructor(private readonly onCall: (name: string, args: Record<string, unknown>) => Promise<McpResult>) {}

	async start(): Promise<{ url: string; headers: Record<string, string> }> {
		if (!this.server) {
			const server = createServer((request, response) => {
				// A client that drops mid-request must not become an unhandled rejection in pi.
				this.handle(request, response).catch(() => {
					if (!response.headersSent) response.writeHead(400);
					response.end();
				});
			});
			await new Promise<void>((resolve, reject) => {
				server.once("error", reject);
				server.listen(0, "127.0.0.1", () => {
					server.off("error", reject);
					resolve();
				});
			});
			server.unref();
			this.port = (server.address() as AddressInfo).port;
			this.server = server;
		}
		return { url: `http://127.0.0.1:${this.port}/mcp`, headers: { Authorization: `Bearer ${this.key}` } };
	}

	stop(): void {
		const server = this.server;
		this.server = undefined;
		if (!server) return;
		server.closeAllConnections();
		server.close();
	}

	private allowed(request: IncomingMessage): boolean {
		if (request.headers.origin !== undefined) return false;
		if (request.headers.host !== `127.0.0.1:${this.port}`) return false;
		const given = Buffer.from(request.headers.authorization ?? "");
		const expected = Buffer.from(`Bearer ${this.key}`);
		return given.length === expected.length && timingSafeEqual(given, expected);
	}

	private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const path = (request.url ?? "").split("?")[0];
		if (path !== "/mcp") return void response.writeHead(404).end();
		if (!this.allowed(request)) return void response.writeHead(403).end();
		// Stateless: no server-sent stream to open and no session to end.
		if (request.method !== "POST") return void response.writeHead(405, { Allow: "POST" }).end();
		let body = "";
		request.setEncoding("utf8");
		for await (const chunk of request) {
			body += chunk;
			if (body.length > MAX_BODY_CHARS) return void response.writeHead(413, { Connection: "close" }).end();
		}
		let message: any;
		try {
			message = JSON.parse(body);
		} catch {
			return void response.writeHead(400).end();
		}
		const answers = Array.isArray(message)
			? (await Promise.all(message.map((item) => this.answer(item)))).filter((item) => item !== undefined)
			: await this.answer(message);
		if (answers === undefined || (Array.isArray(answers) && answers.length === 0)) return void response.writeHead(202).end();
		response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answers));
	}

	/** One JSON-RPC message; undefined for a notification. */
	private async answer(message: any): Promise<unknown> {
		if (!message || typeof message !== "object" || message.id === undefined || message.id === null) return undefined;
		const reply = (result: unknown) => ({ jsonrpc: "2.0", id: message.id, result });
		switch (message.method) {
			case "initialize":
				return reply({
					protocolVersion: typeof message.params?.protocolVersion === "string" ? message.params.protocolVersion : "2025-06-18",
					capabilities: { tools: {} },
					serverInfo: { name: "pi", version: "1.0.0" },
				});
			case "ping":
				return reply({});
			case "tools/list":
				return reply({ tools: this.tools });
			case "tools/call": {
				const name = String(message.params?.name ?? "");
				const args = message.params?.arguments && typeof message.params.arguments === "object" ? message.params.arguments : {};
				try {
					return reply(await this.onCall(name, args));
				} catch (caught) {
					return reply({ content: [{ type: "text", text: caught instanceof Error ? caught.message : String(caught) }], isError: true });
				}
			}
			default:
				return { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } };
		}
	}
}
