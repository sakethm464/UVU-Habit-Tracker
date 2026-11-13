import { describe, expect, it } from "vitest";
import { addDays } from "@/lib/timezone";
import { completionKey, type ScheduledHabit } from "@/lib/streaks/schedule";
import { eveningAtRiskMessage, eveningLockInMessage, streakResetMessage } from "./copy";
import { dedupDetail, decide, decideEvening, decideReset, dueKind } from "./decide";

const mk = (id: string, over: Partial<ScheduledHabit> = {}): ScheduledHabit => ({
  id,
  frequency_type: "daily",
  active_days: null,
  firstDay: "2026-10-01",
  endDay: null,
  ...over,
});
function days(id: string, from: string, to: string, into = new Set<string>()) {
  for (let d = from; d <= to; d = addDays(d, 1)) into.add(completionKey(id, d));
  return into;
}

describe("copy (exact strings)", () => {
  it("interpolates the name", () => {
    expect(eveningAtRiskMessage("Sam")).toBe("Sam, you're about to break your daily streak! Please complete your daily habits");
    expect(eveningLockInMessage("Sam")).toBe("Sam, LOCK IN! Please complete your daily habits.");
    expect(streakResetMessage()).toBe("You missed a habit today — your UVU is reset. Ready to start again tomorrow?");
  });
});

describe("evening reminder (10 PM, today = 2026-11-04)", () => {
  const today = "2026-11-04";
  it("streak > 0 with an incomplete habit -> about-to-break message", () => {
    const done = days("a", "2026-10-25", "2026-11-03"); // 10-day streak, today not done
    expect(decideEvening({ habits: [mk("a")], done, today, name: "Sam" })).toEqual({
      type: "evening_reminder",
      message: eveningAtRiskMessage("Sam"),
    });
  });
  it("streak = 0 with an incomplete habit -> LOCK IN message", () => {
    const done = days("a", "2026-10-25", "2026-10-30"); // gap since, streak is 0
    expect(decideEvening({ habits: [mk("a")], done, today, name: "Sam" })?.message).toBe(eveningLockInMessage("Sam"));
  });
  it("a brand-new user with an incomplete habit is also LOCK IN", () => {
    expect(decideEvening({ habits: [mk("a", { firstDay: today })], done: new Set(), today, name: "Sam" })?.message).toBe(
      eveningLockInMessage("Sam"),
    );
  });
  it("all habits due today complete -> nothing", () => {
    const done = days("a", "2026-10-25", today);
    expect(decideEvening({ habits: [mk("a")], done, today, name: "Sam" })).toBeNull();
  });
  it("only one of two habits done -> still sends", () => {
    const done = days("a", "2026-10-25", today);
    expect(decideEvening({ habits: [mk("a"), mk("b")], done, today, name: "Sam" })).not.toBeNull();
  });
  it("habits not scheduled today and weekly-only habits never trigger", () => {
    const wed = "2026-11-04"; // Wednesday (3)
    const notToday = mk("m", { frequency_type: "specific_days", active_days: [1] });
    const todaySpecific = mk("w", { frequency_type: "specific_days", active_days: [3] });
    expect(decideEvening({ habits: [notToday], done: new Set(), today: wed, name: "Sam" })).toBeNull();
    expect(decideEvening({ habits: [todaySpecific], done: new Set(), today: wed, name: "Sam" })).toBeNull();
  });
  it("falls back when there is no name", () => {
    expect(decideEvening({ habits: [mk("a")], done: new Set(), today, name: "  " })?.message).toBe("Hey, LOCK IN! Please complete your daily habits.");
  });
});

describe("streak-reset notice (10 AM, today = 2026-11-04, yesterday = Nov 3)", () => {
  const today = "2026-11-04";
  it("reset with a prior streak -> sends", () => {
    const done = days("a", "2026-10-25", "2026-11-02"); // streak through Nov 2, missed Nov 3
    expect(decideReset({ habits: [mk("a")], done, today, name: "Sam" })).toEqual({ type: "streak_reset", message: streakResetMessage() });
  });
  it("reset with no prior streak -> nothing", () => {
    const done = days("a", "2026-10-25", "2026-10-30"); // already broken before yesterday
    expect(decideReset({ habits: [mk("a")], done, today, name: "Sam" })).toBeNull();
    expect(decideReset({ habits: [mk("a", { firstDay: "2026-11-03" })], done: new Set(), today, name: "Sam" })).toBeNull();
  });
  it("nothing missed yesterday -> nothing", () => {
    const done = days("a", "2026-10-25", "2026-11-03");
    expect(decideReset({ habits: [mk("a")], done, today, name: "Sam" })).toBeNull();
  });
  it("a missed weekly-only habit never resets (Daily UVU only)", () => {
    const habits = [mk("a"), mk("m", { frequency_type: "specific_days", active_days: [2] })]; // Tue = Nov 3
    const done = days("a", "2026-10-25", "2026-11-03"); // daily habit all done
    expect(decideReset({ habits, done, today, name: "Sam" })).toBeNull();
  });
  it("a habit that was not yet live yesterday does not count as missed", () => {
    const habits = [mk("a"), mk("b", { firstDay: today })]; // b only starts today
    const done = days("a", "2026-10-25", "2026-11-03");
    expect(decideReset({ habits, done, today, name: "Sam" })).toBeNull();
  });
});

