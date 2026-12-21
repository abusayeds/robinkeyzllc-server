/**
 * V6 5.1 (pages 12–13): 10-day contracts, as the NBA has them.
 *
 * - Length: 10 calendar days, counting the day it is signed (Avora doesn't
 *   track games, so the "or three games" part is dropped).
 * - When: from the league's "10-day contracts open" date (default Jan 5),
 *   and none in the last 10 days before free agency closes.
 * - Pay: his minimum for his years of service × 10 ÷ days in the Avora
 *   season (start of the regular season to the end of the fantasy playoffs).
 * - Limit: two with the same team in a season.
 */

const DAY = 86_400_000;

export const TEN_DAY_LENGTH_DAYS = 10;
export const TEN_DAY_LIMIT_PER_TEAM = 2;
/** The decision clock when the first offer to a player is a 10-day offer. */
export const TEN_DAY_CLOCK_HOURS = 12;

/** Days in the Avora season: regular season start to the end of the playoffs. */
export function seasonDays(seasonStart: Date, seasonEnd: Date): number {
  return Math.max(
    1,
    Math.round((seasonEnd.getTime() - seasonStart.getTime()) / DAY),
  );
}

/** minimum × 10 ÷ days in the season, in whole dollars. */
export function tenDayPay(minimumSalary: number, days: number): number {
  return Math.round((minimumSalary * TEN_DAY_LENGTH_DAYS) / Math.max(1, days));
}

/**
 * Whether a 10-day contract can be signed now, and if not, why. `opensAt` is
 * midnight ET of the "10-day contracts open" date; `closesAt` is when free
 * agency closes.
 */
export function tenDayWindow(
  now: Date,
  opensAt: Date,
  closesAt: Date,
): { open: boolean; why: string | null; lastDayAt: Date } {
  const lastDayAt = new Date(closesAt.getTime() - TEN_DAY_LENGTH_DAYS * DAY);
  if (now < opensAt) {
    return {
      open: false,
      why: '10-day contracts open later in the season (see the league calendar).',
      lastDayAt,
    };
  }
  if (now >= lastDayAt) {
    return {
      open: false,
      why: 'No 10-day contracts in the last 10 days before free agency closes.',
      lastDayAt,
    };
  }
  return { open: true, why: null, lastDayAt };
}
