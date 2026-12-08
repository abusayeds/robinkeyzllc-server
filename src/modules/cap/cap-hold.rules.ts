import { CapHoldLimit, CapHoldRule } from '@prisma/client';

/**
 * V6 — the cap hold calculator (Rule 10.12, client notes V6 pages 3–5).
 *
 * Pure: every figure it needs is passed in, so the client's seven worked
 * examples run as plain unit tests (cap-hold.rules.spec.ts) and the rollover,
 * the import and the commissioner's recalculation all get the same answer.
 *
 * The order is the client's, and it matters:
 *   1. Two-way player → no cap hold; stop.
 *   2. Declined rookie-scale option → the option amount.
 *   3. Non-Bird player off a minimum contract → the two-year veteran minimum
 *      (the one-year minimum with one year of service).
 *   4. Everyone else → the base formula.
 *   5. Restricted free agent → the higher of 2–4 and the qualifying offer.
 *   6. The minimum and maximum limits for his years of service.
 */

/** The base-formula percentages, as stored on CapRuleSet. */
export type CapHoldPercents = {
  fullBirdAtOrAboveAvg: number;
  fullBirdBelowAvg: number;
  rookieAtOrAboveAvg: number;
  rookieBelowAvg: number;
  earlyBird: number;
  nonBird: number;
};

/** The client's own table, used when no league has edited it. */
export const DEFAULT_CAP_HOLD_PERCENTS: CapHoldPercents = {
  fullBirdAtOrAboveAvg: 150,
  fullBirdBelowAvg: 190,
  rookieAtOrAboveAvg: 250,
  rookieBelowAvg: 300,
  earlyBird: 130,
  nonBird: 120,
};

export type CapHoldInput = {
  isTwoWay: boolean;
  /** Bird years with the team holding his rights: 3+ Bird, 2 Early Bird. */
  birdYears: number;
  /** Null when unknown; read as 0, which gives the lowest limits. */
  yearsOfService: number | null;
  /** The salary in the final season of his last contract. */
  previousSalary: number | null;
  /** The contract he is coming off was a rookie-scale contract. */
  offRookieScale: boolean;
  /** The contract he is coming off was a minimum contract. */
  offMinimum: boolean;
  /** A rookie-scale team option the team declined, if any. */
  declinedOptionAmount: number | null;
  /** Restricted free agent: the qualifying offer made to him. */
  qualifyingOffer: number | null;
};

export type CapHoldContext = {
  salaryCap: number;
  /** The league average salary of the season just ended, locked at rollover. */
  leagueAverage: number;
  percents: CapHoldPercents;
  /** Minimum salary by years of service, 0 to 10 (10 meaning 10+). */
  minimumFor: (yearsOfService: number) => number;
  /** Rule 10.2 — 25% / 30% / 35% of the cap by years of service. */
  maxFor: (yearsOfService: number) => number;
};

export type CapHoldResult = {
  /** Zero for a two-way player, who carries no hold at all. */
  amount: number;
  /** Null only for a two-way player. */
  rule: CapHoldRule | null;
  percent: number | null;
  previousSalary: number | null;
  qualifyingOffer: number | null;
  limit: CapHoldLimit | null;
  /** A declined rookie option caps what his own team may re-sign him for. */
  reSignCeiling: number | null;
  /** One line a page can show: "Bird · 190% of $8.0M". */
  basis: string;
};

