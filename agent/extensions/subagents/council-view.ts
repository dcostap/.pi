import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  Markdown,
  matchesKey,
  mixColors,
  rgbColor,
  truncateToWidth,
  visibleWidth,
  type Color,
  type MarkdownTheme,
  type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { CouncilRoom, type Seat } from "./council-room.ts";

export type Roster = (id: string) => { state: string; tool: string };
const flat = (s: string) => s.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ");
const palette = ["accent", "success", "warning", "toolTitle"] as const;

function participant(room: CouncilRoom, id: string, theme: Theme) {
  const index = room.seats.findIndex((s) => s.id === id);
  const seat = room.seats[index];
  const name = theme.fg(palette[(index + 1) % palette.length]!, flat(seat?.name ?? room.name(id)));
  return seat?.model && seat.thinking
    ? name + theme.fg("dim", `  ${flat(seat.model)} [${flat(seat.thinking)}]`)
    : name;
}

const SPIN = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
const GLOW_MS = 1500;
const wood = {
  dark: rgbColor(50, 32, 20),
  light: rgbColor(124, 86, 53),
  rim: rgbColor(168, 122, 78),
  shadow: rgbColor(58, 38, 24),
  text: rgbColor(238, 222, 192),
  faint: rgbColor(176, 145, 108),
  gold: rgbColor(240, 192, 72),
};
type Run = { text: string; fg?: Color; bold?: boolean };
const graphemes = new Intl.Segmenter();
const busy = (state: string) => /running|working|starting/.test(state);

