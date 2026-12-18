// Prints the council footer as ANSI or HTML. Run with: bun council-preview.ts [width] [html]
import { getThemeByName } from "../../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { CouncilRoom } from "../council-room.ts";
import { councilFooter } from "../council-view.ts";

const width = Number(process.argv[2] ?? 110);
const theme = getThemeByName(process.env.THEME ?? "dark")!;
const seat = (name: string, model: string) => ({ id: name, name, cursor: 0, model, thinking: "high" });
const seats = [
  seat("ready-horse", "openai-codex/gpt-6.2-sol"),
  seat("rugged-jackal", "claude-bridge/claude-opus-5-5"),
  seat("nifty-wasp", "claude-bridge/claude-sonnet-5-5"),
  seat("vivid-llama", "openai-codex/gpt-6.3-astra"),
];
const state: Record<string, [string, string]> = {
  "ready-horse": ["listening", "council_post"],
  "rugged-jackal": ["running", "find — **/*.kt"],
  "nifty-wasp": ["running", "grep — TestSqlServer|logic|CREATE DATABASE|Testcontainers"],
  "vivid-llama": ["listening", "council_post"],
};
const roster = (id: string) => ({ state: state[id]![0], tool: state[id]![1] });
const opening = new CouncilRoom("GLP4: agent-era workflow — isolation, builds, sandbox DB, rules", structuredClone(seats));
opening.post("ready-horse", "x");
opening.post("vivid-llama", "x");
const talk = new CouncilRoom("GLP4: agent-era workflow — isolation, builds, sandbox DB, rules", structuredClone(seats));
for (const s of seats) talk.post(s.id, "opening");
talk.post("rugged-jackal", "Keep the worktree per agent, but cap the Gradle daemon heap at 2 GB and share one build cache. Two parallel builds then fit in 16 GB.", 2);
const frames = [opening, talk].map((r) => councilFooter(r, roster, theme, () => {}).render(width));
const out = frames.map((f) => f.join("\n")).join("\n\n");
if (process.argv[3] !== "html") console.log(out);
else {
  const html = (s: string) => {
    let span = 0, fg = "", bg = "", bold = false, res = "";
    const rgb = (p: string[], i: number) => `rgb(${p[i]},${p[i + 1]},${p[i + 2]})`;
    for (const part of s.split(/(\x1b\[[0-9;]*m)/)) {
      const m = part.match(/^\x1b\[([0-9;]*)m$/);
      if (!m) { res += part.replace(/&/g, "&amp;").replace(/</g, "&lt;"); continue; }
      const p = m[1]!.split(";");
      for (let i = 0; i < p.length; i++) {
        const c = +p[i]!;
        if (c === 0) { fg = bg = ""; bold = false; }
        else if (c === 1) bold = true;
        else if (c === 22) bold = false;
        else if (c === 39) fg = "";
        else if (c === 49) bg = "";
        else if (c === 38 && p[i + 1] === "2") { fg = rgb(p, i + 2); i += 4; }
        else if (c === 48 && p[i + 1] === "2") { bg = rgb(p, i + 2); i += 4; }
        else if (c === 38 || c === 48) { i += 2; }
        else if (c >= 90 && c <= 97) fg = "#888";
      }
      res += "</span>".repeat(span) + `<span style="color:${fg || "inherit"};background:${bg || "transparent"};font-weight:${bold ? 700 : 400}">`;
      span = 1;
    }
    return res + "</span>".repeat(span);
  };
  console.log(`<html><body style="background:#14161a;color:#cfd3da;margin:16px"><pre style="font:15px/1.0 'Cascadia Mono',Consolas,monospace">${html(out)}</pre></body></html>`);
}
process.exit(0);
