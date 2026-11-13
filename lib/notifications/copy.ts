// ALL push-notification copy lives in this file. Edit wording here only.
// (Edge Functions get a generated copy: run `npm run sync:edge` after editing.)

/** Title shown on every push. */
export const NOTIFICATION_TITLE = "UVU";

/** Used in place of the user's name when profiles.display_name is empty. */
export const FALLBACK_NAME = "Hey";

/** 10 PM local, Daily UVU > 0, a daily habit due today is still incomplete. */
export function eveningAtRiskMessage(name: string): string {
  return `${name}, you're about to break your daily streak! Please complete your daily habits`;
}

/** 10 PM local, Daily UVU = 0, a daily habit due today is still incomplete. */
export function eveningLockInMessage(name: string): string {
  return `${name}, LOCK IN! Please complete your daily habits.`;
}

/** 10 AM local, a live Daily UVU was reset by a habit missed yesterday. */
export function streakResetMessage(): string {
  return "You missed a habit today — your UVU is reset. Ready to start again tomorrow?";
}

/** Daily UVU milestone (see isDailyMilestone). */
export function milestoneMessage(n: number): string {
  return `🔥 ${n}-day UVU! Keep it going.`;
}
