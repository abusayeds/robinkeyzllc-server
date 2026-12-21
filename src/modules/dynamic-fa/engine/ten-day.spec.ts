import { pickBest } from './scoring';
import { seasonDays, tenDayPay, tenDayWindow } from './ten-day';

const d = (s: string) => new Date(s);

describe('10-day contracts (V6 5.1)', () => {
  it('pays his minimum × 10 ÷ days in the Avora season', () => {
    // Oct 20 to the day after Apr 4: 167 days.
    const days = seasonDays(
      d('2026-10-20T04:00:00Z'),
      d('2027-04-05T04:00:00Z'),
    );
    expect(days).toBe(167);
    expect(tenDayPay(2_296_274, days)).toBe(Math.round(22_962_740 / 167));
  });

  it('opens on its calendar date and stops 10 days before free agency closes', () => {
    const opens = d('2027-01-05T05:00:00Z');
    const closes = d('2027-03-15T04:00:00Z');
    expect(tenDayWindow(d('2027-01-04T12:00:00Z'), opens, closes).open).toBe(
      false,
    );
    expect(tenDayWindow(d('2027-01-05T12:00:00Z'), opens, closes).open).toBe(
      true,
    );
    expect(tenDayWindow(d('2027-03-04T12:00:00Z'), opens, closes).open).toBe(
      true,
    );
    const late = tenDayWindow(d('2027-03-05T12:00:00Z'), opens, closes);
    expect(late.open).toBe(false);
    expect(late.why).toContain('last 10 days');
  });

  it('any standard offer beats a 10-day offer, whatever its value', () => {
    const c = (teamId: number, value: number, tenDay = false) => ({
      offerId: teamId,
      teamId,
      value,
      twoWay: false,
      tenDay,
      tier: 'middle' as const,
      strength: 50,
      tieBreak: 0,
    });
    expect(
      pickBest([c(1, 900_000, true), c(2, 100_000)], 0, { titleChaser: false })
        ?.teamId,
    ).toBe(2);
    // Among 10-day offers only, the best one.
    expect(
      pickBest([c(1, 100, true), c(2, 200, true)], 0, { titleChaser: false })
        ?.teamId,
    ).toBe(2);
  });
});
