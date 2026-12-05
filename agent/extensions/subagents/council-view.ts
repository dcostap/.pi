import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  Markdown,
  matchesKey,
  truncateToWidth,
  type MarkdownTheme,
  type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { CouncilRoom } from "./council-room.ts";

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

export function councilFooter(
  room: CouncilRoom,
  roster: Roster,
  theme: Theme,
  open: (id?: string) => void,
) {
  return {
    invalidate() {},
    render(width: number) {
      const last = room.posts.at(-1);
      return [
        theme.fg("accent", ` ╭─ Council · ${flat(room.title)}`) +
          theme.fg("dim", `   ${room.posts.length} posts`),
        ...room.seats.map((s) => {
          const r = roster(s.id);
          return ` │ ${participant(room, s.id, theme)}  ${theme.fg("muted", flat(s.absent ?? r.state))}  ${theme.fg("dim", flat(r.tool))}`;
        }),
        theme.fg("accent", " ╰─ ") + (last
          ? `#${last.id} ${participant(room, last.author, theme)}${last.reply_to ? ` → #${last.reply_to}` : ""}: ${flat(last.text)}`
          : "Independent openings"),
      ].map((l) => truncateToWidth(l, width));
    },
    handleMouse(e: TuiMouseEvent) {
      if (e.type === "click" && e.button === "left") {
        open(room.seats[e.y - 1]?.id);
        return { handled: true };
      }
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
