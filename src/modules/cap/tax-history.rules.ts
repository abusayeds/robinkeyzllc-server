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

/** A team's history is the previous four seasons, oldest first. */
export const TAX_WINDOW = 4;

/** "Over the tax line on Tax Day in at least 3 of the previous 4 seasons." */
export const REPEATER_THRESHOLD = 3;

/**
 * Second-apron repeater dead cap: "over it in at least 2 of the previous 4
 * seasons", the NBA window.
 */
export const SECOND_APRON_REPEAT_THRESHOLD = 2;

/** 50% of the amount over the second apron, with no ceiling. */
export const REPEATER_CHARGE_PCT = 50;

/** The four seasons a league year's status is read from, oldest first. */
export function taxWindow(seasonStartYear: number): number[] {
  return Array.from(
    { length: TAX_WINDOW },
    (_, i) => seasonStartYear - TAX_WINDOW + i,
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
  /** Over the tax in this many of the previous four seasons. */
  overCount: number;
  /** Set at the start of the league year; it does not change mid-season. */
  isRepeater: boolean;
  /**
   * Not a Repeat Taxpayer yet, but one more season over the tax would make
   * it one next year: two of the three most recent seasons were over, and
   * those three stay in the window when this season is added.
   */
  oneSeasonAway: boolean;
};

/** A league year's status, from its four pills (oldest first). */
export function taxStanding(pills: (TaxPill | null)[]): TaxStanding {
  const overCount = pills.filter(isOverTax).length;
  const isRepeater = overCount >= REPEATER_THRESHOLD;
  const recent = pills.slice(-REPEATER_THRESHOLD).filter(isOverTax).length;
  return {
    overCount,
    isRepeater,
    oneSeasonAway: !isRepeater && recent >= REPEATER_THRESHOLD - 1,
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
