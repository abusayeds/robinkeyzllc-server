// Dynamic Free Agency — how the agent answers an offer, offer limits, and the
// extension rules. Spec §5, §8, §11, §12, §19.

import type { Motivation } from './agent';
import type { Tier } from './scoring';

// ---------------------------------------------------------------------------
// Free agency replies (§5)
// ---------------------------------------------------------------------------

export type AgentReply =
  | { kind: 'meetsAsk' } // at or above his ask: no counter needed
  | { kind: 'counter'; ask: number } // inside his range: counter with his ask
  | { kind: 'declined'; reason: string }; // below his range: declined automatically

export function replyToOffer(input: {
  value: number;
  ask: number;
  rangeLow: number;
  minimumTrack: boolean;
}): AgentReply {
  if (input.value >= input.ask) return { kind: 'meetsAsk' };
  if (input.minimumTrack) {
    // Minimum track: one offer per team, no counters; it simply waits.
    return { kind: 'meetsAsk' };
  }
  if (input.value < input.rangeLow) {
    return {
      kind: 'declined',
      reason: 'Below his asking range: declined automatically.',
    };
  }
  // Counters point at the ask, never the floor.
  return { kind: 'counter', ask: input.ask };
}

/** Own free agent window and extensions: no counters, one answer. */
export function homeAnswer(input: {
  value: number;
  ask: number;
  franchiseIcon: boolean;
  kind: 'ownWindow' | 'extension';
}): { agreed: boolean; message: string } {
  const needed = input.franchiseIcon ? input.ask * 0.5 : input.ask;
  if (input.value >= needed) return { agreed: true, message: 'Agreed.' };
  return {
    agreed: false,
    message:
      input.kind === 'ownWindow'
        ? "Not enough. He's prepared to test free agency."
        : "Not enough. He'd rather wait.",
  };
}

// ---------------------------------------------------------------------------
// Offer limits (§5, §8, §11, §12)
// ---------------------------------------------------------------------------

export type MarketMode = 'ownWindow' | 'moratorium' | 'open' | 'inSeason';

export function offerLimit(input: {
  mode: MarketMode;
  minimumTrack: boolean;
}): number {
  if (input.minimumTrack) return 1;
  if (input.mode === 'inSeason') return 2; // one revision after a counter
  return 3; // initial offer + 2 revisions; own window has its own 3
}

export const WITHDRAW_COOLDOWN_HOURS = 24;
export const NEARING_DECISION_HOURS = 12;
export const CONFIRM_DAYS = 7;
export const MATCH_WINDOW_HOURS = 48;
export const PRIORITY_WINDOW_HOURS = 12;
export const IN_SEASON_CLOCK_HOURS = 24;
export const MINIMUM_TRACK_CLOCK_HOURS = 24;
export const MAX_GROUP_SIZE = 3;

// ---------------------------------------------------------------------------
// Extensions (§8, §19)
// ---------------------------------------------------------------------------

/**
 * Year 1 limit: the greater of 140% of his final-year salary or 140% of the
 * league's average salary, never more than his max. Rookie-scale extensions:
 * the 25% max, or 30% for a top-15 player (the max already says which).
 */
export function extensionLimit(input: {
  finalYearSalary: number;
  leagueAverageSalary: number;
  maxSalary: number;
  rookieExtension: boolean;
}): number {
  if (input.rookieExtension) return input.maxSalary;
  const raw = Math.max(
    input.finalYearSalary * 1.4,
    input.leagueAverageSalary * 1.4,
  );
  return Math.min(Math.round(raw), input.maxSalary);
}

/**
 * V7 item 3: the rule that set the Year 1 limit, for the "Year 1 limit"
 * line: 140% of his current salary, 140% of the league average salary, or
 * his max tier (`maxRule`, such as "30% max").
 */
export function extensionLimitLabel(
  input: {
    finalYearSalary: number;
    leagueAverageSalary: number;
    maxSalary: number;
    rookieExtension: boolean;
  },
  maxRule: string,
): string {
  const tier =
    maxRule === '35% supermax'
      ? '35% max'
      : maxRule.startsWith('30% max')
        ? '30% max'
        : maxRule;
  if (input.rookieExtension) return tier;
  const bySalary = input.finalYearSalary * 1.4;
  const byAverage = input.leagueAverageSalary * 1.4;
  if (Math.round(Math.max(bySalary, byAverage)) >= input.maxSalary) return tier;
  return bySalary >= byAverage
    ? '140% of current salary'
    : '140% of league average salary';
}

/**
 * Whether he accepts an extension offer.
 *
 * Ask at or below the limit: when the offer's value reaches his ask (home
 * bonus and motivation included; a franchise icon takes 50%).
 * Ask above the limit: a Loyal player, or Wants to win on a contender,
 * accepts the most the team can offer (Year 1 at the limit with 8% raises);
 * everyone else turns every offer down.
 */
export function extensionAnswer(input: {
  ask: number;
  limit: number;
  value: number;
  /** The value of the most the team can offer at this length and terms. */
  maxOfferValue: number;
  motivation: Motivation;
  tier: Tier;
  franchiseIcon: boolean;
}): { agreed: boolean; message: string } {
  if (input.ask <= input.limit) {
    return homeAnswer({
      value: input.value,
      ask: input.ask,
      franchiseIcon: input.franchiseIcon,
      kind: 'extension',
    });
  }
  const takesTheMost =
    input.motivation === 'loyal' ||
    (input.motivation === 'wantsToWin' && input.tier === 'contender');
  if (takesTheMost && input.value >= input.maxOfferValue) {
    return { agreed: true, message: 'Agreed.' };
  }
  return { agreed: false, message: "Not enough. He'd rather wait." };
}

