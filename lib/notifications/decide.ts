import { addDays, hourInTimeZone, localDateString } from "@/lib/timezone";
import { computeDailyStreak } from "@/lib/streaks/daily";
import { completionKey, isScheduledOn, type DoneSet, type ScheduledHabit } from "@/lib/streaks/schedule";
import { FALLBACK_NAME, eveningAtRiskMessage, eveningLockInMessage, streakResetMessage } from "./copy";

// Decision logic for the two scheduled pushes. Notifications depend ONLY on Daily UVU:
// Weekly UVU never triggers one, and only daily-frequency habits count as "daily habits due".
// Pure functions, no I/O: the send-push Edge Function (generated copy) and the unit tests share them.

export type ScheduledKind = "evening_reminder" | "streak_reset";

/** Local clock hours (in profiles.timezone) in which each scheduled push may go out. */
export const EVENING_HOUR = 22; // 10:00 PM, two hours before midnight
export const MORNING_HOUR = 10; // 10:00 AM, ten hours after midnight

/**
 * Which scheduled push (if any) is due for a user right now? Uses the user's LOCAL hour, so DST
 * shifts and odd offsets (+5:30, +14) are handled by the timezone database, not by arithmetic.
 * The SQL job (run_notification_check) uses the same hours; keep them in sync.
 */
export function dueKind(timeZone: string, now: Date = new Date()): ScheduledKind | null {
  const hour = hourInTimeZone(timeZone, now);
  if (hour === EVENING_HOUR) return "evening_reminder";
  if (hour === MORNING_HOUR) return "streak_reset";
  return null;
}

/** Dedup key stored in notification_log.detail: the user-local day the push is about. */
export function dedupDetail(kind: ScheduledKind, timeZone: string, now: Date = new Date()): string {
  const today = localDateString(timeZone, now);
  return kind === "evening_reminder" ? today : addDays(today, -1);
}

/** Daily habits that must be done on `day` (daily frequency AND live that day). */
export function dailyHabitsDue(habits: ScheduledHabit[], day: string): ScheduledHabit[] {
  return habits.filter((h) => h.frequency_type === "daily" && isScheduledOn(h, day));
}

export type PushDecision = { type: ScheduledKind; message: string };

type Input = { habits: ScheduledHabit[]; done: DoneSet; today: string; name: string | null | undefined };

const nameOf = (name: Input["name"]) => name?.trim() || FALLBACK_NAME;

/** 10 PM: only when a habit due today is still incomplete. Wording depends on Daily UVU > 0. */
export function decideEvening({ habits, done, today, name }: Input): PushDecision | null {
  const incomplete = dailyHabitsDue(habits, today).some((h) => !done.has(completionKey(h.id, today)));
  if (!incomplete) return null;
  // With today unfinished this is the streak carried in from previous days (null = no daily habits).
  const streak = computeDailyStreak(habits, done, today) ?? 0;
  const who = nameOf(name);
  return { type: "evening_reminder", message: streak > 0 ? eveningAtRiskMessage(who) : eveningLockInMessage(who) };
}

/**
 * 10 AM (`today` is the local day it is now): only when Daily UVU was > 0 going into yesterday
 * AND a daily habit required yesterday was missed, i.e. a live streak was just reset.
 */
export function decideReset({ habits, done, today }: Input): PushDecision | null {
  const yesterday = addDays(today, -1);
  const missed = dailyHabitsDue(habits, yesterday).some((h) => !done.has(completionKey(h.id, yesterday)));
  if (!missed) return null;
  const streakBefore = computeDailyStreak(habits, done, addDays(today, -2)) ?? 0;
  if (streakBefore <= 0) return null;
  return { type: "streak_reset", message: streakResetMessage() };
}

export function decide(kind: ScheduledKind, input: Input): PushDecision | null {
  return kind === "evening_reminder" ? decideEvening(input) : decideReset(input);
}
