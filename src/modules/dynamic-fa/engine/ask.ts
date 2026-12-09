// Dynamic Free Agency — the player's ask. Spec §3, as pure functions.
//
//   Ask = market value × age × market temperature, then limits.

import { defaultMarketValue, RankBand } from '../../rankings/rankings.rules';

/** One league contract in the market snapshot, as % of the league's cap. */
export type MarketContract = { rank: number; pctOfCap: number };

export type MarketValue = {
  amount: number;
  pctOfCap: number;
  /** "players ranked 35–45", or the fallback used. */
  basis: string;
  fromRank: number | null;
  toRank: number | null;
  sample: number;
  source: 'median' | 'defaultTable' | 'max' | 'minimum';
};

/** ±5 ranks for 1–50, ±10 for 51–150, ±20 beyond. */
export function bandWidth(rank: number) {
  if (rank <= 50) return 5;
  if (rank <= 150) return 10;
  return 20;
}

/** About 5 contracts make a market. */
export const MIN_SAMPLE = 5;
/** How many times the band may widen (by its own width) before the table. */
export const MAX_WIDENINGS = 3;

export function median(values: number[]) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * The median salary of veterans ranked near him, as % of the cap, from the
 * league's own contracts. Thin bands widen; if still thin, the Super Admin's
 * default rank → % of cap table decides.
 */
export function marketValue(input: {
  rank: number | null;
  salaryCap: number;
  market: MarketContract[];
  defaultTable: RankBand[];
  maxSalary: number;
  minimumSalary: number;
}): MarketValue {
  const { rank, salaryCap } = input;
  if (rank === null) {
    return {
      amount: input.minimumSalary,
      pctOfCap: (input.minimumSalary / salaryCap) * 100,
      basis: 'Unranked: minimum track',
      fromRank: null,
      toRank: null,
      sample: 0,
      source: 'minimum',
    };
  }

  const width = bandWidth(rank);
  for (let widen = 0; widen <= MAX_WIDENINGS; widen += 1) {
    const half = width * (widen + 1);
    const fromRank = Math.max(1, rank - half);
    const toRank = rank + half;
    const sample = input.market.filter(
      (c) => c.rank >= fromRank && c.rank <= toRank,
    );
    if (sample.length >= MIN_SAMPLE) {
      const pct = median(sample.map((c) => c.pctOfCap));
      return {
        amount: Math.round((salaryCap * pct) / 100),
        pctOfCap: pct,
        basis: `players ranked ${fromRank}–${toRank}`,
        fromRank,
        toRank,
        sample: sample.length,
        source: 'median',
      };
    }
  }

  const fallback = defaultMarketValue(rank, input.defaultTable);
  if (fallback.kind === 'max') {
    return {
      amount: input.maxSalary,
      pctOfCap: (input.maxSalary / salaryCap) * 100,
      basis: 'default table: his max',
      fromRank: null,
      toRank: null,
      sample: 0,
      source: 'max',
    };
  }
  if (fallback.kind === 'minimum') {
    return {
      amount: input.minimumSalary,
      pctOfCap: (input.minimumSalary / salaryCap) * 100,
      basis: 'default table: minimum',
      fromRank: null,
      toRank: null,
      sample: 0,
      source: 'minimum',
    };
  }
  return {
    amount: Math.round((salaryCap * fallback.pct) / 100),
    pctOfCap: fallback.pct,
    basis: `default table: ${fallback.pct}% of the cap`,
    fromRank: null,
    toRank: null,
    sample: 0,
    source: 'defaultTable',
  };
}

/** Age adjustment, same in every league: 31–33 −10%, 34+ −20%. */
export function ageAdjustmentPct(
  age: number,
  bands: { midAge: number; midPct: number; oldAge: number; oldPct: number } = {
    midAge: 31,
    midPct: -10,
    oldAge: 34,
    oldPct: -20,
  },
) {
  if (age >= bands.oldAge) return bands.oldPct;
  if (age >= bands.midAge) return bands.midPct;
  return 0;
}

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
  rank: number | null;
  age: number;
  salaryCap: number;
  market: MarketContract[];
  defaultTable: RankBand[];
  maxSalary: number;
  minimumSalary: number;
  /** 0 for extensions and the own free agent window (not known yet). */
  temperaturePct: number;
  temperature: Temperature | null;
  /** Unranked extension candidates ask their current salary. */
  currentSalary?: number | null;
  forExtension?: boolean;
  /** §18 tunable age cuts (default 31–33 −10%, 34+ −20%). */
  ageBands?: { midAge: number; midPct: number; oldAge: number; oldPct: number };
};

export type Ask = {
  ask: number;
  isTop15: boolean;
  minimumTrack: boolean;
  market: MarketValue;
  agePct: number;
  temperaturePct: number;
  temperature: Temperature | null;
  /** The limit that bound the ask, if any. */
  limitedBy: 'top15Max' | 'max' | 'minimum' | null;
};

export function computeAsk(input: AskInput): Ask {
  const isTop15 = input.rank !== null && input.rank <= 15;
  const market = marketValue(input);
  const agePct = ageAdjustmentPct(input.age, input.ageBands);

  if (input.rank === null) {
    // Unranked: minimum track in free agency; an extension candidate asks
    // his current salary, never below the minimum.
    const ask =
      input.forExtension && input.currentSalary
        ? Math.max(input.minimumSalary, input.currentSalary)
        : input.minimumSalary;
    return {
      ask,
      isTop15: false,
      minimumTrack: !input.forExtension,
      market,
      agePct: 0,
      temperaturePct: 0,
      temperature: input.temperature,
      limitedBy: ask === input.minimumSalary ? 'minimum' : null,
    };
  }

  if (isTop15) {
    return {
      ask: input.maxSalary,
      isTop15,
      minimumTrack: false,
      market,
      agePct,
      temperaturePct: input.temperaturePct,
      temperature: input.temperature,
      limitedBy: 'top15Max',
    };
  }

  const raw =
    market.amount * (1 + agePct / 100) * (1 + input.temperaturePct / 100);
  let ask = roundTo100k(raw);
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
    isTop15,
    minimumTrack: ask === input.minimumSalary,
    market,
    agePct,
    temperaturePct: input.temperaturePct,
    temperature: input.temperature,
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
