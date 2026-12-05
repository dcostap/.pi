import { expect, test } from "bun:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { CouncilRoom } from "./council-room.ts";
import { councilFooter, inspectCouncil } from "./council-view.ts";

const dim = (text: string) => `\x1b[90m${text}\x1b[39m`;
const theme = { fg: (color: string, text: string) => color === "dim" ? dim(text) : text } as any;
const markdown = () => new Proxy({}, { get: () => (s: string) => s }) as any;
const roster = () => ({ state: "working", tool: "read — example.ts" });
const room = () =>
  new CouncilRoom("Restore", [
    { id: "Ada", name: "Ada", cursor: 0, model: "test/one", thinking: "high" },
    { id: "Bo", name: "Bo", cursor: 0, model: "test/two", thinking: "off" },
  ]);
test("footer opens the clicked seat and does not show unpublished opening text", () => {
  const r = room();
  r.post("Ada", "secret opening");
  let seat;
  const widget = councilFooter(r, roster, theme, (id) => {
    seat = id;
  });
  const lines = widget.render(80);
  expect(lines.join("\n")).not.toContain("secret");
  expect(lines[1]).toContain(`Ada${dim("  test/one [high]")}  working`);
  expect(lines[2]).toContain(`Bo${dim("  test/two [off]")}`);
  expect(lines[1]).toContain("read — example.ts");
  widget.handleMouse({ type: "click", button: "left", y: 2 } as any);
  expect(seat).toBe("Bo");
  r.post("Bo", "Public opening");
  expect(widget.render(80).at(-1)).toContain(`#2 Bo${dim("  test/two [off]")}: Public opening`);
  expect(widget.render(18).every((s) => visibleWidth(s) <= 18)).toBe(true);
});
test("footer accepts legacy seats without model details", () => {
  const r = new CouncilRoom("Old council", [{ id: "Ada", name: "Ada", cursor: 0 }]);
  const lines = councilFooter(r, roster, theme, () => {}).render(80);
  expect(lines[1]).toContain("Ada  working");
  expect(lines[1]).not.toContain("undefined");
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