/** Seats sit on both long sides of a wooden table. Pi, the chair, has no seat. */
export function councilFooter(
  room: CouncilRoom,
  roster: Roster,
  theme: Theme,
  open: (id?: string) => void,
  requestRender: () => void = () => {},
) {
  let seen = room.posts.length,
    postedAt = 0,
    rows: Seat[][] = [];
  let slots = { x: 0, w: 1 };
  const tick = setInterval(() => {
    if (Date.now() - postedAt < GLOW_MS || room.seats.some((s) => !s.absent && busy(roster(s.id).state)))
      requestRender();
  }, 100);
  tick.unref?.();
  const seatColor = (id: string): Color => {
    const i = room.seats.findIndex((s) => s.id === id);
    return mixColors(theme.colors[palette[(i + 1) % palette.length]!], wood.text, 0.3);
  };
  // Lit from above: the middle of the table is lighter than its ends.
  const surface = (x: number, w: number, lift: number) => {
    const t = 1 - Math.abs((2 * x) / Math.max(1, w - 1) - 1) ** 2;
    return mixColors(wood.dark, wood.light, Math.round(t * 8) / 8 * (0.75 + lift));
  };
  const paint = (cells: { ch: string; fg?: Color; bg?: Color; bold?: boolean }[]) => {
    let out = "",
      run = "",
      key = "",
      style = {};
    for (const c of [...cells, { ch: "" }]) {
      const k = JSON.stringify([c.fg, c.bg, c.bold]);
      if (k !== key) {
        if (run) out += theme.style(run, style);
        run = "";
        key = k;
        style = { fg: c.fg, bg: c.bg, bold: c.bold };
      }
      run += c.ch;
    }
    return out;
  };
  // One row of tabletop. Text runs are cut with an ellipsis to fit.
  const top = (w: number, lift: number, left: Run[], right: Run[] = [], glow = 0) => {
    const cells: { ch: string; fg?: Color; bold?: boolean }[] = [];
    const put = (runs: Run[], max: number) => {
      const all = runs.map((r) => ({ ...r, text: flat(r.text) }));
      const cut = all.reduce((n, r) => n + visibleWidth(r.text), 0) > max;
      let used = 0;
      out: for (const r of all)
        for (const { segment } of graphemes.segment(r.text)) {
          const g = visibleWidth(segment);
          if (used + g > max - (cut ? 1 : 0)) break out;
          cells.push({ ch: segment, fg: r.fg, bold: r.bold }, ...Array(Math.max(0, g - 1)).fill({ ch: "" }));
          used += g;
        }
      if (cut) cells.push({ ch: "…", fg: wood.faint });
    };
    const rightWidth = visibleWidth(right.map((r) => r.text).join(""));
    cells.push({ ch: " " }, { ch: " " });
    // Text fills columns 2 to w - 3. Two spaces keep the right text apart.
    put(left, Math.max(0, rightWidth ? w - 6 - rightWidth : w - 4));
    while (cells.length < w - 2 - rightWidth) cells.push({ ch: " " });
    put(right, rightWidth);
    while (cells.length < w - 1) cells.push({ ch: " " });
    return (
      theme.style("▐", { fg: surface(0, w, lift) }) +
      paint(
        cells.slice(1).map((c, i) => {
          const bg = surface(i + 1, w, lift);
          return { ...c, fg: c.fg ?? wood.text, bg: glow ? mixColors(bg, wood.rim, glow * 0.6) : bg };
        }),
      ) +
      theme.style("▌", { fg: surface(w - 1, w, lift) })
    );
  };
  // A rim edge. Objects on the rim sit in front of their seats.
  const rim = (w: number, upper: boolean, seats: Seat[], mark: (s: Seat) => Run | undefined) => {
    const cells = Array.from({ length: w }, (_, x) => ({
      ch: x === 0 ? (upper ? "▗" : "▝") : x === w - 1 ? (upper ? "▖" : "▘") : upper ? "▄" : "▀",
      fg: upper ? mixColors(surface(x, w, 0.25), wood.rim, 0.5) : wood.shadow,
    })) as { ch: string; fg?: Color; bg?: Color; bold?: boolean }[];
    seats.forEach((s, i) => {
      const m = mark(s);
      const x = slots.x + i * slots.w;
      if (m && x < w - 1)
        cells[x] = { ch: m.text, fg: m.fg, bold: true, bg: upper ? surface(x, w, 0.25) : wood.shadow };
    });
    return paint(cells);
  };
  const seatLines = (seats: Seat[], width: number) => {
    const lines = ["", ""];
    seats.forEach((s, i) => {
      const r = roster(s.id);
      const state = s.absent ?? r.state;
      const glyph = s.absent
        ? theme.fg("dim", "✕")
        : busy(state)
          ? theme.style(SPIN[Math.floor(Date.now() / 100) % SPIN.length]!, { fg: seatColor(s.id) })
          : theme.fg("muted", "○");
      const name = flat(s.name);
      const id = (s.absent ? theme.fg("dim", name) : theme.style(name, { fg: seatColor(s.id), bold: busy(state) })) +
        (s.model && s.thinking ? theme.fg("dim", `  ${flat(s.model.split("/").at(-1)!)} [${flat(s.thinking)}]`) : "");
      const w = Math.min(slots.w, width - slots.x - i * slots.w);
      if (w < 1) return;
      const pad = (text: string) => truncateToWidth(text, w - 1, "…", true) + " ";
      lines[0] += pad(`${glyph} ${id}`);
      lines[1] += pad(`  ${theme.fg("muted", flat(state))}  ${theme.fg("dim", flat(r.tool))}`);
    });
    return lines.map((l) => " ".repeat(slots.x) + l);
  };
  return {
    invalidate() {},
    dispose() {
      clearInterval(tick);
    },
    render(width: number) {
      if (room.posts.length !== seen) {
        seen = room.posts.length;
        postedAt = Date.now();
      }
      const w = Math.max(8, width);
      const half = Math.ceil(room.seats.length / 2);
      rows = [room.seats.slice(0, half), room.seats.slice(half)];
      slots = { x: 2, w: Math.max(1, Math.floor((w - 4) / Math.max(1, half))) };
      const last = room.posts.at(-1);
      const holder = room.phase === "discussion" ? last?.author : undefined;
      const mark = (s: Seat): Run | undefined =>
        room.phase === "opening" && s.opening
          ? { text: "✉", fg: wood.text }
          : s.id === holder
            ? { text: "◆", fg: wood.gold }
            : undefined;
      const sealed = room.seats.filter((s) => s.opening).length;
      const live = room.seats.filter((s) => !s.absent).length;
      const glow = Math.max(0, 1 - (Date.now() - postedAt) / GLOW_MS);
      const floor: Run[] = last
        ? [
            { text: `#${last.id} `, fg: wood.faint },
            { text: room.name(last.author), fg: seatColor(last.author), bold: true },
            { text: last.reply_to ? ` → #${last.reply_to}` : "", fg: wood.faint },
            { text: `  ${last.text}` },
          ]
        : [{ text: `Sealed openings · ${sealed} of ${live} in`, fg: wood.faint }];
      const lines = [
        ...seatLines(rows[0]!, w),
        rim(w, true, rows[0]!, mark),
        top(w, 0.25, [{ text: room.title, bold: true }], [
          { text: `${room.posts.length} posts${room.phase === "closed" ? " · closed" : ""}`, fg: wood.faint },
        ]),
        top(w, 0, floor, [], glow),
        rim(w, false, rows[1]!, mark),
        ...(rows[1]!.length ? seatLines(rows[1]!, w) : []),
      ];
      return lines.map((l) => truncateToWidth(l, width));
    },
    handleMouse(e: TuiMouseEvent) {
      if (e.type !== "click" || e.button !== "left") return;
      const row = e.y < 2 ? rows[0] : e.y > 5 ? rows[1] : undefined;
      open(row?.[Math.floor((e.x - slots.x) / slots.w)]?.id);
      return { handled: true };
    },
  };
}

