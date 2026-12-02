import { expect, test } from "bun:test";
import { CouncilRoom } from "./council-room.ts";

const open = () =>
  new CouncilRoom(
    "Plan",
    ["A", "B", "C"].map((id) => ({ id, name: id, cursor: 0 })),
  );
test("withholds openings, including from the chair, until every live member submits", () => {
  const r = open();
  expect(r.post("C", "Third seat, first response")).toEqual([]);
  expect(r.post("B", "Second")).toEqual([]);
  expect(r.posts).toHaveLength(0);
  expect(() => r.post("chair", "Early steering")).toThrow();
  expect(() => r.post("B", "Second opening")).toThrow();
  expect(r.post("A", "First").map((p) => p.author)).toEqual(["A", "B", "C"]);
});
test("a missing opening releases the other seats without closing discussion", () => {
  const r = open();
  r.post("A", "One");
  r.post("B", "Two");
  r.seats[2]!.absent = "timeout";
  expect(r.release()).toHaveLength(2);
  expect(r.release()).toEqual([]);
  expect(() => r.post("C", "Late")).toThrow();
  expect(r.post("chair", "A question", 1)[0]?.root).toBe(1);
});
test("retains the root through interleaved branches and rejects invalid links", () => {
  const r = open();
  for (const s of r.seats) r.post(s.id, s.id);
  r.post("A", "Answer", 2);
  r.post("C", "Another subject");
  const [reply] = r.post("B", "Rebuttal", 4);
  expect(reply).toMatchObject({ id: 6, root: 2, reply_to: 4 });
  expect(() => r.post("A", "Bad link", 7)).toThrow();
  r.phase = "closed";
  expect(() => r.post("B", "Late")).toThrow();
});
