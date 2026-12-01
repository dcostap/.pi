import { copyToClipboard, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { buildConversationTranscript } from "./_shared/conversation-transcript.ts";

export function parseMessageLimit(args: string): number | undefined | null {
  const trimmed = args.trim();
  if (!trimmed) return undefined;
  if (!/^[1-9]\d*$/.test(trimmed)) return null;

  const limit = Number(trimmed);
  return Number.isSafeInteger(limit) ? limit : null;
}

export default function (pi: ExtensionAPI) {
  pi.registerCommand("copy-all", {
    description:
      "Copy all previous user/assistant messages and summaries, or pass N to copy the last N messages",
    handler: async (args, ctx) => {
      const maxMessages = parseMessageLimit(args);
      if (maxMessages === null) {
        ctx.ui.notify("Usage: /copy-all [positive integer]", "warning");
        return;
      }

      const transcript = buildConversationTranscript(
        ctx.sessionManager.getBranch(),
        !ctx.isIdle(),
        maxMessages,
      );

      if (!transcript.text) {
        ctx.ui.notify("No user, assistant, or summary messages to copy", "info");
        return;
      }

      await copyToClipboard(transcript.text);
      ctx.ui.notify(`Copied ${transcript.sectionCount} sections to clipboard`, "info");
    },
  });
}
