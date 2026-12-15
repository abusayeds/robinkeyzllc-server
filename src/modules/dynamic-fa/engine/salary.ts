// Dynamic Free Agency — contract shape, limits and raise rules.
// Spec §19 (contract limits) and §20 (offer screen), as pure functions.
//
// Every number the offer screen fills in comes from here, and the server
// checks every offer with the same functions, so the screen can never fill in
// something the server would refuse.

export type Shape = 'flat' | 'rising' | 'declining' | 'custom';

/** How the deal is paid for, as far as raises and length care. */
export type Funding =
  | 'capSpace'
  | 'birdRights' // re-signing / extending with Bird or Early Bird rights
  | 'nonBird' // re-signing own player with Non-Bird rights
  | 'nonTaxpayerMle'
  | 'taxpayerMle'
  | 'roomMle'
  | 'biAnnual'
  | 'minimum'
  | 'signAndTrade'
  | 'offerSheet'
  | 'disabledPlayerException';

export type DealKind =
  | 'freeAgency'
  | 'ownFreeAgentWindow'
  | 'veteranExtension'
  | 'rookieExtension';

export type ContractKind =
  | 'standard'
  | 'supermax'
  | 'nonGuaranteed'
  | 'partiallyGuaranteed'
  | 'veteranMinimum'
  | 'rookieScale'
  | 'twoWay';

// ---------------------------------------------------------------------------
// Shape: average per year → salary by year (§20 "Average per year math")
// ---------------------------------------------------------------------------

/**
 * Fills every year from an average, a length, a shape and a change per year.
 *
 *   Year 1 = average ÷ (1 + change × (years − 1) ÷ 2)   (minus for Declining)
 *
 * Each later year moves by the same step, a share of Year 1. The step is
 * rounded **down** to a whole dollar, so it never exceeds the allowed
 * percentage. Leftover dollars (so the total is exactly average × years) go
 * where they make a change smaller, never larger: Year 1 for Rising, the last
 * year for Declining.
 */
export function fillByShape(
  average: number,
  years: number,
  shape: Exclude<Shape, 'custom'>,
  changePct: number,
): number[] {
  if (years < 1) return [];
  const avg = Math.round(average);
  const total = avg * years;
  if (shape === 'flat' || changePct === 0 || years === 1) {
    return Array.from({ length: years }, () => avg);
  }

  const c = changePct / 100;
  const sign = shape === 'rising' ? 1 : -1;
  const steps = (years * (years - 1)) / 2;
  const rawYear1 = avg / (1 + (sign * c * (years - 1)) / 2);
  let step = Math.floor(c * rawYear1);

  // The step was measured against the unrounded Year 1. Once Year 1 is set,
  // it must still be within the allowed share of it; one dollar off is enough.
  for (;;) {
    const result = layOut(total, years, sign, step, steps);
    if (step <= c * result[0] || step === 0) return result;
    step -= 1;
  }
}

function layOut(
  total: number,
  years: number,
  sign: 1 | -1,
  step: number,
  steps: number,
): number[] {
  if (sign === 1) {
    const base = Math.floor((total - step * steps) / years);
    const leftover = total - step * steps - base * years;
    return Array.from(
      { length: years },
      (_, i) => base + step * i + (i === 0 ? leftover : 0),
    );
  }
  const base = Math.floor((total + step * steps) / years);
  const leftover = total + step * steps - base * years;
  return Array.from(
    { length: years },
    (_, i) => base - step * i + (i === years - 1 ? leftover : 0),
  );
}

/**
 * Salaries from a fixed Year 1 (used for "the most you can offer": Year 1 at
 * the limit, Rising 8%). Each later year moves by the change × Year 1,
 * rounded down to a whole dollar.
 */
export function fromYear1(
  year1: number,
  years: number,
  shape: Exclude<Shape, 'custom'>,
  changePct: number,
): number[] {
  const y1 = Math.round(year1);
  const step = shape === 'flat' ? 0 : Math.floor((y1 * changePct) / 100);
  const sign = shape === 'declining' ? -1 : 1;
  return Array.from({ length: years }, (_, i) => y1 + sign * step * i);
}

export const totalOf = (salaries: number[]) =>
  salaries.reduce((sum, s) => sum + s, 0);

