// Day boundaries. Two clocks on purpose:
// - KST (UTC+9, no DST): per-person limits, popular counts and dedupe, so "today" matches
//   what Korean users see on their phones.
// - UTC: the global model-call cap, because Workers AI's free allocation resets at 00:00 UTC.

export const DAY_MS = 24 * 60 * 60 * 1000;
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

/** YYYY-MM-DD in UTC. */
export function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** YYYY-MM-DD in Korea. 2026-10-18T15:30Z is already 2026-10-19 here. */
export function kstDay(date: Date): string {
  return utcDay(new Date(date.getTime() + KST_OFFSET_MS));
}

/** YYYY-MM in Korea. */
export function kstMonth(date: Date): string {
  return kstDay(date).slice(0, 7);
}

/** The month before a YYYY-MM month: "2026-01" → "2025-12". */
export function previousMonth(month: string): string {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
}

/** A YYYY-MM month as YYYY-MM-DD bounds: first day, and the first day of the next month (exclusive). */
export function monthDays(month: string): { first: string; next: string } {
  const [y, m] = month.split("-").map(Number) as [number, number];
  const next = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
  return { first: `${month}-01`, next: `${next}-01` };
}

/** `days` whole days before `date`, same time of day. */
export function daysBefore(date: Date, days: number): Date {
  return new Date(date.getTime() - days * DAY_MS);
}

/** Seconds until the next KST midnight (retry-after for the per-person limit). At least 1. */
export function secondsUntilKstMidnight(now: Date): number {
  return secondsUntilNextDay(now.getTime() + KST_OFFSET_MS);
}

/** Seconds until the next UTC midnight (retry-after for the global cap). At least 1. */
export function secondsUntilUtcMidnight(now: Date): number {
  return secondsUntilNextDay(now.getTime());
}

function secondsUntilNextDay(localMs: number): number {
  const next = (Math.floor(localMs / DAY_MS) + 1) * DAY_MS;
  return Math.max(1, Math.ceil((next - localMs) / 1000));
}
