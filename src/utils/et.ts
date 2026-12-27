/**
 * Eastern Time. Every league calendar runs on ET (V8 item 1): a calendar date
 * is that day in New York, and an event with a time triggers at that time on
 * its date.
 */

const ET = 'America/New_York';

/** Minutes ET is behind UTC at this instant (240 in summer, 300 in winter). */
export function etOffsetMinutes(at: Date): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: ET,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(at);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const asUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour') % 24,
    get('minute'),
  );
  return Math.round((at.getTime() - asUtc) / 60_000);
}

/**
 * The instant it is `minutes` past midnight ET on a calendar day (the day of
 * `date` in UTC, which is how calendar dates are stored).
 */
export function etAt(date: Date, minutes = 0): Date {
  const guess = new Date(
    Date.UTC(
      date.getUTCFullYear(),
      date.getUTCMonth(),
      date.getUTCDate(),
      0,
      minutes,
    ),
  );
  return new Date(guess.getTime() + etOffsetMinutes(guess) * 60_000);
}

/** Midnight ET at the start of a calendar day (the day of `date` in UTC). */
export function etMidnight(date: Date, hour = 0): Date {
  return etAt(date, hour * 60);
}

/** The calendar day it is in New York, as UTC midnight of that day. */
export function etDay(at: Date): Date {
  const shifted = new Date(at.getTime() - etOffsetMinutes(at) * 60_000);
  return new Date(
    Date.UTC(
      shifted.getUTCFullYear(),
      shifted.getUTCMonth(),
      shifted.getUTCDate(),
    ),
  );
}

/**
 * Minutes past midnight for a calendar time such as "3:00 PM", "3 PM ET" or
 * "15:30". Null when there is no time or it can't be read.
 */
export function parseCalendarTime(time: string | null | undefined) {
  if (!time) return null;
  const m = /^\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i.exec(time);
  if (!m) return null;
  let hour = Number(m[1]);
  const minute = Number(m[2] ?? 0);
  const half = m[3]?.toLowerCase();
  if (half === 'pm' && hour < 12) hour += 12;
  if (half === 'am' && hour === 12) hour = 0;
  if (hour > 23 || minute > 59) return null;
  return hour * 60 + minute;
}
