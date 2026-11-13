/** Daily UVU milestones: 7, 30, then every +30 (60, 90, 120, ...). Copy: lib/notifications/copy.ts. */
export function isDailyMilestone(n: number): boolean {
  return n === 7 || (n >= 30 && n % 30 === 0);
}
