import assert from "node:assert/strict";
import { test } from "bun:test";
import { CURSOR_MARKER, getKeybindings, TuiMainScreen, visibleWidth } from "@earendil-works/pi-tui";
import selectionEditor from "../selection-editor";

function prompt() {
	const events: Record<string, Function> = {};
	selectionEditor({ on(key: string, handler: Function) { events[key] = handler; }, getCommands: () => [] } as any);
	const tui = new TuiMainScreen({ rows: 40, columns: 100, write() {}, showCursor() {}, hideCursor() {}, stop() {} } as any);
	let editor: any;
	events.session_start({}, { ui: {
		getEditorText: () => "",
		theme: { fg: (_: string, text: string) => `\x1b[36m${text}\x1b[39m` },
		setEditorComponent(factory: Function) { editor = factory(tui, { borderColor: (text: string) => text }, getKeybindings()); },
	} });
	editor.focused = true;
	return { editor, close() { events.session_shutdown(); tui.stop(); } };
}

test("media paths light up in the editor without changing the draft, cursor or wrapping", () => {
	const { editor, close } = prompt();
	try {
		const path = '@"C:\\Users\\Dario Costa\\Documents\\demo clip.mp4"';
		const draft = `Watch ${path}, then @notes.MP3.`;
		editor.setText(draft);
		const rows = editor.render(100);
		assert.match(rows[0], /🎬 Video/);
		assert.match(rows[0], /🎧 Audio/);
		assert.ok(rows[1].includes(`\x1b[36m${path}\x1b[39m`));
		assert.ok(rows[1].includes("\x1b[36m@notes.MP3\x1b[39m."));
		assert.equal(editor.getText(), draft);
		for (let n = 0; n < 21; n++) editor.handleInput("\x1b[D");
		const narrow = editor.render(24);
		assert.ok(narrow.every((row: string) => visibleWidth(row) <= 24));
		assert.equal(narrow.join("").split(CURSOR_MARKER).length, 2);
		assert.ok(narrow.slice(1, -1).filter((row: string) => row.includes("\x1b[36m")).length >= 2);
		editor.handleInput("\x01");
		assert.match(editor.render(100)[1], /\x1b\[7m/);
		assert.equal(editor.getText(), draft);
	} finally { close(); }
});

test("bad quotes and ordinary filenames do not look like attachments", () => {
	const { editor, close } = prompt();
	try {
		for (const text of ['"@C:\\Dario Costa\\demo.mp4"', '@"demo.mp4', 'plain.mp4', '@demo.mp4.bak', 'me@demo.mp4', '@https://example.com/a.mp4']) {
			editor.setText(text);
			assert.doesNotMatch(editor.render(100).join(""), /🎬|🎧|\x1b\[36m/);
		}
	} finally { close(); }
});

test("the badge changes as the closing quote is typed and erased", () => {
	const { editor, close } = prompt();
	try {
		editor.setText("Check this:\n@'東京 demo.webm");
		assert.doesNotMatch(editor.render(80)[0], /WebM/);
		editor.handleInput("'");
		assert.match(editor.render(80)[0], /📎 WebM/);
		// Pi needs two text cells plus a cursor cell for a full-width character.
		for (let width = 3; width <= 40; width++) assert.equal(visibleWidth(editor.render(width)[0]), width);
		editor.handleInput("\x7f");
		assert.doesNotMatch(editor.render(80)[0], /WebM/);
	} finally { close(); }
});
