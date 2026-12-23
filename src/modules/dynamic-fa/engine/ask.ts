// Dynamic Free Agency — the player's ask. Spec §3 as changed by V6 (PDF
// pages 8-11), as pure functions.
//
//   Ask = pay curve(blended score) x market temperature, then capped at his
//   max and floored at his minimum, both by years of service. Extensions
//   leave out market temperature. Age no longer moves the dollars; it only
//   sets how many years he asks for. The top-15 max rule is gone: the pay
//   curve gives the top half-player per team the full 35%.

/** Where his market value came from, as the pay curve gave it. */
export type PayCurveValue = {
  /** Share of the cap from the pay curve; null = unranked. */
  pctOfCap: number | null;
  blendedScore: number | null;
  /** For the screens: how the value was reached. */
  basis: string;
  /** Under 15 games: the blend leaves out the current season. */
  askUsesPreviousSeason: boolean;
};

export type MarketValue = {
  amount: number;
  pctOfCap: number;
  basis: string;
  source: 'payCurve' | 'minimum';
  blendedScore: number | null;
  askUsesPreviousSeason: boolean;
  /** V7 item 1: priced on the curve with the minimum anchor. */
  curve?: 'v7';
};

export type Temperature = 'hot' | 'normal' | 'cold';

export type TemperatureBands = {
  hotRatio: number; // 1.25
  coldRatio: number; // 0.75
  hotPct: number; // +10
  coldPct: number; // −15
};

export const DEFAULT_TEMPERATURE: TemperatureBands = {
  hotRatio: 1.25,
  coldRatio: 0.75,
  hotPct: 10,
  coldPct: -15,
};

/**
 * League buying power (cap space plus available mid-levels) against the
 * total market value of the free agents.
 */
export function marketTemperature(
  buyingPower: number,
  totalMarketValue: number,
  bands: TemperatureBands = DEFAULT_TEMPERATURE,
): { temperature: Temperature; ratio: number; adjustmentPct: number } {
  const ratio = totalMarketValue > 0 ? buyingPower / totalMarketValue : 1;
  if (ratio >= bands.hotRatio) {
    return { temperature: 'hot', ratio, adjustmentPct: bands.hotPct };
  }
  if (ratio < bands.coldRatio) {
    return { temperature: 'cold', ratio, adjustmentPct: bands.coldPct };
  }
  return { temperature: 'normal', ratio, adjustmentPct: 0 };
}

export const roundTo100k = (value: number) =>
  Math.round(value / 100_000) * 100_000;

export type AskInput = {
  value: PayCurveValue;
  salaryCap: number;
  maxSalary: number;
  minimumSalary: number;
  /** 0 for extensions and the own free agent window (not known yet). */
  temperaturePct: number;
  temperature: Temperature | null;
  forExtension?: boolean;
};

export type Ask = {
  ask: number;
  minimumTrack: boolean;
  market: MarketValue;
  temperaturePct: number;
  temperature: Temperature | null;
  /** The limit that bound the ask, if any. */
  limitedBy: 'max' | 'minimum' | null;
};

