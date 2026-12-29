import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getCapabilities } from "@earendil-works/pi-tui";
import { linkMarkdownPaths } from "./_shared/file-links.ts";

const WIDGET_KEY = "message-file-links";

/** Show the existing files that Pi's messages name as terminal links. The saved message does not change. */
export default function messageFileLinks(pi: ExtensionAPI) {
	let cwd: string | undefined;
	let drawnBeforeStart = false;
	pi.on("session_start", (_event, ctx) => {
		cwd = ctx.cwd;
		if (!drawnBeforeStart || ctx.mode !== "tui") return;
		// Pi can draw a resumed session before this event, and keeps the lines. Only a widget factory receives the TUI.
		drawnBeforeStart = false;
		ctx.ui.setWidget(WIDGET_KEY, (tui) => {
			tui.invalidate();
			tui.requestRender();
			return { render: () => [], invalidate() {} };
		});
		ctx.ui.setWidget(WIDGET_KEY, undefined);
	});
	pi.on("session_shutdown", () => {
		cwd = undefined;
	});
	// A partial message changes with each token, so its paths link when it is complete.
	pi.registerMarkdownTransformer((markdown, { isStreaming }) => {
		if (cwd === undefined) drawnBeforeStart = true;
		if (cwd === undefined || isStreaming || !getCapabilities().hyperlinks) return markdown;
		return linkMarkdownPaths(markdown, cwd);
	}, { messageTypes: ["assistant"] });
}
