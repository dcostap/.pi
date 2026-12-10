import * as piCodingAgent from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getCapabilities, Image, Spacer, Text } from "@earendil-works/pi-tui";

// Monkey patch for Pi 1.6.0: show the images of a user message in the transcript.
//
// Pi draws a user message only from its text blocks and drops its image blocks. A prompt with an image, such as one
// that Anvil sends from the phone, then looks like text only, but the model gets the image. This patch adds each
// image below the message, like the images of a tool result. It follows Pi's "show images" setting and image width.
// If Pi changes addMessageToChat, the patch is off and shows a warning once.

const PATCHED = Symbol.for("user-message-images:patched");

type ImageBlock = { type: "image"; data: string; mimeType: string };

// Shared across extension reloads: the patched method outlives this extension instance.
const state = ((globalThis as any)[PATCHED] ??= {}) as { dim?: (text: string) => string };

export default function userMessageImages(pi: ExtensionAPI) {
	const proto = (piCodingAgent as any).InteractiveMode?.prototype;
	const original = proto?.addMessageToChat;

	pi.on("session_start", (_event, ctx) => {
		if (!ctx.hasUI) return;
		state.dim = (text) => ctx.ui.theme.fg("dim", text);
		if (typeof original !== "function") {
			ctx.ui.notify("user-message-images: Pi changed InteractiveMode.addMessageToChat. The patch is off.", "warning");
		}
	});

	if (typeof original !== "function" || original[PATCHED]) return;

	const patched = function (this: any, message: any, ...rest: unknown[]) {
		const result = original.call(this, message, ...rest);
		try {
			if (message?.role !== "user" || !Array.isArray(message.content)) return result;
			const images = message.content.filter((block: any): block is ImageBlock =>
				block?.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string");
			if (images.length === 0) return result;
			const chat = this.chatContainer;
			const show = this.settingsManager?.getShowImages?.() ?? true;
			const widthCells = this.settingsManager?.getImageWidthCells?.();
			const dim = state.dim ?? ((text: string) => text);
			if (!show || !getCapabilities().images) {
				if (chat.children.length > 0) chat.addChild(new Spacer(1));
				chat.addChild(new Text(dim(images.length === 1 ? "[image]" : `[${images.length} images]`), 1, 0));
				return result;
			}
			for (const image of images) {
				if (chat.children.length > 0) chat.addChild(new Spacer(1));
				chat.addChild(new Image(image.data, image.mimeType, { fallbackColor: dim }, { maxWidthCells: widthCells }));
			}
		} catch (error) {
			console.error("user-message-images:", error);
		}
		return result;
	};
	(patched as any)[PATCHED] = true;
	proto.addMessageToChat = patched;
}
