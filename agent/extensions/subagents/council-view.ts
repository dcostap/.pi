import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  Markdown,
  matchesKey,
  truncateToWidth,
  type MarkdownTheme,
  type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { CouncilRoom, type Post } from "./council-room.ts";

export type Roster = (id: string) => { state: string; tool: string };
const flat = (s: string) => s.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ");
const palette = ["accent", "success", "warning", "toolTitle"] as const;
const ink = (room: CouncilRoom, id: string, theme: Theme, text: string) =>
  theme.fg(palette[(room.seats.findIndex((s) => s.id === id) + 1) % palette.length]!, text);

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
          return ` │ ${ink(room, s.id, theme, flat(s.name))}  ${theme.fg("muted", flat(s.absent ?? r.state))}  ${theme.fg("dim", flat(r.tool))}`;
        }),
        theme.fg("accent", " ╰─ ") + (last ? flat(room.format(last)) : "Independent openings"),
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
  roster: Roster,
  markdownTheme: () => MarkdownTheme,
  member?: string,
) {
  if (ctx.mode !== "tui") return;
  await ctx.ui.custom<void>(
    (tui, theme, keys, done) => {
      let selected = room.posts.findLast((p) => p.author === member)?.id ?? room.posts.length;
      let live = !member,
        thread = 0,
        expanded = 0,
        offset = 0,
        jump = true,
        seen = room.posts.length;
      let visible: Post[] = [],
        rows: number[] = [],
        page = 1,
        total = 0;
      let choices: Post[] = [],
        choice = 0;
      const cache = new Map<number, string[]>();
      let cachedWidth = -1;
      let layout = { key: "", lines: [] as string[], ids: [] as number[], anchor: 0 };
      const select = (id: number) => {
        selected = id;
        expanded = 0;
        jump = true;
        live = false;
        seen = room.posts.length;
      };
      const scroll = (n: number) => {
        offset = Math.max(0, Math.min(total - page, offset + n));
        jump = false;
        live = false;
      };
      return {
        invalidate() {
          cache.clear();
          layout.key = "";
        },
        render(width: number) {
          if (width !== cachedWidth) {
            cache.clear();
            cachedWidth = width;
          }
          if (live || (!selected && room.posts.length)) {
            selected = room.posts.length;
            seen = selected;
          }
          const layoutKey = `${width}/${room.posts.length}/${selected}/${thread}/${expanded}`;
          if (layout.key !== layoutKey) {
            const p = room.posts[selected - 1];
            const path = new Set<number>();
            for (let n = p; n; n = n.reply_to ? room.posts[n.reply_to - 1] : undefined)
              path.add(n.id);
            visible = thread ? room.posts.filter((x) => x.root === thread) : room.posts;
            const lines: string[] = [],
              ids: number[] = [];
            let anchor = 0;
            const first = p?.root ?? 0;
            for (const x of visible) {
              const current = x.id === selected,
                linked = path.has(x.id);
              if (current) anchor = lines.length;
              const passing = !thread && x.id > first && x.id < selected;
              const rail = theme.fg(
                linked || passing ? "accent" : "dim",
                current
                  ? " ◆ "
                  : linked
                    ? x.id === first
                      ? " ╭ "
                      : " ├ "
                    : passing
                      ? " │ "
                      : " · ",
              );
              const children = x.reply_to
                ? `  ↳ #${x.reply_to} ${room.name(room.posts[x.reply_to - 1]!.author)}`
                : "";
              lines.push(
                rail +
                  ink(room, x.author, theme, `${room.name(x.author)}  #${x.id}`) +
                  theme.fg("dim", children),
              );
              let body = cache.get(x.id);
              if (!body) {
                body = new Markdown(x.text, 0, 0, markdownTheme()).render(Math.max(1, width - 6));
                cache.set(x.id, body);
              }
              const collapsed = expanded !== x.id && body.length > 6;
              for (const line of collapsed ? body.slice(0, 4) : body)
                lines.push(theme.fg(linked ? "accent" : "dim", " │ ") + line);
              if (collapsed) lines.push(theme.fg("dim", `   … ${body.length - 4} lines · Enter`));
              lines.push("");
              while (ids.length < lines.length) ids.push(x.id);
            }
            layout = { key: layoutKey, lines, ids, anchor };
          }
          const { lines, ids, anchor } = layout;
          page = Math.max(1, Math.floor(tui.terminal.rows * 0.85) - 5);
          total = lines.length;
          if (live) offset = total - page;
          else if (jump && (anchor < offset || anchor >= offset + page)) offset = anchor;
          offset = Math.max(0, Math.min(offset, total - page));
          jump = false;
          rows = ids.slice(offset, offset + page);
          const body = lines.slice(offset, offset + page);
          if (!total) body.push(theme.fg("dim", "   Waiting for independent openings…"));
          while (body.length < page) body.push("");
          if (choices.length) {
            const start = Math.max(0, choice - page + 1);
            return [
              theme.fg("accent", `╭─ Replies to #${selected}`),
              ...choices
                .slice(start, start + page)
                .map(
                  (x, i) =>
                    (start + i === choice ? " ◆ " : "   ") +
                    ink(room, x.author, theme, `#${x.id} ${room.name(x.author)}  `) +
                    flat(x.text),
                ),
              theme.fg("dim", " ↑↓ select  Enter jump  Esc back"),
            ].map((l) => truncateToWidth(l, width, "…", true));
          }
          return [
            theme.fg("accent", `╭─ Council · ${flat(room.title)}`) +
              theme.fg("muted", `   ${room.phase}`),
            room.seats
              .map(
                (s) =>
                  ink(room, s.id, theme, ` ${flat(s.name)}`) +
                  theme.fg("dim", ` ${flat(s.absent ?? roster(s.id).state)}`),
              )
              .join("  "),
            theme.fg(
              "dim",
              ` ${thread ? `Thread #${thread}` : "Conversation"} · ${live ? "● live" : `${room.posts.length - seen} new`} ${room.reason ? `· ${flat(room.reason)}` : ""}`,
            ),
            ...body,
            theme.fg(
              "dim",
              " ↑↓ posts  ← parent  → reply  Tab thread  Enter expand  PgUp/Dn scroll  End live  Esc close",
            ),
            theme.fg("accent", "╰" + "─".repeat(Math.max(0, width - 2)) + "╯"),
          ].map((l) => truncateToWidth(l, width, "…", true));
        },
        handleInput(d: string) {
          if (choices.length) {
            if (keys.matches(d, "tui.select.confirm")) {
              select(choices[choice]!.id);
              choices = [];
            } else if (keys.matches(d, "tui.select.cancel")) choices = [];
            else if (keys.matches(d, "tui.select.up")) choice = Math.max(0, choice - 1);
            else if (keys.matches(d, "tui.select.down"))
              choice = Math.min(choices.length - 1, choice + 1);
            tui.requestRender();
            return;
          }
          const p = room.posts[selected - 1],
            i = visible.findIndex((x) => x.id === selected);
          if (keys.matches(d, "tui.select.cancel")) return done();
          if (matchesKey(d, "end")) {
            live = true;
            thread = expanded = 0;
          } else if (matchesKey(d, "pageUp")) scroll(-page);
          else if (matchesKey(d, "pageDown")) scroll(page);
          else if (p) {
            if (matchesKey(d, "tab")) {
              thread = thread ? 0 : p.root;
              select(p.id);
            } else if (keys.matches(d, "tui.select.confirm")) {
              live = false;
              expanded = expanded === selected ? 0 : selected;
              jump = true;
            } else if (matchesKey(d, "left") && p.reply_to) select(p.reply_to);
            else if (matchesKey(d, "right")) {
              const replies = visible.filter((x) => x.reply_to === selected);
              if (replies.length === 1) select(replies[0]!.id);
              else if (replies.length) {
                choices = replies;
                choice = 0;
                live = false;
              }
            } else if (keys.matches(d, "tui.select.up")) select(visible[Math.max(0, i - 1)]!.id);
            else if (keys.matches(d, "tui.select.down"))
              select(visible[Math.min(visible.length - 1, i + 1)]!.id);
          }
          tui.requestRender();
        },
        handleMouse(e: TuiMouseEvent) {
          if (choices.length) {
            const target = choices[Math.max(0, choice - page + 1) + e.y - 1];
            if (e.type !== "click" || e.button !== "left" || e.y < 1 || !target) return;
            select(target.id);
            choices = [];
            tui.requestRender();
            return { handled: true };
          }
          if (e.type === "wheel") scroll(e.wheelDelta || 0);
          else if (e.type === "click" && e.button === "left" && rows[e.y - 3])
            select(rows[e.y - 3]!);
          else return;
          tui.requestRender();
          return { handled: true };
        },
      };
    },
    { overlay: true, overlayOptions: { width: "94%", anchor: "center" } },
  );
}
