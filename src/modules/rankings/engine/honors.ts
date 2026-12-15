import type { Category } from './categories';

/**
 * V6 Phase 3: honors (PDF page 8). Pure: no database, no clock.
 *
 * At each season lock, among players with 15+ games that season:
 * - MVFP: locked rank #1;
 * - All-Fantasy 1st, 2nd and 3rd teams: locked ranks 1-5, 6-10, 11-15;
 * - All-Category: the leader in each of 8 categories (every category but
 *   turnovers). Highest per-game average in PTS, 3PM, REB, AST, STL and
 *   BLK; highest FG% and FT% impact. Ties share the spot. Display only.
 *
 * Supermax and 30% rookie max eligibility: All-Fantasy last season, or in
 * two of the last three seasons, or MVFP in any of the last three.
 */

export type HonorKind =
  | 'mvfp'
  | 'allFantasy1'
  | 'allFantasy2'
  | 'allFantasy3'
  | 'allCategory';

export const HONOR_KINDS: HonorKind[] = [
  'mvfp',
  'allFantasy1',
  'allFantasy2',
  'allFantasy3',
  'allCategory',
];

/** The 8 All-Category categories, in the PDF's order. */
export const HONOR_CATEGORIES: Exclude<Category, 'to'>[] = [
  'pts',
  'fg3m',
  'reb',
  'ast',
  'stl',
  'blk',
  'fgPct',
  'ftPct',
];

const CATEGORY_LABEL: Record<Exclude<Category, 'to'>, string> = {
  pts: 'PTS',
  fg3m: '3PM',
  reb: 'REB',
  ast: 'AST',
  stl: 'STL',
  blk: 'BLK',
  fgPct: 'FG%',
  ftPct: 'FT%',
};

export type HonorCandidate = {
  bdlPlayerId: number;
  gp: number;
  /** His own rank that season (1 = best). */
  rank: number;
  raw: Record<Category, number>;
};

export type SeasonHonor = {
  bdlPlayerId: number;
  honor: HonorKind;
  /** The category for All-Category; empty otherwise. */
  category: string;
  /** His locked rank, for MVFP and the All-Fantasy teams. */
  rank: number | null;
  /** The leading figure, for All-Category. */
  value: number | null;
};

/** Two figures this close count as a tie. */
const TIE = 1e-9;

export function seasonHonors(
  candidates: HonorCandidate[],
  minGames: number,
): SeasonHonor[] {
  const qualified = candidates
    .filter((c) => c.gp >= minGames)
    .sort((a, b) => a.rank - b.rank);
  const out: SeasonHonor[] = [];

  // The top 15 qualifiers, in rank order. Someone under 15 games can't take
  // a spot, so the 15 places are always filled when 15 players qualify.
  qualified.slice(0, 15).forEach((c, index) => {
    if (index === 0) {
      out.push({
        bdlPlayerId: c.bdlPlayerId,
        honor: 'mvfp',
        category: '',
        rank: c.rank,
        value: null,
      });
    }
    const team = (['allFantasy1', 'allFantasy2', 'allFantasy3'] as const)[
      Math.floor(index / 5)
    ];
    out.push({
      bdlPlayerId: c.bdlPlayerId,
      honor: team,
      category: '',
      rank: c.rank,
      value: null,
    });
  });

  for (const category of HONOR_CATEGORIES) {
    if (qualified.length === 0) break;
    const best = Math.max(...qualified.map((c) => c.raw[category]));
    for (const c of qualified) {
      if (Math.abs(c.raw[category] - best) > TIE) continue;
      out.push({
        bdlPlayerId: c.bdlPlayerId,
        honor: 'allCategory',
        category,
        rank: null,
        value: Math.round(best * 1000) / 1000,
      });
    }
  }
  return out;
}

/** "MVFP", "All-Fantasy 2nd Team", "All-Category (3PM)". */
export function honorLabel(honor: HonorKind, category = ''): string {
  switch (honor) {
    case 'mvfp':
      return 'MVFP';
    case 'allFantasy1':
      return 'All-Fantasy 1st Team';
    case 'allFantasy2':
      return 'All-Fantasy 2nd Team';
    case 'allFantasy3':
      return 'All-Fantasy 3rd Team';
    case 'allCategory': {
      const label = CATEGORY_LABEL[category as Exclude<Category, 'to'>];
      return label ? `All-Category (${label})` : 'All-Category';
    }
  }
}

const isAllFantasy = (honor: HonorKind) =>
  honor === 'allFantasy1' || honor === 'allFantasy2' || honor === 'allFantasy3';

/**
 * Supermax and 30% rookie max eligibility for a contract in season
 * `seasonStartYear` (2026 = 2026-27): All-Fantasy last season, or in two
 * of the last three, or MVFP in any of the last three. A MVFP entered on
 * its own (a commissioner's prior honor) also counts as All-Fantasy, as
 * the MVFP is always on the 1st team.
 */
export function honorsEligible(
  honors: { season: number; honor: HonorKind }[],
  seasonStartYear: number,
): boolean {
  const recent = [
    seasonStartYear - 1,
    seasonStartYear - 2,
    seasonStartYear - 3,
  ];
  const allFantasyIn = (season: number) =>
    honors.some(
      (h) =>
        h.season === season && (isAllFantasy(h.honor) || h.honor === 'mvfp'),
    );
  if (allFantasyIn(seasonStartYear - 1)) return true;
  if (recent.filter(allFantasyIn).length >= 2) return true;
  return honors.some((h) => h.honor === 'mvfp' && recent.includes(h.season));
}
