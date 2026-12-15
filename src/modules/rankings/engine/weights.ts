import { CATEGORIES, Category, CategoryWeightSet } from './categories';

/**
 * V6 rankings: the yearly category weights (PDF page 4), the G-score method.
 *
 * 1. Each pool player's games are grouped into Monday-Sunday weeks and each
 *    category totalled per week. FG% and FT% use the week's impact.
 * 2. Between-player spread (sigma^2): the variance of players' weekly
 *    averages across the pool.
 * 3. Week-to-week swing (tau^2): each player's variance of his weekly
 *    totals, averaged across the pool.
 * 4. w = sigma / sqrt(sigma^2 + 1.04 tau^2), then all nine scaled to average 1.
 */

export type WeekTotals = {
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

export type GameLine = WeekTotals & { bdlPlayerId: number; date: Date };

/** The Monday (UTC date) a game date's week starts on. */
export function weekStart(date: Date): string {
  const d = new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()),
  );
  const offset = (d.getUTCDay() + 6) % 7; // Monday = 0
  d.setUTCDate(d.getUTCDate() - offset);
  return d.toISOString().slice(0, 10);
}

const empty = (): WeekTotals => ({
  pts: 0,
  reb: 0,
  ast: 0,
  stl: 0,
  blk: 0,
  fg3m: 0,
  to: 0,
  fgm: 0,
  fga: 0,
  ftm: 0,
  fta: 0,
});

/** Game lines → each player's weekly totals. */
export function weeklyTotals(lines: GameLine[]) {
  const byPlayer = new Map<number, Map<string, WeekTotals>>();
  for (const line of lines) {
    const weeks =
      byPlayer.get(line.bdlPlayerId) ?? new Map<string, WeekTotals>();
    byPlayer.set(line.bdlPlayerId, weeks);
    const key = weekStart(line.date);
    const week = weeks.get(key) ?? empty();
    weeks.set(key, week);
    for (const k of Object.keys(week) as (keyof WeekTotals)[]) {
      week[k] += line[k];
    }
  }
  return byPlayer;
}

const variance = (list: number[]) => {
  if (list.length === 0) return 0;
  const m = list.reduce((a, b) => a + b, 0) / list.length;
  return list.reduce((a, b) => a + (b - m) ** 2, 0) / list.length;
};

/**
 * Weights from weekly totals. `weeks` maps each pool player to his weeks.
 * Returns null when there is too little data (under 2 players with 2+
 * weeks), so the caller keeps the weights it has.
 */
export function gScoreWeights(
  weeks: Map<number, WeekTotals[]>,
): CategoryWeightSet | null {
  const players = [...weeks.values()].filter((list) => list.length >= 2);
  if (players.length < 2) return null;

  let fgm = 0;
  let fga = 0;
  let ftm = 0;
  let fta = 0;
  for (const list of players) {
    for (const w of list) {
      fgm += w.fgm;
      fga += w.fga;
      ftm += w.ftm;
      fta += w.fta;
    }
  }
  const poolFg = fga > 0 ? fgm / fga : 0;
  const poolFt = fta > 0 ? ftm / fta : 0;

  const value = (w: WeekTotals, category: Category) => {
    if (category === 'fgPct')
      return (w.fga > 0 ? w.fgm / w.fga - poolFg : 0) * w.fga;
    if (category === 'ftPct')
      return (w.fta > 0 ? w.ftm / w.fta - poolFt : 0) * w.fta;
    return w[category];
  };

  const raw = {} as CategoryWeightSet;
  for (const category of CATEGORIES) {
    const averages: number[] = [];
    const swings: number[] = [];
    for (const list of players) {
      const totals = list.map((w) => value(w, category));
      averages.push(totals.reduce((a, b) => a + b, 0) / totals.length);
      swings.push(variance(totals));
    }
    const sigma2 = variance(averages);
    const tau2 = swings.reduce((a, b) => a + b, 0) / swings.length;
    const denom = Math.sqrt(sigma2 + 1.04 * tau2);
    raw[category] = denom > 0 ? Math.sqrt(sigma2) / denom : 0;
  }

  const mean =
    CATEGORIES.reduce((sum, c) => sum + raw[c], 0) / CATEGORIES.length;
  if (!(mean > 0)) return null;
  const out = {} as CategoryWeightSet;
  for (const category of CATEGORIES) {
    out[category] = Math.round((raw[category] / mean) * 1000) / 1000;
  }
  return out;
}
