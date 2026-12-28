import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createJiti } from "jiti";

test("malformed JSON-LD does not write to the console during parallel extraction", async (t) => {
	const jiti = createJiti(import.meta.url, {
		tryNative: false,
		virtualModules: { "@earendil-works/pi-coding-agent": { getAgentDir: () => "unused" } },
	});
	const { extractHtmlContent } = await jiti.import<typeof import("./fetch-url.ts")>(
		fileURLToPath(new URL("./fetch-url.ts", import.meta.url)),
	);
	const mocks = (["log", "warn", "error"] as const).map((name) => t.mock.method(console, name, () => {}));
	const spies = [console.log, console.warn, console.error];
	const html = `<html><head><title>Tyres</title><script type="application/ld+json">{"name": "broken</script></head>
		<body><article><h1>Tyres</h1><p>Recommended pressure is 2.3 bar.</p></article></body></html>`;

	const results = await Promise.all(
		Array.from({ length: 4 }, () => extractHtmlContent(html, "https://example.com/tyres")),
	);

	for (const result of results) {
		assert.equal(result.extractor, "defuddle");
		assert.match(result.content, /2\.3 bar/);
	}
	assert.deepEqual(mocks.map((mock) => mock.mock.callCount()), [0, 0, 0]);
	assert.deepEqual([console.log, console.warn, console.error], spies);
});
