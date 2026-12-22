import type { EffectiveCap } from './cap.service';

/**
 * V5 — the Repeat Taxpayer rules, as plain functions.
 *
 * Like `average-salary.ts` and `cap.tiers.ts`: the arithmetic is the client's
 * write-up and needs no database, so the editor's preview, the owner's card,
 * the trade checks and Tax Day all read the same answer from here.
 */

/** Where a team stood on one season's Tax Day (the trade deadline). */
export type TaxPill = 'under' | 'overTax' | 'overSecondApron';

/**
 * V6 — a team's history is four seasons, oldest first: the current season and
 * the three before it (in 2026-27, 23-24 through 26-27). The current season's
 * pill fills in at the trade deadline.
 */
export const TAX_WINDOW = 4;

/**
 * "Over the tax line on Tax Day in at least 3 of the last 4 seasons, counting
 * the current one." Before the deadline the current pill is empty, so only a
 * team over in all three previous seasons is one from the start of the league
 * year; a team over in two of them becomes one at the deadline if it is over
 * that day.
 */
export const REPEATER_THRESHOLD = 3;

/**
 * Second-apron repeater dead cap: "over it in at least 2 of the previous 4
 * seasons", the NBA window.
 */
export const SECOND_APRON_REPEAT_THRESHOLD = 2;

/** 50% of the amount over the second apron, with no ceiling. */
export const REPEATER_CHARGE_PCT = 50;

/**
 * The four seasons a league year's status is read from, oldest first: the
 * three before it and the season itself.
 */
export function taxWindow(seasonStartYear: number): number[] {
  return Array.from(
    { length: TAX_WINDOW },
    (_, i) => seasonStartYear - TAX_WINDOW + 1 + i,
  );
}

/** Over Tax and Over 2nd Apron both count as "over the tax". */
export function isOverTax(pill: TaxPill | null | undefined): boolean {
  return pill === 'overTax' || pill === 'overSecondApron';
}

/**
 * Where a payroll stands against the lines. Rule 3.3: a team exactly at a
 * line is under it, so the comparisons are strictly greater-than.
 */
export function pillFromSalary(teamSalary: number, cap: EffectiveCap): TaxPill {
  if (teamSalary > cap.secondApron) return 'overSecondApron';
  if (teamSalary > cap.luxuryTax) return 'overTax';
  return 'under';
}

export type TaxStanding = {
  /** Over the tax in this many of the four seasons. */
  overCount: number;
  /**
   * Set at the start of the league year from the three previous seasons, and
   * changed only at the trade deadline, when the current season is recorded.
   */
  isRepeater: boolean;
  /**
   * Not a Repeat Taxpayer yet, but one more season over the tax would make
   * it one: before this season's deadline, two of the previous three were
   * over; after it, two of the three that stay in next year's window.
   */
  oneSeasonAway: boolean;
};

/** A league year's status, from its four pills (oldest first). */
export function taxStanding(pills: (TaxPill | null)[]): TaxStanding {
  const overCount = pills.filter(isOverTax).length;
  const isRepeater = overCount >= REPEATER_THRESHOLD;
  // The seasons that will count when the next pill is filled in: this
  // season's own if it is still empty, otherwise next year's window.
  const current = pills[pills.length - 1] ?? null;
  const counting = current === null ? pills : pills.slice(1);
  const over = counting.filter(isOverTax).length;
  return {
    overCount,
    isRepeater,
    oneSeasonAway: !isRepeater && over >= REPEATER_THRESHOLD - 1,
  };
}

/**
 * The Second-Apron repeater dead cap a team takes on the following season.
 *
 * Charged when it is over the second apron on Tax Day and was also over it in
 * at least two of the previous four seasons: 50% of its amount over the apron
 * at the deadline, no ceiling. Zero otherwise.
 */
export function repeaterCharge(
  teamSalary: number,
  cap: EffectiveCap,
  previousPills: (TaxPill | null)[],
): number {
  if (!cap.isSet || teamSalary <= cap.secondApron) return 0;
  const overApron = previousPills.filter(
    (pill) => pill === 'overSecondApron',
  ).length;
  if (overApron < SECOND_APRON_REPEAT_THRESHOLD) return 0;
  return Math.round(
    ((teamSalary - cap.secondApron) * REPEATER_CHARGE_PCT) / 100,
  );
}

/**
 * What a Repeat Taxpayer has lost at a given payroll, in the client's words.
 *
 * Empty when the team is not a Repeat Taxpayer or is at or under the tax line:
 * the restrictions lift as soon as it gets under and return if it goes back
 * over. Above the second apron nothing extra is listed for the repeater
 * itself; the apron rules already block these.
 */
export function repeaterRestrictions(
  isRepeater: boolean,
  teamSalary: number,
  cap: EffectiveCap,
): { active: boolean; overBy: number; items: string[] } {
  const overBy = teamSalary - cap.luxuryTax;
  if (!isRepeater || !cap.isSet || overBy <= 0) {
    return { active: false, overBy: Math.max(0, overBy), items: [] };
  }
  return {
    active: true,
    overBy,
    items: [
      'No mid-level or bi-annual exception',
      'No traded player exceptions',
      'Trades must match salary at 100%',
    ],
  };
}
