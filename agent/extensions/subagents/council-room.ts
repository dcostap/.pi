import type { StartSpec } from "./launch-contract.ts";

export type Post = { id: number; author: string; text: string; reply_to?: number; root: number };
export type Member = Pick<StartSpec, "model" | "thinking">;
export type Seat = { id: string; name: string; cursor: number; opening?: string; absent?: string } &
  Partial<Member>; // Older council logs did not save model details.

export class CouncilRoom {
  posts: Post[] = [];
  phase: "opening" | "discussion" | "closed" = "opening";
  reason = "";
  constructor(
    readonly title: string,
    readonly seats: Seat[],
  ) {}

  post(author: string, body: string, parent?: number): Post[] {
    const text = body
      .replace(/\r\n?/g, "\n")
      .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "")
      .trim();
    if (!text || this.phase === "closed") throw Error("Empty post or closed council");
    const seat = this.seats.find((s) => s.id === author);
    if ((!seat && author !== "chair") || seat?.absent) throw Error("Not an active participant");
    if (this.phase === "opening") {
      if (!seat || seat.opening || parent !== undefined)
        throw Error("Wait for the independent openings");
      seat.opening = text;
      return this.release();
    }
    if (parent !== undefined && !this.posts[parent - 1]) throw Error(`Unknown post #${parent}`);
    return [this.append(author, text, parent)];
  }

  release(): Post[] {
    if (this.phase !== "opening" || this.seats.some((s) => !s.opening && !s.absent)) return [];
    this.phase = "discussion";
    return this.seats.filter((s) => s.opening).map((s) => this.append(s.id, s.opening!));
  }
  private append(author: string, text: string, reply_to?: number): Post {
    const id = this.posts.length + 1;
    const post = {
      id,
      author,
      text,
      reply_to,
      root: reply_to ? this.posts[reply_to - 1]!.root : id,
    };
    this.posts.push(post);
    return post;
  }
  name(id: string) {
    return this.seats.find((s) => s.id === id)?.name ?? "Pi";
  }
  format(p: Post) {
    return `#${p.id} ${this.name(p.author)}${p.reply_to ? ` → #${p.reply_to}` : ""}: ${p.text}`;
  }
}
