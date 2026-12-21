import assert from "node:assert/strict";
import test from "node:test";
import { decodeBody, readResponseBuffer, readResponseText, ResponseSizeLimitError } from "./response-body.ts";

test("rejects a declared Content-Length before reading", async () => {
	const response = new Response("small", { headers: { "Content-Length": "100" } });
	await assert.rejects(() => readResponseBuffer(response, 10, "fixture"), ResponseSizeLimitError);
});

test("enforces the limit while streaming when Content-Length is absent", async () => {
	const response = new Response(
		new ReadableStream({
			start(controller) {
				controller.enqueue(new Uint8Array(8));
				controller.enqueue(new Uint8Array(8));
				controller.close();
			},
		}),
	);
	await assert.rejects(() => readResponseBuffer(response, 10, "fixture"), ResponseSizeLimitError);
});

test("returns bounded text unchanged", async () => {
	assert.equal(await readResponseText(new Response("hello"), 10), "hello");
});

test("decodes the declared charset", async () => {
	const latin1 = Buffer.from("cami\xf3n, a\xf1o", "latin1");
	const response = new Response(latin1, { headers: { "Content-Type": "text/html; charset=ISO-8859-1" } });
	assert.equal(await readResponseText(response, 100), "camión, año");
	const page = Buffer.concat([Buffer.from('<meta http-equiv="Content-Type" content="text/html; charset=windows-1252">'), latin1]);
	assert.match(decodeBody(page, "text/html"), /camión, año$/);
	assert.match(decodeBody(Buffer.from('<meta charset="utf-8">año →'), "text/html"), /año →$/);
	assert.equal(decodeBody(Buffer.from([0x82, 0xa0]), "text/plain; charset=Shift_JIS"), "あ");
});

test("prefers a BOM and falls back to UTF-8", () => {
	assert.equal(decodeBody(Buffer.from("\ufeffaño"), "text/plain; charset=iso-8859-1"), "año");
	assert.equal(decodeBody(Buffer.from("año"), "text/plain"), "año");
	assert.equal(decodeBody(Buffer.from("año"), "text/plain; charset=no-such-charset"), "año");
});