export const averageOf = (salaries: number[]) =>
  salaries.length === 0 ? 0 : totalOf(salaries) / salaries.length;

/** What shape a list of salaries is, for the label above the years. */
export function shapeOf(salaries: number[]): {
  shape: Shape;
  changePct: number;
} {
  if (salaries.length <= 1) return { shape: 'flat', changePct: 0 };
  for (const shape of ['flat', 'rising', 'declining'] as const) {
    for (let pct = 0; pct <= 8; pct += 1) {
      if (shape === 'flat' && pct > 0) break;
      if (shape !== 'flat' && pct === 0) continue;
      const filled = fillByShape(
        averageOf(salaries),
        salaries.length,
        shape,
        pct,
      );
      if (filled.every((v, i) => v === salaries[i])) {
        return { shape, changePct: pct };
      }
    }
  }
  return { shape: 'custom', changePct: 0 };
}

// ---------------------------------------------------------------------------
// Raise and decrease rules (§20 table)
// ---------------------------------------------------------------------------

/**
 * The most a salary may change per year, as a percent of Year 1.
 *
 * 8% when re-signing or extending his own player with Bird or Early Bird
 * rights; 5% for every other signing (cap room, Non-Bird, the mid-levels even
 * with Bird rights, bi-annual, another team, offer sheets, sign-and-trades);
 * 0 for minimum, rookie scale and two-way deals, which follow their scale.
 */
export function maxChangePct(input: {
  funding: Funding;
  contractKind: ContractKind;
  dealKind: DealKind;
}): number {
  if (
    input.contractKind === 'veteranMinimum' ||
    input.contractKind === 'rookieScale' ||
    input.contractKind === 'twoWay' ||
    input.funding === 'minimum'
  ) {
    return 0;
  }
  if (
    input.dealKind === 'veteranExtension' ||
    input.dealKind === 'rookieExtension'
  ) {
    return 8;
  }
  return input.funding === 'birdRights' ? 8 : 5;
}

/** The change percentages the screen may offer: 0 to the max in 1% steps. */
export const legalChangePcts = (max: number) =>
  Array.from({ length: max + 1 }, (_, i) => i);

// ---------------------------------------------------------------------------
// Max salary (§19)
// ---------------------------------------------------------------------------

export type MaxInput = {
  salaryCap: number;
  yearsOfService: number;
  /** His previous contract's final-year salary, if any. */
  previousFinalYearSalary: number | null;
  /**
   * V6 Phase 3: honors make him eligible for the supermax and the 30%
   * rookie max (All-Fantasy last season or in 2 of the last 3, or MVFP in
   * any of the last 3). Replaced the top-15 rank rule.
   */
  honorsEligible: boolean;
  /** NBA eligibility: still with his original team, or acquired on his rookie deal. */
  supermaxEligible: boolean;
  /** Supermax is own team only, and never in a sign-and-trade. */
  ownTeam: boolean;
  signAndTrade: boolean;
  /** Rose rule: an honored player finishing his Rookie Scale deal, extending. */
  rookieExtension: boolean;
};

export type MaxResult = {
  amount: number;
  /** Which rule set it, for the screen: "25% max", "105% rule", … */
  rule: string;
};

const pctOfCap = (cap: number, pct: number) => Math.round((cap * pct) / 100);

/** Tier max by years of service: 25% (0–6), 30% (7–9), 35% (10+). */
export function tierMaxPct(yearsOfService: number) {
  if (yearsOfService >= 10) return 35;
  if (yearsOfService >= 7) return 30;
  return 25;
}

export function maxSalary(input: MaxInput): MaxResult {
  let pct = tierMaxPct(input.yearsOfService);
  let rule = `${pct}% max`;

  if (input.rookieExtension) {
    // Rookie extensions: 25%, or 30% with honors (Rose rule).
    pct = input.honorsEligible ? 30 : 25;
    rule = input.honorsEligible ? '30% max (Rose rule)' : '25% max';
  } else if (
    input.honorsEligible &&
    input.supermaxEligible &&
    input.ownTeam &&
    !input.signAndTrade &&
    input.yearsOfService >= 7 &&
    input.yearsOfService <= 9
  ) {
    pct = 35;
    rule = '35% supermax';
  }

  const tier = pctOfCap(input.salaryCap, pct);
  const prior = input.previousFinalYearSalary
    ? Math.round(input.previousFinalYearSalary * 1.05)
    : 0;
  if (prior > tier)
    return { amount: prior, rule: '105% of his previous salary' };
  return { amount: tier, rule };
}

