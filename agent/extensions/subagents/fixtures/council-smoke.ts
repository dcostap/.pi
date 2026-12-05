// Run with pi --no-extensions -e <this file> --mode rpc --no-session.
// Invoke /council-smoke through RPC. No provider or child process is used.
import assert from "node:assert/strict";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { installCouncil } from "../council.ts";

export default function smoke(pi: ExtensionAPI) {
  pi.registerCommand("council-smoke", {
    description: "Exercise council delivery with two local test seats.",
    async handler(_, ctx) {
      const tools = new Map<string, any>();
      const notices: string[] = [],
        sends: [string, string][] = [],
        stopped: string[] = [];
      const names = ["Ada", "Bo"];
      const members = [
        { model: "test/one", thinking: "low" },
        { model: "test/two", thinking: "high" },
      ] as const;
      const log: unknown[] = [];
      const records = members.map(() => ({
        state: "running",
        createdAt: Date.now(),
        lastOutcome: "completed",
      }));
      let event: Function = () => {};
      installCouncil(
        {
          registerTool(t) {
            tools.set(t.name, t);
          },
          registerCommand() {},
          on() {},
          appendEntry(type, data) {
            if (type === "council-log") log.push(data);
          },
          sendMessage(m) {
            notices.push(String(m.content));
          },
        } as ExtensionAPI,
        {
          async launch() {
            return names.map((name, i) => ({ id: String(i), name, cursor: 0, ...members[i]! }));
          },
          record: (id) => records[+id]!,
          subscribe(_ctx, cb) {
            event = cb;
            return () => {
              event = () => {};
            };
          },
          async send(id, text) {
            records[+id]!.state = "running";
            sends.push([id, text]);
          },
          async stop(ids) {
            stopped.push(...ids);
          },
        },
      );
      const call = (name: string, args: unknown) =>
        tools.get(name).execute("test", args, undefined, undefined, ctx);
      assert.ok(tools.get("council_post").parameters.required.includes("reply_to"));
      await call("council_open", { title: "Test", brief: "Inspect the plan", members });
      try {
        assert.deepEqual(log[0], {
          title: "Test",
          seats: names.map((name, i) => ({ id: String(i), name, ...members[i]! })),
        });
        event({ kind: "council_post", id: "1", text: "Independent B" });
        await Promise.resolve();
        assert.equal(notices.length, 0);
        assert.equal(sends.length, 0);
        event({ kind: "council_post", id: "0", text: "Independent A" });
        records.forEach((r) => {
          r.state = "cold";
        });
        event({ kind: "settled", id: "0" });
        await Promise.resolve();
        assert.equal(sends.length, 2);
        assert.match(sends[0]![1], /#1 Ada: Independent A.*#2 Bo: Independent B/s);
        event({ kind: "council_post", id: "1", text: "Rebuttal", reply_to: 1 });
        await Promise.resolve();
        assert.equal(sends.length, 2); // Do not interrupt an investigation.
        records.forEach((r) => {
          r.state = "cold";
        });
        event({ kind: "settled", id: "1" });
        await Promise.resolve();
        assert.equal(sends.length, 3);
        assert.match(sends[2]![1], /#3 Bo → #1: Rebuttal/);
        assert.equal(notices.length, 0); // Discussion reaches members, not the idle chair.
        records[0]!.state = "cold";
        event({ kind: "settled", id: "0" }); await Promise.resolve();
        assert.equal(notices.length, 1);
        assert.match(notices[0]!, /quiet.*#1 Ada: Independent A.*#3 Bo → #1: Rebuttal/s);
        event({ kind: "settled", id: "0" }); await Promise.resolve();
        assert.equal(notices.length, 1);
        await call("council_post", { text: "What about reconnect?", reply_to: 3 });
        await Promise.resolve();
        assert.match(sends.at(-1)![1], /#4 Pi → #3/);
        event({ kind: "council_post", id: "1", text: "Checking reconnect", reply_to: 4 });
        assert.equal(notices.length, 1); // A reply alone does not demand a decision.
        event({ kind: "council_post", id: "0", text: "@chair Which path is in scope?", reply_to: 4 });
        assert.equal(notices.length, 2);
        assert.match(notices[1]!, /#5 Bo → #4: Checking reconnect.*#6 Ada → #4: @chair/s);
        assert.doesNotMatch(notices[1]!, /Independent A/);
      } finally {
        await call("council_close", { reason: "Done" });
      }
      assert.deepEqual(stopped, ["0", "1"]);
      await assert.rejects(call("council_post", { text: "Late" }));
      ctx.ui.notify("Council delivery smoke passed", "info");
    },
  });
}