export type ExtensionKind = 'rookie' | 'veteran';

/**
 * Which extension applies to a contract type: Rookie Scale → rookie;
 * Standard, Supermax, Non-Guaranteed, Partially Guaranteed → veteran;
 * Two-Way, Veteran Minimum (and minimum-track players) can't extend.
 */
export function extensionKindFor(
  contractType: string,
  minimumTrack: boolean,
): ExtensionKind | null {
  if (minimumTrack) return null;
  if (contractType === 'rookieScale') return 'rookie';
  if (
    ['standard', 'supermax', 'nonGuaranteed', 'partiallyGuaranteed'].includes(
      contractType,
    )
  ) {
    return 'veteran';
  }
  return null;
}

/** Month/day helper in league time. */
const md = (year: number, month: number, day: number) =>
  new Date(Date.UTC(year, month - 1, day));

/**
 * NBA timing rule (§8). `leagueYear` is the league year now (2026 = the year
 * that starts Apr 19, 2026). Offseason = Apr 19 through Oct 19.
 *
 * - Rookie scale: in the offseason before his 4th season, through Oct 19.
 * - Veteran: 2 years after signing; final contract year → any time until
 *   the new league year (Apr 19); 2+ years left → offseason only.
 */
export function extensionWindow(input: {
  kind: ExtensionKind;
  now: Date;
  leagueYear: number;
  /** League year the current contract ends in (its last season). */
  endSeasonStartYear: number;
  /** League year his current contract was signed in, if known. */
  signedSeasonStartYear: number | null;
  signedAt: Date | null;
  /** Rookie deals: league year of his first season. */
  firstSeasonStartYear?: number | null;
  rookieDeadline?: Date; // default Oct 19
  newLeagueYearDate?: Date; // default Apr 19 of next year
}): { open: boolean; reason: string } {
  const { now, leagueYear } = input;
  const offseasonStart = md(leagueYear, 4, 19);
  const oct19 = input.rookieDeadline ?? md(leagueYear, 10, 19);
  const inOffseason = now >= offseasonStart && now <= endOfDay(oct19);
  const yearsLeft = input.endSeasonStartYear - leagueYear + 1;

  if (input.kind === 'rookie') {
    const first = input.firstSeasonStartYear ?? input.signedSeasonStartYear;
    if (first === null || first === undefined) {
      return {
        open: false,
        reason: "His rookie deal's first season is unknown.",
      };
    }
    // Before his 4th season = the offseason of league year first + 3.
    if (leagueYear !== first + 3) {
      return {
        open: false,
        reason:
          'A rookie-scale extension is only allowed in the offseason before his 4th season.',
      };
    }
    return inOffseason
      ? { open: true, reason: 'Rookie-scale extension window: through Oct 19.' }
      : {
          open: false,
          reason: 'The rookie-scale extension deadline (Oct 19) has passed.',
        };
  }

  if (input.signedAt) {
    const twoYears = new Date(input.signedAt);
    twoYears.setUTCFullYear(twoYears.getUTCFullYear() + 2);
    if (now < twoYears) {
      return {
        open: false,
        reason: `A veteran can extend 2 years after signing (from ${twoYears.toISOString().slice(0, 10)}).`,
      };
    }
  } else if (
    input.signedSeasonStartYear !== null &&
    leagueYear - input.signedSeasonStartYear < 2
  ) {
    return {
      open: false,
      reason: 'A veteran can extend 2 years after signing.',
    };
  }

  if (yearsLeft <= 1) {
    const newYear = input.newLeagueYearDate ?? md(leagueYear + 1, 4, 19);
    return now < newYear
      ? {
          open: true,
          reason:
            'Final contract year: he can extend any time until the new league year.',
        }
      : { open: false, reason: 'His contract has ended.' };
  }
  return inOffseason
    ? { open: true, reason: '2+ years left: offseason only, through Oct 19.' }
    : {
        open: false,
        reason:
          'With 2 or more years left he can extend only in the offseason (Apr 19 – Oct 19).',
      };
}

const endOfDay = (d: Date) => new Date(d.getTime() + 86_399_999);

/** 3 extension offers per team per player per season. */
export const EXTENSION_OFFERS_PER_SEASON = 3;
/** A player who signs an extension can't be traded for 6 months. */
export const EXTENSION_TRADE_BLOCK_MONTHS = 6;
/** A matched restricted free agent can't be traded for one year. */
export const MATCHED_RFA_TRADE_BLOCK_MONTHS = 12;

/** New signings: tradeable on Dec 15 or 3 months after signing, whichever is later. */
export function tradeableFrom(signedAt: Date, dec15: Date): Date {
  const three = new Date(signedAt);
  three.setUTCMonth(three.getUTCMonth() + 3);
  return three > dec15 ? three : dec15;
}

export function addMonths(date: Date, months: number) {
  const d = new Date(date);
  d.setUTCMonth(d.getUTCMonth() + months);
  return d;
}
