/**
 * V6 rankings: the nine 9-cat categories and the starting weights
 * (PDF pages 2-4).
 */

export const CATEGORIES = [
  'pts',
  'reb',
  'ast',
  'stl',
  'blk',
  'fg3m',
  'to',
  'fgPct',
  'ftPct',
] as const;

export type Category = (typeof CATEGORIES)[number];

export type CategoryWeightSet = Record<Category, number>;

/**
 * Used until Avora's first yearly calculation (from 2022-23 NBA data, scaled
 * to average 1). PDF page 4.
 */
export const STARTING_WEIGHTS: CategoryWeightSet = {
  ast: 1.19,
  fg3m: 1.14,
  reb: 1.09,
  blk: 1.08,
  pts: 1.03,
  to: 0.98,
  ftPct: 0.92,
  fgPct: 0.89,
  stl: 0.7,
};

/** A player's season per-game averages, as the feed gives them. */
export type SeasonLine = {
  bdlPlayerId: number;
  gp: number;
  pts: number;
  reb: number;
  ast: number;
  stl: number;
  blk: number;
  fg3m: number;
  to: number;
  fgm: number;
  fga: number;
  ftm: number;
  fta: number;
};

/** The column on a stored row that holds each category's score. */
export const Z_COLUMN: Record<Category, string> = {
  pts: 'zPts',
  reb: 'zReb',
  ast: 'zAst',
  stl: 'zStl',
  blk: 'zBlk',
  fg3m: 'zFg3m',
  to: 'zTo',
  fgPct: 'zFgPct',
  ftPct: 'zFtPct',
};

/**
 * Reads a weight set from stored JSON, falling back to the starting weight
 * for anything missing or not a positive number.
 */
export function readWeights(raw: unknown): CategoryWeightSet {
  const source = (raw ?? {}) as Partial<Record<Category, unknown>>;
  const out = { ...STARTING_WEIGHTS };
  for (const category of CATEGORIES) {
    const value = source[category];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      out[category] = value;
    }
  }
  return out;
}
