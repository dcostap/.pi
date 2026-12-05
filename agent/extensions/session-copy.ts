import { copyToClipboard, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.registerCommand("session-copy", {
    description: "Copy session file and ID to clipboard",
    handler: async (_args, ctx) => {
      const file = ctx.sessionManager.getSessionFile() ?? "In-memory";
      const id = ctx.sessionManager.getSessionId();
      await copyToClipboard(`File: ${file}\nID: ${id}`);
      ctx.ui.notify("Copied session info to clipboard", "info");
    },
  });
}
