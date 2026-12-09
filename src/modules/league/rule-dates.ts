import { CalendarKey } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import { buildDefaultCalendar } from './calendar.template';

/**
 * V6 — the league calendar dates the contract rules read, found by key.
 *
 * Every date here is one the commissioner can move on the calendar. A season
 * that has a calendar but is missing a rule date (a league made before V6)
 * gets it added from the template the first time it is asked for. A season
 * with no calendar at all yet is answered from the template without writing
 * anything, so the roll-over that builds that calendar is not blocked by a
 * half-made one.
 */

export type RuleDate = { start: Date; end: Date | null };
export type RuleDates = Record<CalendarKey, RuleDate>;

const DAY = 24 * 60 * 60 * 1000;

/** "2026-27" for 2026. */
export const seasonLabel = (startYear: number) =>
  `${startYear}-${String((startYear + 1) % 100).padStart(2, '0')}`;

const fromRows = (
  rows: { key: CalendarKey | null; startDate: Date; endDate: Date | null }[],
) => {
  const out: Partial<RuleDates> = {};
  for (const row of rows) {
    if (row.key) out[row.key] = { start: row.startDate, end: row.endDate };
  }
  return out;
};

export async function ruleDatesFor(
  prisma: PrismaService,
  leagueId: number,
  startYear: number,
): Promise<RuleDates> {
  const season = seasonLabel(startYear);
  const defaults = buildDefaultCalendar(season).filter((row) => row.key);

  const rows = await prisma.leagueCalendarEvent.findMany({
    where: { leagueId, season },
    select: { key: true, startDate: true, endDate: true },
  });

  const found = fromRows(rows);
  const missing = defaults.filter((row) => !found[row.key!]);

  if (rows.length > 0 && missing.length > 0) {
    await prisma.leagueCalendarEvent.createMany({
      data: missing.map((row) => ({ ...row, leagueId })),
      skipDuplicates: true,
    });
  }

  return { ...fromRows(defaults), ...found } as RuleDates;
}

/** Midnight UTC at the start of the day after this one. */
export const dayAfter = (date: Date) =>
  new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) +
      DAY,
  );

/** A deadline is open through the whole of its day. */
export const onOrBefore = (date: Date, now = new Date()) =>
  now < dayAfter(date);

/** On or after the day a window opens. */
export const onOrAfter = (date: Date, now = new Date()) => {
  const day = new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()),
  );
  return now >= day;
};

/** Inside a span, both ends counted. */
export const within = (span: RuleDate, now = new Date()) =>
  onOrAfter(span.start, now) && onOrBefore(span.end ?? span.start, now);

/** "Oct 31", "Oct 31, 2027" when the year should be shown. */
export const shortDate = (date: Date, withYear = false) =>
  date.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    ...(withYear ? { year: 'numeric' } : {}),
    timeZone: 'UTC',
  });