// ---------------------------------------------------------------------------
// Contract length (§19)
// ---------------------------------------------------------------------------

export type LengthInput = {
  dealKind: DealKind;
  funding: Funding;
  contractKind: ContractKind;
  ownTeam: boolean;
  /** Full Bird (3+ years) or Early Bird (2). */
  bird: 'full' | 'early' | 'none';
  /** Extensions: seasons left on his current deal, counting this one. */
  yearsLeftOnCurrent?: number;
  isOfferSheet?: boolean;
};

export type LengthLimits = { min: number; max: number; why: string };

export function lengthLimits(input: LengthInput): LengthLimits {
  if (input.contractKind === 'twoWay') {
    return { min: 1, max: 2, why: 'Two-way deals run 1–2 years.' };
  }
  if (input.contractKind === 'veteranMinimum' || input.funding === 'minimum') {
    return { min: 1, max: 2, why: 'Veteran minimum deals run 1–2 years.' };
  }
  if (input.dealKind === 'veteranExtension') {
    const left = Math.max(1, input.yearsLeftOnCurrent ?? 1);
    return {
      min: 1,
      max: Math.max(1, 5 - left),
      why: 'A veteran extension runs up to 5 years in total, counting the years left on his current deal.',
    };
  }
  if (input.dealKind === 'rookieExtension') {
    return {
      min: 1,
      max: 5,
      why: 'A rookie-scale extension adds up to 5 years.',
    };
  }
  if (input.funding === 'signAndTrade') {
    return { min: 3, max: 4, why: 'A sign-and-trade runs 3 or 4 years.' };
  }
  if (input.funding === 'roomMle') {
    return { min: 1, max: 3, why: 'The room mid-level allows up to 3 years.' };
  }
  if (input.funding === 'nonTaxpayerMle') {
    return {
      min: 1,
      max: 4,
      why: 'The non-taxpayer mid-level allows up to 4 years.',
    };
  }
  if (input.funding === 'taxpayerMle' || input.funding === 'biAnnual') {
    return {
      min: 1,
      max: 2,
      why: 'This exception allows up to 2 years (NBA rule).',
    };
  }
  if (input.funding === 'disabledPlayerException') {
    return {
      min: 1,
      max: 1,
      why: 'A Disabled Player Exception signing is 1 year.',
    };
  }
  const min = input.isOfferSheet || input.funding === 'offerSheet' ? 2 : 1;
  if (input.ownTeam && input.bird === 'full') {
    return {
      min,
      max: 5,
      why: 'Re-signing with full Bird rights allows up to 5 years.',
    };
  }
  return {
    min,
    max: 4,
    why:
      min === 2
        ? 'An offer sheet runs at least 2 years and at most 4.'
        : 'Signing with this team allows up to 4 years.',
  };
}

/**
 * Over-38 rule (Avora simplification): a deal of 4 or more years can't run
 * into a season when he is 38 or older. Age is taken on Oct 1 of each season.
 */
export function over38Problem(input: {
  years: number;
  startSeasonStartYear: number;
  birthdate: Date | null;
}): string | null {
  if (input.years < 4 || !input.birthdate) return null;
  const lastSeason = input.startSeasonStartYear + input.years - 1;
  const age = ageOn(input.birthdate, new Date(Date.UTC(lastSeason, 9, 1)));
  if (age >= 38) {
    return `A ${input.years}-year deal would run into a season when he is ${age}. Deals of 4 or more years can't reach age 38; offer 3 years or fewer.`;
  }
  return null;
}

export function ageOn(birthdate: Date, on: Date): number {
  let age = on.getUTCFullYear() - birthdate.getUTCFullYear();
  const beforeBirthday =
    on.getUTCMonth() < birthdate.getUTCMonth() ||
    (on.getUTCMonth() === birthdate.getUTCMonth() &&
      on.getUTCDate() < birthdate.getUTCDate());
  if (beforeBirthday) age -= 1;
  return age;
}

// ---------------------------------------------------------------------------
// Checking a set of salaries (§20 "checked as the team types")
// ---------------------------------------------------------------------------

