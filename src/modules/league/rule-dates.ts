import { CalendarKey } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import { buildDefaultCalendar } from './calendar.template';
import { etAt, parseCalendarTime } from '../../utils/et';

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

// V8 item 1: `time` is the event's time of day ("3:00 PM ET"), when set.
export type RuleDate = { start: Date; end: Date | null; time?: string | null };
export type RuleDates = Record<CalendarKey, RuleDate>;

const DAY = 24 * 60 * 60 * 1000;

/** "2026-27" for 2026. */
export const seasonLabel = (startYear: number) =>
  `${startYear}-${String((startYear + 1) % 100).padStart(2, '0')}`;

const fromRows = (
  rows: {
    key: CalendarKey | null;
    startDate: Date;
    endDate: Date | null;
    time?: string | null;
  }[],
) => {
  const out: Partial<RuleDates> = {};
  for (const row of rows) {
    if (row.key)
      out[row.key] = {
        start: row.startDate,
        end: row.endDate,
        time: row.time ?? null,
      };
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
    select: { key: true, startDate: true, endDate: true, time: true },
  });

  const found = fromRows(rows);
  const missing = defaults.filter((row) => !found[row.key!]);

  if (rows.length > 0 && missing.length > 0) {
    await prisma.leagueCalendarEvent.createMany({
      data: missing.map((row) => ({ ...row, leagueId })),
      skipDuplicates: true,
    });
  }

  // V8 item 3: a season with no calendar yet reads the league's own latest
  // calendar moved forward, which is what creating that calendar will give
  // it, rather than the default dates. A league on its own dates (rollover in
  // December, say) then sees next season's deadlines where they will be.
  if (rows.length === 0) {
    const earlier = await prisma.leagueCalendarEvent.findFirst({
      where: { leagueId, season: { lt: season }, key: { not: null } },
      orderBy: { season: 'desc' },
      select: { season: true },
    });
    const fromYear = earlier ? Number(earlier.season.slice(0, 4)) : NaN;
    if (earlier && Number.isFinite(fromYear)) {
      const shift = startYear - fromYear;
      const base = await ruleDatesFor(prisma, leagueId, fromYear);
      const moved = {} as RuleDates;
      for (const [key, rule] of Object.entries(base) as [
        CalendarKey,
        RuleDate,
      ][]) {
        moved[key] = {
          start: yearsLater(rule.start, shift),
          end: rule.end ? yearsLater(rule.end, shift) : null,
          time: rule.time ?? null,
        };
      }
      return moved;
    }
  }

  return { ...fromRows(defaults), ...found } as RuleDates;
}

const yearsLater = (date: Date, years: number) => {
  const shifted = new Date(date);
  shifted.setUTCFullYear(shifted.getUTCFullYear() + years);
  return shifted;
};

/**
 * V8 item 3: when this league moves into its next league year: the next
 * season's Contract Years Roll Over date. The next season's own calendar
 * decides; a league that has not made that calendar yet rolls over a year
 * after this season's date (see `ruleDatesFor`), which is what copying the
 * calendar forward will give it.
 */
export async function nextLeagueYearStart(
  prisma: PrismaService,
  leagueId: number,
  startYear: number,
): Promise<RuleDate> {
  return (await ruleDatesFor(prisma, leagueId, startYear + 1)).contractRollover;
}

/** Midnight UTC at the start of the day after this one. */
export const dayAfter = (date: Date) =>
  new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) +
      DAY,
  );

/**
 * V8 item 1: when a calendar event happens, in Eastern Time. An event with a
 * time triggers at that time on its date; one without triggers at 12:00 AM
 * ET on its date.
 */
export const eventStart = (rule: RuleDate | Date) => {
  const r = rule instanceof Date ? { start: rule, time: null } : rule;
  return etAt(r.start, parseCalendarTime(r.time) ?? 0);
};

/**
 * V8 item 1: when a deadline ends, in Eastern Time. A deadline with a time
 * ends at that time (a trade deadline at 3:00 PM keeps trades open until
 * 3:00 PM); one without stays open through the whole of its day (the last
 * day of a span).
 */
export const deadlineEnd = (rule: RuleDate | Date) => {
  const r =
    rule instanceof Date ? { start: rule, end: null, time: null } : rule;
  const minutes = parseCalendarTime(r.time);
  if (minutes !== null) return etAt(r.end ?? r.start, minutes);
  return etAt(dayAfter(r.end ?? r.start));
};

/** A deadline is open until it ends (see `deadlineEnd`). */
export const onOrBefore = (rule: RuleDate | Date, now = new Date()) =>
  now < deadlineEnd(rule);

/** On or after the moment an event happens (see `eventStart`). */
export const onOrAfter = (rule: RuleDate | Date, now = new Date()) =>
  now >= eventStart(rule);

/** Inside a span, both ends counted. */
export const within = (span: RuleDate, now = new Date()) =>
  onOrAfter(span, now) &&
  onOrBefore({ start: span.end ?? span.start, end: null, time: null }, now);

/**
 * V8 item 1: when the free agency moratorium opens: the calendar's own
 * Moratorium date, so the free agency page matches the calendar. A calendar
 * whose moratorium is missing or not before free agency falls back to the
 * league's moratorium length before free agency opens.
 */
export const moratoriumStart = (dates: RuleDates, moratoriumHours = 72) => {
  const openAt = eventStart(dates.freeAgencyStart);
  const rule = dates.freeAgencyMoratorium;
  const at = rule ? eventStart(rule) : null;
  if (at && at < openAt) return at;
  return new Date(openAt.getTime() - moratoriumHours * 3_600_000);
};

/** "3:00 PM ET" for an event with a time, otherwise "". */
export const timeLabel = (rule: RuleDate) => {
  const minutes = parseCalendarTime(rule.time);
  if (minutes === null) return '';
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  const hour12 = h % 12 === 0 ? 12 : h % 12;
  return `${hour12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'} ET`;
};

/** "Oct 31", "Oct 31, 2027" when the year should be shown. */
export const shortDate = (date: Date, withYear = false) =>
  date.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    ...(withYear ? { year: 'numeric' } : {}),
    timeZone: 'UTC',
  });