/** Short money for a one-line explanation: $8.0M, $950K, $2,227,500 exact. */
export function shortMoney(value: number) {
  if (value >= 1_000_000) return `$${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `$${Math.round(value / 1_000)}K`;
  return `$${value}`;
}

const money = (value: number) => `$${value.toLocaleString('en-US')}`;

/** Bird years read the way the rule book reads them. */
export function birdLevel(birdYears: number) {
  if (birdYears >= 3) return 'bird' as const;
  if (birdYears === 2) return 'earlyBird' as const;
  return 'nonBird' as const;
}

/**
 * The cap hold floor: his own minimum with 0–1 years of service, the
 * two-year minimum with 2 or more.
 */
export function capHoldFloor(
  yearsOfService: number,
  minimumFor: CapHoldContext['minimumFor'],
) {
  return yearsOfService <= 1 ? minimumFor(yearsOfService) : minimumFor(2);
}

export function calculateCapHold(
  input: CapHoldInput,
  context: CapHoldContext,
): CapHoldResult {
  const yos = Math.max(0, input.yearsOfService ?? 0);

  // Step 1 — a two-way player carries no hold.
  if (input.isTwoWay) {
    return {
      amount: 0,
      rule: null,
      percent: null,
      previousSalary: input.previousSalary,
      qualifyingOffer: null,
      limit: null,
      reSignCeiling: null,
      basis: 'Two-way · no cap hold',
    };
  }

  let amount: number;
  let rule: CapHoldRule;
  let percent: number | null = null;
  let basis: string;
  let reSignCeiling: number | null = null;
  const level = birdLevel(input.birdYears);

  if (input.declinedOptionAmount !== null && input.declinedOptionAmount > 0) {
    // Step 2 — the declined option amount, and a re-signing ceiling with it.
    amount = input.declinedOptionAmount;
    rule = CapHoldRule.declinedOption;
    reSignCeiling = input.declinedOptionAmount;
    basis = `Declined team option · ${shortMoney(amount)}`;
  } else if (level === 'nonBird' && input.offMinimum) {
    // Step 3 — the veteran minimum: the one-year figure with one year of
    // service (or none), the two-year figure otherwise.
    const years = yos <= 1 ? yos : 2;
    amount = context.minimumFor(years);
    rule = CapHoldRule.nonBirdMinimum;
    basis =
      years === 2
        ? 'Non-Bird off a minimum · 2-year veteran minimum'
        : `Non-Bird off a minimum · ${years}-year minimum`;
  } else if (input.previousSalary === null || input.previousSalary <= 0) {
    // Nothing to take a percentage of. The floor below still applies, so the
    // hold is never zero; the commissioner sees why and can enter a figure.
    amount = 0;
    rule = CapHoldRule.unknown;
    basis = 'No previous salary on file';
  } else {
    // Step 4 — the base formula.
    const below = input.previousSalary < context.leagueAverage;
    const p = context.percents;
    if (level === 'bird' && input.offRookieScale) {
      percent = below ? p.rookieBelowAvg : p.rookieAtOrAboveAvg;
      rule = CapHoldRule.birdRookieScale;
    } else if (level === 'bird') {
      percent = below ? p.fullBirdBelowAvg : p.fullBirdAtOrAboveAvg;
      rule = CapHoldRule.bird;
    } else if (level === 'earlyBird') {
      percent = p.earlyBird;
      rule = CapHoldRule.earlyBird;
    } else {
      percent = p.nonBird;
      rule = CapHoldRule.nonBird;
    }
    amount = Math.round((input.previousSalary * percent) / 100);
    const label =
      rule === CapHoldRule.birdRookieScale
        ? 'Bird, rookie scale'
        : rule === CapHoldRule.bird
          ? 'Bird'
          : rule === CapHoldRule.earlyBird
            ? 'Early Bird'
            : 'Non-Bird';
    basis = `${label} · ${percent}% of ${shortMoney(input.previousSalary)}`;
  }

  // Step 5 — a restricted free agent's hold is never below his qualifying
  // offer.
  if (
    input.qualifyingOffer !== null &&
    input.qualifyingOffer > 0 &&
    input.qualifyingOffer > amount
  ) {
    amount = input.qualifyingOffer;
    rule = CapHoldRule.qualifyingOffer;
    percent = null;
    basis = `RFA · qualifying offer ${shortMoney(input.qualifyingOffer)}`;
  } else if (input.qualifyingOffer !== null && input.qualifyingOffer > 0) {
    basis = `${basis} (RFA, above the ${shortMoney(input.qualifyingOffer)} QO)`;
  }

  // Step 6 — the minimum and maximum limits.
  let limit: CapHoldLimit | null = null;
  const floor = capHoldFloor(yos, context.minimumFor);
  const ceiling = context.maxFor(yos);
  if (amount < floor) {
    amount = floor;
    limit = CapHoldLimit.minimum;
    basis =
      rule === CapHoldRule.unknown
        ? `No previous salary on file · minimum ${money(floor)}`
        : `${basis}, raised to the ${money(floor)} minimum`;
  } else if (ceiling > 0 && amount > ceiling) {
    amount = ceiling;
    limit = CapHoldLimit.maximum;
    basis = `${basis}, limited to the ${money(ceiling)} maximum`;
  }

  return {
    amount,
    rule,
    percent,
    previousSalary: input.previousSalary,
    qualifyingOffer: input.qualifyingOffer,
    limit,
    reSignCeiling,
    basis,
  };
}

/**
 * Rule 10.9 / 11.14 — a veteran qualifying offer when the commissioner wrote
 * a bare "QO": the greater of 125% of his final salary and his minimum plus
 * $200,000.
 */
export function veteranQualifyingOffer(
  previousSalary: number,
  minimum: number,
  priorSalaryPct: number,
  addOn: number,
) {
  return Math.max(
    Math.round((previousSalary * priorSalaryPct) / 100),
    minimum + addOn,
  );
}
