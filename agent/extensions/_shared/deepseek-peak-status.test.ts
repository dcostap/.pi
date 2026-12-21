import { expect, test } from "bun:test";
import { getPeakState } from "../deepseek-peak-status";

const state = (iso: string) => {
	const { isPeak, nextTransition } = getPeakState(new Date(iso));
	return [isPeak, nextTransition.toISOString().slice(0, 16)];
};

test("peak hours apply on weekdays only", () => {
	expect(state("2026-12-21T00:59:00Z")).toEqual([false, "2026-12-21T01:00"]); // Monday
	expect(state("2026-12-21T01:00:00Z")).toEqual([true, "2026-12-21T04:00"]);
	expect(state("2026-12-21T04:00:00Z")).toEqual([false, "2026-12-21T06:00"]);
	expect(state("2026-12-25T10:00:00Z")).toEqual([false, "2026-12-28T01:00"]); // Friday
	expect(state("2026-12-26T02:00:00Z")).toEqual([false, "2026-12-28T01:00"]); // Saturday
	expect(state("2026-12-27T07:00:00Z")).toEqual([false, "2026-12-28T01:00"]); // Sunday
});
