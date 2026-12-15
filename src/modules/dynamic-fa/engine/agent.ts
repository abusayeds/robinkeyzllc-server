// Dynamic Free Agency — the player agent's hidden values. Spec §4.
//
// Generated once, locked, never shown to owners, commissioners or the Super
// Admin while he is on the market.

import { draw, drawBetween, drawInt, drawWeighted } from './random';

export type Motivation = 'moneyFirst' | 'wantsToWin' | 'loyal' | 'titleChaser';

export const MOTIVATION_LABEL: Record<Motivation, string> = {
  moneyFirst: 'Money first',
  wantsToWin: 'Wants to win',
  loyal: 'Loyal',
  titleChaser: 'Title chaser',
};

export type MotivationOdds = Record<Motivation, number>;

/** Starting odds by age (§4 table, tunable). Loyal is the base 15%. */
export type OddsTable = {
  under31: MotivationOdds;
  age31to33: MotivationOdds;
  age34plus: MotivationOdds;
  /** Loyal's chance by tenure: 3–4, 5–7, 8+ years with the team. */
  loyalByTenure: [number, number, number];
};

export const DEFAULT_ODDS: OddsTable = {
  under31: { moneyFirst: 75, wantsToWin: 10, loyal: 15, titleChaser: 0 },
  age31to33: { moneyFirst: 50, wantsToWin: 35, loyal: 15, titleChaser: 0 },
  age34plus: { moneyFirst: 30, wantsToWin: 30, loyal: 15, titleChaser: 25 },
  loyalByTenure: [15, 25, 35],
};

/**
 * The odds for one player. Loyal requires his current team to hold his Bird
 * rights (3+ years with the team) and scales with tenure, the extra coming
 * out of Money first. If he isn't eligible, Loyal's share goes to Money first.
 */
export function motivationOdds(
  age: number,
  yearsWithTeam: number,
  teamHoldsBird: boolean,
  table: OddsTable = DEFAULT_ODDS,
): MotivationOdds {
  const base =
    age >= 34 ? table.age34plus : age >= 31 ? table.age31to33 : table.under31;
  const odds = { ...base };
  const eligible = teamHoldsBird && yearsWithTeam >= 3;
  if (!eligible) {
    odds.moneyFirst += odds.loyal;
    odds.loyal = 0;
    return odds;
  }
  const loyal =
    yearsWithTeam >= 8
      ? table.loyalByTenure[2]
      : yearsWithTeam >= 5
        ? table.loyalByTenure[1]
        : table.loyalByTenure[0];
  const extra = loyal - odds.loyal;
  odds.loyal = loyal;
  odds.moneyFirst = Math.max(0, odds.moneyFirst - extra);
  return odds;
}

export const rollMotivation = (seed: string, odds: MotivationOdds) =>
  drawWeighted(seed, 'motivation', odds);

export type HiddenValues = {
  floorPct: number; // 85–90
  patienceDays: number; // 0–3
  rangePosition: number; // [0, 1)
  oldPlayerDraw: number; // [0, 1) — 1 or 2 years wanted at 37+
  tieBreak: number; // [0, 1) — the locked random pick between tied teams
};

export type HiddenRanges = {
  floorLowPct: number;
  floorHighPct: number;
  patienceMinDays: number;
  patienceMaxDays: number;
};

export const DEFAULT_HIDDEN_RANGES: HiddenRanges = {
  floorLowPct: 85,
  floorHighPct: 90,
  patienceMinDays: 0,
  patienceMaxDays: 3,
};

export function rollHiddenValues(
  seed: string,
  ranges: HiddenRanges = DEFAULT_HIDDEN_RANGES,
): HiddenValues {
  return {
    floorPct:
      Math.round(
        drawBetween(seed, 'floor', ranges.floorLowPct, ranges.floorHighPct) *
          100,
      ) / 100,
    patienceDays: drawInt(
      seed,
      'patience',
      ranges.patienceMinDays,
      ranges.patienceMaxDays,
    ),
    rangePosition: draw(seed, 'range'),
    oldPlayerDraw: draw(seed, 'oldYears'),
    tieBreak: draw(seed, 'tieBreak'),
  };
}

/**
 * The agent replies 2–6 hours after an offer is sent in the offseason, and
 * 1–2 hours once the regular season has started (V6). Random, recorded.
 */
export const replyDelayHours = (
  seed: string,
  offerKey: string,
  inSeason = false,
) =>
  inSeason
    ? drawBetween(seed, `reply:${offerKey}`, 1, 2)
    : drawBetween(seed, `reply:${offerKey}`, 2, 6);

/**
 * A locked random order between teams tied on value and strength: each team
 * gets a fixed number from the player's seed. Never who offered first.
 */
export const tieBreakScore = (seed: string, teamId: number) =>
  draw(seed, `tie:${teamId}`);

/** Franchise icon: Loyal, 34 or older, 8+ years with his current team. */
export const isFranchiseIcon = (
  motivation: Motivation,
  age: number,
  yearsWithTeam: number,
) => motivation === 'loyal' && age >= 34 && yearsWithTeam >= 8;

/**
 * Player option at the deadline: he opts out when his projected ask is at
 * least 10% above the option salary.
 */
export const optsOut = (projectedAsk: number, optionSalary: number) =>
  projectedAsk >= optionSalary * 1.1;
