import { expect, test } from "bun:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { CouncilRoom } from "./council-room.ts";
import { councilFooter, inspectCouncil } from "./council-view.ts";

const dim = (text: string) => `\x1b[90m${text}\x1b[39m`;
const theme = {
  fg: (color: string, text: string) => color === "dim" ? dim(text) : text,
  style: (text: string) => text,
  colors: new Proxy({}, { get: () => ({ kind: "rgb", r: 1, g: 2, b: 3 }) }),
} as any;
const markdown = () => new Proxy({}, { get: () => (s: string) => s }) as any;
const roster = () => ({ state: "working", tool: "read — example.ts" });
const room = () =>
  new CouncilRoom("Restore", [
    { id: "Ada", name: "Ada", cursor: 0, model: "test/one", thinking: "high" },
    { id: "Bo", name: "Bo", cursor: 0, model: "test/two", thinking: "off" },
  ]);
test("footer seats members around the table, seals openings, and opens the clicked seat", () => {
  const r = room();
  r.post("Ada", "secret opening");
  let seat: string | undefined = "none";
  const widget = councilFooter(r, roster, theme, (id) => {
    seat = id;
  });
  const lines = widget.render(80);
  expect(lines.join("\n")).not.toContain("secret");
  expect(lines[0]).toContain(`Ada${dim("  one [high]")}`);
  expect(lines[1]).toContain("working");
  expect(lines[1]).toContain("read — example.ts");
  expect(lines[2]).toContain("✉");
  expect(lines[3]).toContain("Restore");
  expect(lines[4]).toContain("Sealed openings · 1 of 2 in");
  expect(lines[6]).toContain(`Bo${dim("  two [off]")}`);
  widget.handleMouse({ type: "click", button: "left", x: 4, y: 6 } as any);
  expect(seat).toBe("Bo");
  widget.handleMouse({ type: "click", button: "left", x: 4, y: 3 } as any);
  expect(seat).toBeUndefined();
  r.post("Bo", "Public opening");
  const talk = widget.render(80).map(stripTerminalSequences);
  expect(talk[4]).toContain("#2 Bo  Public opening");
  expect(talk[5]).toContain("◆");
  expect(talk.join("\n")).not.toContain("✉");
  expect(widget.render(18).every((s) => visibleWidth(s) <= 18)).toBe(true);
  widget.dispose();
});
test("footer accepts legacy seats without model details", () => {
  const r = new CouncilRoom("Old council", [{ id: "Ada", name: "Ada", cursor: 0 }]);
  const widget = councilFooter(r, roster, theme, () => {});
  const lines = widget.render(80);
  widget.dispose();
  expect(lines).toHaveLength(6);
  expect(lines[0]).toContain("Ada");
  expect(lines.join("\n")).not.toContain("undefined");
});
test("popup jumps from a quoted reply, holds the reader's place, and follows new posts on request", async () => {
  const r = room();
  r.post("Ada", "One");
  r.post("Bo", "Two");
  r.post("Ada", "Answer", 1);
  let view: any;
  let dismissed = false;
  await inspectCouncil(
    {
      mode: "tui",
      ui: {
        custom(factory: Function) {
          view = factory(
            { terminal: { rows: 24 }, requestRender() {} },
            theme,
            {
              matches(d: string, action: string) {
                return d === action;
              },
            },
            () => {
              dismissed = true;
            },
          );
        },
      },
    } as any,
    r,
    markdown,
  );
  const first = view.render(80) as string[];
  const quote = first.findIndex((line) => line.includes(`↳ Ada${dim("  test/one [high]")} · #1`));
  expect(quote).toBeGreaterThan(0);
  expect(first[quote + 1]).toContain("│ One");
  expect(view.handleMouse({ type: "click", button: "left", y: quote })).toEqual({ handled: true });
  const before = view.render(80);
  expect(before[3]).toContain(`Ada${dim("  test/one [high]")}`);
  expect(stripTerminalSequences(before[3])).toContain("[high]  #1");
  r.post("chair", "Separate topic");
  const paused = view.render(80);
  expect(paused.slice(3, -1)).toEqual(before.slice(3, -1));
  expect(paused.at(-1)).toContain("1 new post");
  view.handleMouse({ type: "click", button: "left", y: paused.length - 1 });
  const latest = view.render(80).map(stripTerminalSequences).join("\n");
  expect(latest).toContain("Pi  #4");
  expect(latest).toContain("Separate topic");
  expect(view.render(18).every((s: string) => visibleWidth(s) <= 18)).toBe(true);
  view.handleInput("tui.select.cancel");
  expect(dismissed).toBe(true);
  expect(r.phase).toBe("discussion");
});