export async function inspectCouncil(
  ctx: ExtensionContext,
  room: CouncilRoom,
  markdownTheme: () => MarkdownTheme,
  member?: string,
) {
  if (ctx.mode !== "tui") return;
  await ctx.ui.custom<void>(
    (tui, theme, keys, done) => {
      let target = room.posts.findLast((p) => p.author === member)?.id;
      let live = !target,
        seen = room.posts.length,
        top = 0,
        page = 1,
        cachedWidth = -1;
      const lines: { text: string; id: number; link?: number }[] = [];
      const starts: number[] = [];
      const end = () => Math.max(0, lines.length - page);
      const scroll = (n: number) => {
        if (!Number.isFinite(n)) return;
        top = Math.min(end(), Math.max(0, top + Math.trunc(n)));
        live = top === end();
      };
      const jump = (id?: number) => {
        if (id !== undefined && starts[id - 1] !== undefined) {
          top = Math.min(end(), starts[id - 1]!);
          live = false;
        }
      };
      return {
        invalidate() {
          cachedWidth = -1;
        },
        render(width: number) {
          const w = Math.max(1, width - 6);
          if (width !== cachedWidth) {
            if (!live) target ??= lines[top]?.id;
            starts.length = lines.length = 0;
            cachedWidth = width;
          }
          // Posts never change after publication. Only lay out new posts on arrival.
          for (let i = starts.length; i < room.posts.length; i++) {
            const p = room.posts[i]!;
            starts.push(lines.length);
            const line = (text: string, link?: number) => lines.push({ text, link, id: p.id });
            line(participant(room, p.author, theme) + theme.fg("dim", `  #${p.id}`));
            const parent = p.reply_to ? room.posts[p.reply_to - 1] : undefined;
            if (parent) {
              line(
                `  ↳ ${participant(room, parent.author, theme)} · #${parent.id}`,
                parent.id,
              );
              const excerpt = parent.text.trim().split(/\n\s*\n/, 1)[0]!;
              line(
                theme.fg("muted", `  │ ${truncateToWidth(flat(excerpt), Math.max(1, w - 4))}`),
                parent.id,
              );
            }
            line("");
            for (const text of new Markdown(p.text, 0, 0, markdownTheme()).render(w)) line(text);
            line("");
            line(theme.fg("dim", "─".repeat(w)));
            line("");
          }
          page = Math.max(1, Math.floor(tui.terminal.rows * 0.88) - 4);
          if (target !== undefined) {
            jump(target);
            target = undefined;
          }
          if (live) {
            top = end();
            seen = room.posts.length;
          } else top = Math.min(top, end());
          const body = lines.slice(top, top + page).map((l) => l.text);
          if (!lines.length) body.push(theme.fg("muted", "Waiting for independent openings…"));
          while (body.length < page) body.push("");
          const unread = room.posts.length - seen;
          return [
            theme.fg(
              "muted",
              `Council · ${room.posts.length} posts${room.phase === "closed" ? " · closed" : ""}`,
            ),
            theme.fg("accent", flat(room.title)),
            "",
            ...body,
            unread
              ? theme.fg("accent", `↓ ${unread} new ${unread === 1 ? "post" : "posts"} · End`)
              : theme.fg("dim", "↑↓ scroll   ← parent   End latest   Esc close"),
          ].map((s) => truncateToWidth(`   ${s}`, width, "…", true));
        },
        handleInput(d: string) {
          if (keys.matches(d, "tui.select.cancel")) return done();
          if (matchesKey(d, "end")) live = true;
          else if (matchesKey(d, "home")) {
            top = 0;
            live = false;
          } else if (matchesKey(d, "pageUp")) scroll(-page);
          else if (matchesKey(d, "pageDown")) scroll(page);
          else if (keys.matches(d, "tui.select.up")) scroll(-1);
          else if (keys.matches(d, "tui.select.down")) scroll(1);
          else if (matchesKey(d, "left")) jump(room.posts[(lines[top]?.id ?? 0) - 1]?.reply_to);
          else return;
          tui.requestRender();
        },
        handleMouse(e: TuiMouseEvent) {
          if (e.type === "wheel") scroll(e.wheelDelta ?? 0);
          else if (e.type === "click" && e.button === "left") {
            if (e.y === page + 3 && room.posts.length > seen) live = true;
            else if (e.y >= 3 && e.y < page + 3 && lines[top + e.y - 3]?.link)
              jump(lines[top + e.y - 3]!.link);
            else return;
          } else return;
          tui.requestRender();
          return { handled: true };
        },
      };
    },
    { overlay: true, overlayOptions: { width: 82, margin: 1, anchor: "center" } },
  );
}
