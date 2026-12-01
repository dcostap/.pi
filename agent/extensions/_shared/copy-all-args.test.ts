import { describe, expect, mock, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const copy = mock(async (_text: string) => {});
mock.module("@earendil-works/pi-coding-agent", () => ({ copyToClipboard: copy }));
const { default: register, parseMessageLimit } = await import("../copy-all.ts");

test("/copy-all sends the selected transcript to Pi's clipboard", async () => {
  const registerCommand = mock();
  register({ registerCommand } as unknown as ExtensionAPI);
  const [, command] = registerCommand.mock.calls[0];
  await command.handler("1", {
    sessionManager: { getBranch: () => ["old", "最新 — text"].map(content => ({
      type: "message", message: { role: "user", content },
    })) },
    isIdle: () => true,
    ui: { notify: mock() },
  });
  expect(copy).toHaveBeenCalledWith("USER:\n最新 — text");
});

describe("parseMessageLimit", () => {
  test("treats an omitted argument as unlimited", () => {
    expect(parseMessageLimit("")).toBeUndefined();
    expect(parseMessageLimit("   ")).toBeUndefined();
  });

  test("accepts one positive integer", () => {
    expect(parseMessageLimit("2")).toBe(2);
    expect(parseMessageLimit(" 12 ")).toBe(12);
  });

  test("rejects invalid limits and extra arguments", () => {
    expect(parseMessageLimit("0")).toBeNull();
    expect(parseMessageLimit("-2")).toBeNull();
    expect(parseMessageLimit("2 3")).toBeNull();
    expect(parseMessageLimit("9007199254740992")).toBeNull();
  });
});
