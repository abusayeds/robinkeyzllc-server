import {
  CATEGORIES,
  Category,
  CategoryWeightSet,
  SeasonLine,
} from './categories';

/**
 * V6 rankings: one season's scores (PDF pages 2-3).
 *
 * - Counting categories: z = (player - pool mean) / pool spread.
 * - FG% and FT% by volume: impact = (player % - pool makes / pool attempts)
 *   x player attempts, then scored like a counting category.
 * - Turnovers count in reverse.
 * - Each z is capped at +/- cap; score = sum of weight x capped z.
 * - The pool is the top `poolSize` by score: score everyone, take the top,
 *   recompute the pool figures from that group and score again, `passes`
 *   times or until the pool stops changing.
 *
 * Pure: no database, no clock.
 */

export type ScoreOptions = {
  poolSize: number;
  passes: number;
  cap: number;
};

export type PlayerScore = {
  bdlPlayerId: number;
  gp: number;
  /** Capped category scores, before weighting. */
  z: Record<Category, number>;
  score: number;
  /** 1 = best. */
  rank: number;
  /**
   * The uncapped figure each category is measured on: per-game averages,
   * and FG%/FT% impact against the final pool. Used for the All-Category
   * leaders, which the +/- cap would otherwise tie.
   */
  raw: Record<Category, number>;
};

type PoolStats = {
  mean: Record<Category, number>;
  sd: Record<Category, number>;
  fgPct: number;
  ftPct: number;
};

function pct(makes: number, attempts: number) {
  return attempts > 0 ? makes / attempts : 0;
}

/** The raw figure each category is measured on, given the pool's FG%/FT%. */
function rawValues(
  line: SeasonLine,
  poolFgPct: number,
  poolFtPct: number,
): Record<Category, number> {
  return {
    pts: line.pts,
    reb: line.reb,
    ast: line.ast,
    stl: line.stl,
    blk: line.blk,
    fg3m: line.fg3m,
    to: line.to,
    fgPct: (pct(line.fgm, line.fga) - poolFgPct) * line.fga,
    ftPct: (pct(line.ftm, line.fta) - poolFtPct) * line.fta,
  };
}

function poolStats(pool: SeasonLine[]): PoolStats {
  const sum = (pick: (line: SeasonLine) => number) =>
    pool.reduce((total, line) => total + pick(line), 0);

  const fgPct = pct(
    sum((l) => l.fgm),
    sum((l) => l.fga),
  );
  const ftPct = pct(
    sum((l) => l.ftm),
    sum((l) => l.fta),
  );

  const values = pool.map((line) => rawValues(line, fgPct, ftPct));
  const mean = {} as Record<Category, number>;
  const sd = {} as Record<Category, number>;
  for (const category of CATEGORIES) {
    const list = values.map((v) => v[category]);
    const m = list.reduce((a, b) => a + b, 0) / Math.max(1, list.length);
    const variance =
      list.reduce((a, b) => a + (b - m) ** 2, 0) / Math.max(1, list.length);
    mean[category] = m;
    sd[category] = Math.sqrt(variance);
  }
  return { mean, sd, fgPct, ftPct };
}

function scoreAgainst(
  line: SeasonLine,
  stats: PoolStats,
  weights: CategoryWeightSet,
  cap: number,
) {
  const raw = rawValues(line, stats.fgPct, stats.ftPct);
  const z = {} as Record<Category, number>;
  let score = 0;
  for (const category of CATEGORIES) {
    const sd = stats.sd[category];
    let value = 0;
    if (sd > 0) {
      value =
        category === 'to'
          ? (stats.mean.to - raw.to) / sd
          : (raw[category] - stats.mean[category]) / sd;
    }
    value = Math.min(cap, Math.max(-cap, value));
    z[category] = value;
    score += weights[category] * value;
  }
  return { z, score, raw };
}

function ranked(
  lines: SeasonLine[],
  stats: PoolStats,
  weights: CategoryWeightSet,
  cap: number,
) {
  return lines
    .map((line) => ({
      line,
      ...scoreAgainst(line, stats, weights, cap),
    }))
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.line.gp - a.line.gp ||
        a.line.bdlPlayerId - b.line.bdlPlayerId,
    );
}

export function scoreSeason(
  lines: SeasonLine[],
  weights: CategoryWeightSet,
  options: ScoreOptions,
): PlayerScore[] {
  // A player who has not played has nothing to average.
  const played = lines.filter((line) => line.gp > 0);
  if (played.length === 0) return [];

  const poolSize = Math.max(1, Math.floor(options.poolSize));
  const passes = Math.max(1, Math.floor(options.passes));

  // First pass: everyone is the pool.
  let stats = poolStats(played);
  let order = ranked(played, stats, weights, options.cap);
  let poolKey = '';

  for (let pass = 0; pass < passes; pass += 1) {
    const pool = order.slice(0, poolSize).map((row) => row.line);
    const key = pool
      .map((line) => line.bdlPlayerId)
      .sort((a, b) => a - b)
      .join(',');
    if (key === poolKey) break;
    poolKey = key;
    stats = poolStats(pool);
    order = ranked(played, stats, weights, options.cap);
  }

  return order.map((row, index) => ({
    bdlPlayerId: row.line.bdlPlayerId,
    gp: row.line.gp,
    z: row.z,
    score: row.score,
    rank: index + 1,
    raw: row.raw,
  }));
}
