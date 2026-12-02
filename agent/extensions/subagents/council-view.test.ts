import { expect, test } from "bun:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { CouncilRoom } from "./council-room.ts";
import { councilFooter, inspectCouncil } from "./council-view.ts";

const theme = { fg: (_: string, text: string) => text } as any;
const markdown = () => new Proxy({}, { get: () => (s: string) => s }) as any;
const roster = () => ({ state: "working", tool: "read — example.ts" });
const room = () =>
  new CouncilRoom(
    "Restore",
    ["Ada", "Bo"].map((id) => ({ id, name: id, cursor: 0 })),
  );
test("footer opens the clicked seat and does not show unpublished opening text", () => {
  const r = room();
  r.post("Ada", "secret opening");
  let seat;
  const widget = councilFooter(r, roster, theme, (id) => {
    seat = id;
  });
  expect(widget.render(80).join("\n")).not.toContain("secret");
  expect(widget.render(80).join("\n")).toContain("read — example.ts");
  widget.handleMouse({ type: "click", button: "left", y: 2 } as any);
  expect(seat).toBe("Bo");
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
  const quote = first.findIndex((line) => line.includes("↳ Ada · #1"));
  expect(quote).toBeGreaterThan(0);
  expect(first[quote + 1]).toContain("│ One");
  expect(view.handleMouse({ type: "click", button: "left", y: quote })).toEqual({ handled: true });
  const before = view.render(80);
  expect(before[3]).toContain("Ada  #1");
  r.post("chair", "Separate topic");
  const paused = view.render(80);
  expect(paused.slice(3, -1)).toEqual(before.slice(3, -1));
  expect(paused.at(-1)).toContain("1 new post");
  view.handleMouse({ type: "click", button: "left", y: paused.length - 1 });
  expect(view.render(80).join("\n")).toContain("Separate topic");
  expect(view.render(18).every((s: string) => visibleWidth(s) <= 18)).toBe(true);
  view.handleInput("tui.select.cancel");
  expect(dismissed).toBe(true);
  expect(r.phase).toBe("discussion");
});
