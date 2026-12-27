import { CalendarKey } from '@prisma/client';
import {
  deadlineEnd,
  eventStart,
  moratoriumStart,
  onOrBefore,
  timeLabel,
  type RuleDates,
} from './rule-dates';
import { parseCalendarTime } from '../../utils/et';

const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

describe('V8 item 1: calendar event times (ET)', () => {
  it('reads calendar times', () => {
    expect(parseCalendarTime('3:00 PM ET')).toBe(15 * 60);
    expect(parseCalendarTime('12:00 PM ET')).toBe(12 * 60);
    expect(parseCalendarTime('12:00 AM')).toBe(0);
    expect(parseCalendarTime('7:30 pm')).toBe(19 * 60 + 30);
    expect(parseCalendarTime(null)).toBeNull();
    expect(parseCalendarTime('TBD')).toBeNull();
  });

  it('an event with no time triggers at 12:00 AM ET on its date', () => {
    // Jan 8 is winter: ET = UTC-5.
    expect(
      eventStart({ start: day('2027-01-08'), end: null }).toISOString(),
    ).toBe('2027-01-08T05:00:00.000Z');
  });

  it('a trade deadline at 3:00 PM keeps trades open until 3:00 PM ET', () => {
    const rule = { start: day('2027-01-22'), end: null, time: '3:00 PM ET' };
    expect(deadlineEnd(rule).toISOString()).toBe('2027-01-22T20:00:00.000Z');
    expect(onOrBefore(rule, new Date('2027-01-22T19:59:00.000Z'))).toBe(true);
    expect(onOrBefore(rule, new Date('2027-01-22T20:00:00.000Z'))).toBe(false);
    expect(timeLabel(rule)).toBe('3:00 PM ET');
  });

  it('a deadline with no time is open through its whole day, ET', () => {
    const rule = { start: day('2027-01-22'), end: null, time: null };
    expect(deadlineEnd(rule).toISOString()).toBe('2027-01-23T05:00:00.000Z');
  });

  it('the moratorium comes from the calendar, at its time', () => {
    const dates = {
      [CalendarKey.freeAgencyMoratorium]: {
        start: day('2026-12-24'),
        end: day('2026-12-25'),
        time: '12:00 PM ET',
      },
      [CalendarKey.freeAgencyStart]: {
        start: day('2026-12-26'),
        end: null,
        time: null,
      },
    } as unknown as RuleDates;
    expect(moratoriumStart(dates, 72).toISOString()).toBe(
      '2026-12-24T17:00:00.000Z',
    );
  });

  it('falls back to the moratorium length when the date is after free agency', () => {
    const dates = {
      [CalendarKey.freeAgencyMoratorium]: {
        start: day('2026-12-27'),
        end: null,
      },
      [CalendarKey.freeAgencyStart]: { start: day('2026-12-26'), end: null },
    } as unknown as RuleDates;
    expect(moratoriumStart(dates, 72).toISOString()).toBe(
      '2026-12-23T05:00:00.000Z',
    );
  });
});