export type SalaryRules = {
  /** Year 1 may not exceed this (max, extension limit, funding source). */
  year1Cap: number;
  year1CapReason: string;
  minimum: number;
  maxChangePct: number;
  minYears: number;
  maxYears: number;
  lengthReason: string;
};

export type SalaryProblem = { rule: string; message: string };

export function salaryProblems(
  salaries: number[],
  rules: SalaryRules,
): SalaryProblem[] {
  const problems: SalaryProblem[] = [];
  const years = salaries.length;
  if (years < rules.minYears || years > rules.maxYears) {
    problems.push({
      rule: 'length',
      message: `${rules.lengthReason} (${rules.minYears}–${rules.maxYears} years.)`,
    });
  }
  if (years === 0) return problems;
  const y1 = salaries[0];
  if (y1 > rules.year1Cap) {
    problems.push({
      rule: 'year1Cap',
      message: `Year 1 is above ${rules.year1CapReason} (${money(rules.year1Cap)}). Closest legal: ${money(rules.year1Cap)}.`,
    });
  }
  salaries.forEach((s, i) => {
    if (s < rules.minimum) {
      problems.push({
        rule: 'minimum',
        message: `Year ${i + 1} is below his minimum salary (${money(rules.minimum)}). Raise the average or use a smaller change per year.`,
      });
    }
  });
  const limit = Math.floor((y1 * rules.maxChangePct) / 100);
  for (let i = 1; i < years; i += 1) {
    const change = salaries[i] - salaries[i - 1];
    if (Math.abs(change) > limit) {
      const closest = salaries[i - 1] + Math.sign(change) * limit;
      problems.push({
        rule: 'change',
        message: `Year ${i + 1} changes by ${money(Math.abs(change))}, more than ${rules.maxChangePct}% of Year 1 (${money(limit)}). Closest legal: ${money(closest)}.`,
      });
    }
  }
  return problems;
}

/**
 * "Fix to nearest legal amounts": the closest salaries that pass every rule.
 * Year 1 is pulled into [minimum, cap]; every later year into the allowed
 * change from the year before, and never below the minimum.
 */
export function fixToLegal(salaries: number[], rules: SalaryRules): number[] {
  const years = Math.min(
    Math.max(salaries.length, rules.minYears),
    rules.maxYears,
  );
  const padded = Array.from(
    { length: years },
    (_, i) => salaries[i] ?? salaries[salaries.length - 1] ?? rules.minimum,
  );
  const y1 = clamp(Math.round(padded[0]), rules.minimum, rules.year1Cap);
  const limit = Math.floor((y1 * rules.maxChangePct) / 100);
  const out = [y1];
  for (let i = 1; i < years; i += 1) {
    const prev = out[i - 1];
    out.push(
      Math.max(
        rules.minimum,
        clamp(Math.round(padded[i]), prev - limit, prev + limit),
      ),
    );
  }
  return out;
}

const clamp = (v: number, lo: number, hi: number) =>
  Math.min(Math.max(v, lo), Math.max(lo, hi));

export const money = (value: number) =>
  `$${Math.round(value).toLocaleString('en-US')}`;

/** "$17.86M" style, for notes and news. */
export function shortMoney(value: number) {
  const m = value / 1_000_000;
  return `$${m >= 10 ? m.toFixed(1) : m.toFixed(2)}M`;
}

// ---------------------------------------------------------------------------
// In-season proration (§12)
// ---------------------------------------------------------------------------

/**
 * Year 1 cap hit for an in-season signing:
 *   Year 1 salary × days left in the season ÷ total days in the season.
 * The season runs from the start of the regular season to the end of the
 * fantasy playoffs.
 */
export function proratedYear1(
  salary: number,
  signedOn: Date,
  seasonStart: Date,
  seasonEnd: Date,
): number {
  const day = 86_400_000;
  const total = Math.max(
    1,
    Math.round((seasonEnd.getTime() - seasonStart.getTime()) / day),
  );
  if (signedOn.getTime() <= seasonStart.getTime()) return salary;
  const left = Math.max(
    0,
    Math.round((seasonEnd.getTime() - signedOn.getTime()) / day),
  );
  return Math.round((salary * Math.min(left, total)) / total);
}
