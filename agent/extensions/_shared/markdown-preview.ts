import { getMarkdownTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { Markdown, truncateToWidth, type Component } from "@earendil-works/pi-tui";

type KeyHint = (keybinding: string, description: string) => string;

/**
 * Markdown that shows only its first `previewLines` rendered lines until the row is expanded.
 * Pass the render context's keyHint: an imported keyHint cannot see the user's keybindings.
 */
export function markdownPreview(text: string, expanded: boolean, theme: Theme, keyHint: KeyHint, previewLines = 8): Component {
	const markdown = new Markdown(text, 0, 0, getMarkdownTheme());
	return {
		render(width: number): string[] {
			const lines = markdown.render(width);
			if (expanded || lines.length <= previewLines) return lines;
			const hint = theme.fg("dim", `… ${lines.length - previewLines} more lines (${keyHint("app.tools.expand", "to expand")})`);
			return [...lines.slice(0, previewLines), truncateToWidth(hint, width)];
		},
		invalidate() {
			markdown.invalidate();
		},
	};
}