export function computeAsk(input: AskInput): Ask {
  const { value, salaryCap } = input;
  const temperaturePct = input.forExtension ? 0 : input.temperaturePct;
  const temperature = input.forExtension ? null : input.temperature;

  if (value.pctOfCap === null || salaryCap <= 0) {
    // V6 rule 14: an unranked player asks his minimum, in free agency and
    // for an extension alike.
    return {
      ask: input.minimumSalary,
      minimumTrack: !input.forExtension,
      market: {
        amount: input.minimumSalary,
        pctOfCap: salaryCap > 0 ? (input.minimumSalary / salaryCap) * 100 : 0,
        basis: value.basis,
        source: 'minimum',
        blendedScore: null,
        askUsesPreviousSeason: value.askUsesPreviousSeason,
        curve: 'v7',
      },
      temperaturePct: 0,
      temperature,
      limitedBy: 'minimum',
    };
  }

  const amount = Math.round((salaryCap * value.pctOfCap) / 100);
  let ask = roundTo100k(amount * (1 + temperaturePct / 100));
  let limitedBy: Ask['limitedBy'] = null;
  if (ask >= input.maxSalary) {
    ask = input.maxSalary;
    limitedBy = 'max';
  }
  if (ask <= input.minimumSalary) {
    ask = input.minimumSalary;
    limitedBy = 'minimum';
  }
  return {
    ask,
    minimumTrack: !input.forExtension && ask === input.minimumSalary,
    market: {
      amount,
      pctOfCap: value.pctOfCap,
      basis: value.basis,
      source: 'payCurve',
      blendedScore: value.blendedScore,
      askUsesPreviousSeason: value.askUsesPreviousSeason,
      curve: 'v7',
    },
    temperaturePct,
    temperature,
    limitedBy,
  };
}

/**
 * Interest bump, moratorium only: +5% when 3 teams offer at or above his
 * ask, +10% at 5 or more, never above his max.
 */
export function interestBumpPct(teamsAtOrAboveAsk: number) {
  if (teamsAtOrAboveAsk >= 5) return 10;
  if (teamsAtOrAboveAsk >= 3) return 5;
  return 0;
}

export function bumpedAsk(baseAsk: number, bumpPct: number, max: number) {
  return Math.min(max, roundTo100k(baseAsk * (1 + bumpPct / 100)));
}

/** Years he wants, by age. 27–30: 5 only from his own team with Bird rights. */
export function yearsWanted(input: {
  age: number;
  ownTeamWithBird: boolean;
  /** Locked draw for 37+ (1 or 2 years). */
  oldPlayerDraw: number;
}): number {
  const { age } = input;
  if (age <= 26) return 4;
  if (age <= 30) return input.ownTeamWithBird ? 5 : 4;
  if (age <= 33) return 3;
  if (age <= 36) return 2;
  return input.oldPlayerDraw < 0.5 ? 1 : 2;
}

/** Top-15 players and anyone 31+ also want a final-year player option. */
export const wantsPlayerOption = (isTop15: boolean, age: number) =>
  isTop15 || age >= 31;

export type AskingRange = { low: number; high: number };

/**
 * An asking range about `widthPct` wide with the real ask placed at a locked
 * random position inside it. `position` 0 puts the ask at the bottom.
 */
export function askingRange(
  ask: number,
  position: number,
  widthPct = 20,
): AskingRange {
  const width = (ask * widthPct) / 100;
  const low = Math.max(0, roundTo100k(ask - position * width));
  const high = Math.max(low, roundTo100k(low + width));
  // Rounding must never push the ask outside its own range.
  return { low: Math.min(low, ask), high: Math.max(high, ask) };
}

/** The range adjusted for a different length (§20: the length adjustments). */
export function rangeAtLength(
  range: AskingRange,
  lengthAdjPct: number,
): AskingRange {
  const f = 1 / (1 + lengthAdjPct / 100);
  return { low: Math.round(range.low * f), high: Math.round(range.high * f) };
}

/**
 * V7 item 14 — the player card's contract value zone. His salary (the average
 * of his remaining years, this season included) against his Avora value (his
 * extension ask): under 85% a bargain, over 115% overpaid, fair between.
 * Only the zone leaves the server, never the value or the ratio.
 */
export type ContractValueZone = 'bargain' | 'fair' | 'overpaid';

export function contractValueZone(
  averageSalary: number,
  avoraValue: number,
): ContractValueZone | null {
  if (!(avoraValue > 0) || !(averageSalary > 0)) return null;
  const ratio = averageSalary / avoraValue;
  if (ratio < 0.85) return 'bargain';
  if (ratio > 1.15) return 'overpaid';
  return 'fair';
}
