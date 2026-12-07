import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AssistantMessageComponent, getMarkdownTheme, initTheme, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { imagePaths, install } from "./index.ts";

initTheme("dark");

// A 1x1 PNG.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==", "base64");
const cwd = mkdtempSync(join(tmpdir(), "image-paths-"));
mkdirSync(join(cwd, "shots"));
mkdirSync(join(cwd, "with space"));
for (const name of ["a.png", "shots/b.JPG", "with space/c.webp"]) writeFileSync(join(cwd, name), PNG);
writeFileSync(join(cwd, "notes.txt"), "x");
afterAll(() => rmSync(cwd, { recursive: true, force: true }));

test("finds absolute, relative and quoted image paths that exist", () => {
	const text = `See ${join(cwd, "a.png")}, then shots/b.JPG. Also \`with space/c.webp\` and ./a.png again.
Missing: gone.png, notes.txt, [link](shots/b.JPG)`;
	expect(imagePaths(text, cwd)).toEqual([join(cwd, "a.png"), join(cwd, "shots", "b.JPG"), join(cwd, "with space", "c.webp")]);
	// A quoted command still shows the image paths in it.
	expect(imagePaths("`open shots/b.JPG` and don't miss a.png, isn't it", cwd)).toEqual([join(cwd, "shots", "b.JPG"), join(cwd, "a.png")]);
});

test("shows at most four images", () => {
	for (let index = 0; index < 6; index++) writeFileSync(join(cwd, `n${index}.png`), PNG);
	expect(imagePaths("n0.png n1.png n2.png n3.png n4.png n5.png", cwd)).toHaveLength(4);
});

test("user and assistant messages show their images under the text, and restore removes the patch", () => {
	const restore = install({ cwd, widthCells: 20 });
	const user = new UserMessageComponent("look at a.png", getMarkdownTheme());
	const assistant = new AssistantMessageComponent(undefined, false, getMarkdownTheme());
	assistant.updateContent({ role: "assistant", content: [{ type: "text", text: "Saved to shots/b.JPG" }] } as never);
	const plain = new UserMessageComponent("no images here", getMarkdownTheme());
	const plainLines = plain.render(40).length;
	const userLines = user.render(40);
	const assistantLines = assistant.render(40);
	restore();
	expect(userLines.length).toBeGreaterThan(user.render(40).length);
	expect(assistantLines.length).toBeGreaterThan(assistant.render(40).length);
	expect(plain.render(40)).toHaveLength(plainLines);
});
