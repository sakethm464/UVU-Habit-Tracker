import { describe, expect, it } from "vitest";
import { addDays } from "@/lib/timezone";
import { milestoneMessage } from "@/lib/notifications/copy";
import { isDailyDayComplete } from "./daily";
import { isDailyMilestone } from "./milestones";
import { completionKey, type ScheduledHabit } from "./schedule";
import { isCurrentWeekComplete } from "./weekly";

const mk = (id: string, over: Partial<ScheduledHabit> = {}): ScheduledHabit => ({
  id,
  frequency_type: "daily",
  active_days: null,
  firstDay: "2026-10-01",
  endDay: null,
  ...over,
});
function range(id: string, from: string, to: string, into = new Set<string>()) {
  for (let d = from; d <= to; d = addDays(d, 1)) into.add(completionKey(id, d));
  return into;
}

describe("milestones", () => {
  it("daily: 7, 30, then every +30", () => {
    const hits = Array.from({ length: 125 }, (_, i) => i).filter(isDailyMilestone);
    expect(hits).toEqual([7, 30, 60, 90, 120]);
  });
  it("message", () => {
    expect(milestoneMessage(7)).toBe("🔥 7-day UVU! Keep it going.");
  });
});

describe("completion guards used by on-completion", () => {
  it("daily day is complete only when every daily habit is done", () => {
    const hs = [mk("a"), mk("b")];
    const done = range("a", "2026-11-04", "2026-11-04");
    expect(isDailyDayComplete(hs, done, "2026-11-04")).toBe(false);
    range("b", "2026-11-04", "2026-11-04", done);
    expect(isDailyDayComplete(hs, done, "2026-11-04")).toBe(true);
  });
  it("current week is complete only when all instances (incl. future days) are done", () => {
    const hs = [mk("m", { frequency_type: "specific_days", active_days: [1, 3] })]; // Mon, Wed
    const done = new Set([completionKey("m", "2026-11-02")]);
    expect(isCurrentWeekComplete(hs, done, "2026-11-04", 0)).toBe(false);
    done.add(completionKey("m", "2026-11-04"));
    expect(isCurrentWeekComplete(hs, done, "2026-11-04", 0)).toBe(true);
  });
});
