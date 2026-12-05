// Unit tests for the loopback MCP server. Run: node --experimental-transform-types test/mcp.test.mjs

import assert from "node:assert/strict";
import { request } from "node:http";
import { ToolServer } from "../mcp.ts";

const unhandled = [];
process.on("unhandledRejection", (error) => unhandled.push(error));

const server = new ToolServer(async (name) => ({ content: [{ type: "text", text: `ran ${name}` }] }));
const { url, headers } = await server.start();
const post = (body) => fetch(url, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body });

const tests = {
	async "a call with the key works"() {
		const response = await post(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "x", arguments: {} } }));
		assert.equal((await response.json()).result.content[0].text, "ran x");
	},
	async "a request without the key is refused"() {
		const response = await fetch(url, { method: "POST", body: "{}" });
		assert.equal(response.status, 403);
	},
	async "an oversized body is refused and the server stays up"() {
		// The server answers 413 and closes; a client still sending may see the close instead.
		const status = await post("x".repeat(17 * 1024 * 1024)).then((response) => response.status, () => "closed");
		assert.ok(status === 413 || status === "closed", String(status));
		const response = await post(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" }));
		assert.equal(response.status, 200);
	},
	async "a client that drops mid-request causes no unhandled rejection"() {
		await new Promise((resolve) => {
			const target = new URL(url);
			const client = request({ host: target.hostname, port: target.port, path: target.pathname, method: "POST", headers: { ...headers, "content-length": "100000" } });
			client.on("error", () => resolve());
			client.write("{\"jsonrpc\":");
			setTimeout(() => {
				client.destroy();
				setTimeout(resolve, 300);
			}, 100);
		});
		assert.deepEqual(unhandled, []);
		const response = await post(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" })).catch((error) => { throw error.cause ?? error; });
		assert.equal(response.status, 200);
	},
};

let failed = 0;
for (const [name, test] of Object.entries(tests)) {
	try {
		await test();
		console.log(`ok   ${name}`);
	} catch (error) {
		failed++;
		console.log(`FAIL ${name}\n${error.stack}`);
	}
}
server.stop();
process.exitCode = failed ? 1 : 0;