describe("timing windows and timezones", () => {
  it("fires on the user's LOCAL 10 PM / 10 AM, not UTC", () => {
    // 2026-11-05T03:00Z = Nov 4 22:00 in New York (EST), Nov 5 16:00 in Auckland (NZDT).
    const t = new Date("2026-11-05T03:00:00Z");
    expect(dueKind("America/New_York", t)).toBe("evening_reminder");
    expect(dueKind("Pacific/Auckland", t)).toBeNull();
    expect(dueKind("America/Los_Angeles", new Date("2026-11-04T18:00:00Z"))).toBe("streak_reset"); // 10:00 PST
    expect(dueKind("UTC", new Date("2026-11-04T09:59:59Z"))).toBeNull();
    expect(dueKind("UTC", new Date("2026-11-04T10:00:00Z"))).toBe("streak_reset");
    expect(dueKind("UTC", new Date("2026-11-04T11:00:00Z"))).toBeNull();
  });
  it("is DST-correct: 10 PM local lands on a different UTC hour after the clocks change", () => {
    // New York DST ends Sun 2026-11-01. Before: EDT (UTC-4). After: EST (UTC-5).
    expect(dueKind("America/New_York", new Date("2026-10-31T02:00:00Z"))).toBe("evening_reminder"); // Oct 30 22:00 EDT
    expect(dueKind("America/New_York", new Date("2026-11-02T03:00:00Z"))).toBe("evening_reminder"); // Nov 1 22:00 EST
    expect(dueKind("America/New_York", new Date("2026-11-02T02:00:00Z"))).toBeNull(); // Nov 1 21:00 EST
    // DST starts Sun 2026-03-08: 10 AM that day is 14:00Z (EDT).
    expect(dueKind("America/New_York", new Date("2026-03-08T14:00:00Z"))).toBe("streak_reset");
    expect(dueKind("America/New_York", new Date("2026-03-08T15:00:00Z"))).toBeNull();
  });
  it("handles half-hour and far-east offsets where the UTC date differs", () => {
    expect(dueKind("Asia/Kolkata", new Date("2026-11-04T16:30:00Z"))).toBe("evening_reminder"); // 22:00 IST
    // Kiritimati is UTC+14: 22:00 local on Nov 5 is 08:00Z Nov 5; the local day is "2026-11-05".
    const t = new Date("2026-11-05T08:00:00Z");
    expect(dueKind("Pacific/Kiritimati", t)).toBe("evening_reminder");
    expect(dedupDetail("evening_reminder", "Pacific/Kiritimati", t)).toBe("2026-11-05");
    // 22:00 in Honolulu (UTC-10) on Nov 4 is already Nov 5 08:00Z, yet its local day is Nov 4.
    const h = new Date("2026-11-05T08:00:00Z");
    expect(dueKind("Pacific/Honolulu", h)).toBe("evening_reminder");
    expect(dedupDetail("evening_reminder", "Pacific/Honolulu", h)).toBe("2026-11-04");
  });
  it("dedup detail is the local day the push is about (reset -> yesterday)", () => {
    const t = new Date("2026-11-04T10:30:00Z");
    expect(dedupDetail("streak_reset", "UTC", t)).toBe("2026-11-03");
    expect(dedupDetail("evening_reminder", "America/Los_Angeles", t)).toBe("2026-11-04");
  });
  it("decide() routes by kind", () => {
    const input = { habits: [mk("a")], done: new Set<string>(), today: "2026-11-04", name: "Sam" };
    expect(decide("evening_reminder", input)?.type).toBe("evening_reminder");
    expect(decide("streak_reset", input)).toBeNull();
  });
});
