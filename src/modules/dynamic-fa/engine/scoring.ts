// Dynamic Free Agency — offer value, team strength, ties and decisions.
// Spec §6 (and §11 for two-way offers).

import type { Motivation } from './agent';

export type Tier = 'contender' | 'playoff' | 'middle' | 'rebuilding';

export const TIER_LABEL: Record<Tier, string> = {
  contender: 'Contender',
  playoff: 'Playoff',
  middle: 'Middle',
  rebuilding: 'Rebuilding',
};

export type ScoringTable = {
  yearShortPct: number; // −5 per year short (V6; was −10)
  yearExtraPct: number; // +5 per extra year (0 for top-15)
  playerOptionPct: number; // +5 when he asked for it and it's included
  teamOptionOrPartialPct: number; // −5
  homeTeamPct: number; // +3
  loyalHomePct: [number, number, number]; // 10 / 15 / 20 by tenure
  burnedBridgePct: number; // −5
  twoWayExtraYearPct: number; // −5 per year beyond 1 among two-way offers
  tierByMotivation: Record<Motivation, Partial<Record<Tier, number>>>;
};

export const DEFAULT_SCORING: ScoringTable = {
  yearShortPct: -5,
  yearExtraPct: 5,
  playerOptionPct: 5,
  teamOptionOrPartialPct: -5,
  homeTeamPct: 3,
  loyalHomePct: [10, 15, 20],
  burnedBridgePct: -5,
  twoWayExtraYearPct: -5,
  tierByMotivation: {
    moneyFirst: { contender: 3 },
    wantsToWin: { contender: 10, playoff: 5, rebuilding: -5 },
    loyal: {},
    // A title chaser with no contender offer behaves like Wants to win.
    titleChaser: { contender: 10, playoff: 5, rebuilding: -5 },
  },
};

export type OfferForScoring = {
  teamId: number;
  salaries: number[]; // as entered; value uses the average
  twoWay: boolean;
  hasPlayerOption: boolean;
  /** A team option, or any partially / non-guaranteed year. */
  hasTeamOptionOrPartial: boolean;
  isHomeTeam: boolean;
  tier: Tier;
  burnedBridge: boolean;
};

export type PlayerForScoring = {
  yearsWanted: number;
  wantsPlayerOption: boolean;
  isTop15: boolean;
  motivation: Motivation;
  yearsWithTeam: number;
};

export type Adjustment = { label: string; pct: number };

/** Length adjustment alone: −5% per year short (V6), +5% per extra year. */
export function lengthAdjustmentPct(
  years: number,
  yearsWanted: number,
  isTop15: boolean,
  table: ScoringTable = DEFAULT_SCORING,
) {
  if (years < yearsWanted) return (yearsWanted - years) * table.yearShortPct;
  if (years > yearsWanted) {
    return isTop15 ? 0 : (years - yearsWanted) * table.yearExtraPct;
  }
  return 0;
}

export function homeBonusPct(
  motivation: Motivation,
  yearsWithTeam: number,
  table: ScoringTable = DEFAULT_SCORING,
) {
  if (motivation !== 'loyal') return table.homeTeamPct;
  if (yearsWithTeam >= 8) return table.loyalHomePct[2];
  if (yearsWithTeam >= 5) return table.loyalHomePct[1];
  if (yearsWithTeam >= 3) return table.loyalHomePct[0];
  return table.homeTeamPct;
}

export function adjustments(
  offer: OfferForScoring,
  player: PlayerForScoring,
  table: ScoringTable = DEFAULT_SCORING,
): Adjustment[] {
  const out: Adjustment[] = [];
  const years = offer.salaries.length;
  if (offer.twoWay) {
    if (years > 1) {
      out.push({
        label: `Two-way, ${years} years`,
        pct: (years - 1) * table.twoWayExtraYearPct,
      });
    }
  } else {
    const len = lengthAdjustmentPct(
      years,
      player.yearsWanted,
      player.isTop15,
      table,
    );
    if (len !== 0) {
      out.push({
        label:
          years < player.yearsWanted
            ? `${player.yearsWanted - years} year${player.yearsWanted - years > 1 ? 's' : ''} short`
            : `${years - player.yearsWanted} extra year${years - player.yearsWanted > 1 ? 's' : ''}`,
        pct: len,
      });
    }
    if (player.wantsPlayerOption && offer.hasPlayerOption) {
      out.push({
        label: 'Player option he asked for',
        pct: table.playerOptionPct,
      });
    }
    if (offer.hasTeamOptionOrPartial) {
      out.push({
        label: 'Team option or non-guaranteed year',
        pct: table.teamOptionOrPartialPct,
      });
    }
  }
  if (offer.isHomeTeam) {
    out.push({
      label: 'Home team',
      pct: homeBonusPct(player.motivation, player.yearsWithTeam, table),
    });
  }
  const tierPct = table.tierByMotivation[player.motivation][offer.tier] ?? 0;
  if (tierPct !== 0) {
    out.push({ label: `Team tier: ${offer.tier}`, pct: tierPct });
  }
  if (offer.burnedBridge) {
    out.push({ label: 'Burned bridge', pct: table.burnedBridgePct });
  }
  return out;
}

/** Offer value = average annual salary × (1 + the sum of the adjustments). */
export function offerValue(
  offer: OfferForScoring,
  player: PlayerForScoring,
  table: ScoringTable = DEFAULT_SCORING,
): { value: number; aav: number; adjustments: Adjustment[] } {
  const aav =
    offer.salaries.reduce((s, v) => s + v, 0) /
    Math.max(1, offer.salaries.length);
  const adj = adjustments(offer, player, table);
  const sum = adj.reduce((s, a) => s + a.pct, 0);
  return { value: Math.round(aav * (1 + sum / 100)), aav, adjustments: adj };
}

/**
 * V6 (page 16, item 3): the value an owner can work out for himself, from
 * what he can see: the length against the years wanted, the options, and the
 * plain home-team bonus. Hidden motivation (the Loyal home bonus), team tier
 * and a burned bridge count only when the player decides, so the live check,
 * the "For N years" line and the agent's reply (counter, meets ask, declined)
 * all use this and give nothing hidden away.
 */
export function visibleOfferValue(
  offer: Pick<
    OfferForScoring,
    | 'salaries'
    | 'twoWay'
    | 'hasPlayerOption'
    | 'hasTeamOptionOrPartial'
    | 'isHomeTeam'
  >,
  player: Pick<
    PlayerForScoring,
    'yearsWanted' | 'wantsPlayerOption' | 'isTop15'
  >,
  table: ScoringTable = DEFAULT_SCORING,
) {
  // Money first, middle tier, no tenure: no tier bonus and only the plain
  // home-team bonus, whatever his real motivation.
  return offerValue(
    { ...offer, teamId: 0, tier: 'middle', burnedBridge: false },
    { ...player, motivation: 'moneyFirst', yearsWithTeam: 0 },
    table,
  );
}

// ---------------------------------------------------------------------------
// Team strength (§6)
// ---------------------------------------------------------------------------

export type TeamStrengthInput = {
  teamId: number;
  /** Last season's record; ties count as half a win. Null in a first season. */
  wins: number | null;
  losses: number | null;
  ties: number | null;
  /**
   * V6: Avora contract scores of every player (agreed deals included); null
   * for a player with none.
   */
  playerScores: (number | null)[];
};

export type TeamStrength = {
  teamId: number;
  standingsScore: number | null;
  rosterScore: number;
  rosterAvgScore: number;
  strength: number;
  place: number;
  tier: Tier;
};

/** Place → 0–100, 1st = 100, last = 0, evenly spaced. */
const placeScore = (place: number, n: number) =>
  n <= 1 ? 100 : (100 * (n - place)) / (n - 1);

/**
 * Ranks values best-first and gives tied values the same place (the best of
 * the places they share).
 */
function places<T>(items: T[], key: (t: T) => number, higherIsBetter: boolean) {
  const sorted = [...items].sort((a, b) =>
    higherIsBetter ? key(b) - key(a) : key(a) - key(b),
  );
  const out = new Map<T, number>();
  sorted.forEach((item, i) => {
    const prev = sorted[i - 1];
    out.set(item, i > 0 && key(prev) === key(item) ? out.get(prev)! : i + 1);
  });
  return out;
}

/**
 * V6: the average Avora score of his top 10 players. A player with no score,
 * and an empty roster spot, counts as `unscoredAs` (the lowest score).
 */
export function rosterAverageScore(
  scores: (number | null)[],
  unscoredAs: number,
) {
  const values = scores
    .map((s) => s ?? unscoredAs)
    .sort((a, b) => b - a)
    .slice(0, 10);
  while (values.length < 10) values.push(unscoredAs);
  return values.reduce((s, v) => s + v, 0) / 10;
}

/** Contender top 20%, Playoff next 30%, Middle next 25%, Rebuilding last 25%; cutoffs rounded down. */
export function tierForPlace(place: number, n: number): Tier {
  if (place <= Math.floor(n * 0.2)) return 'contender';
  if (place <= Math.floor(n * 0.5)) return 'playoff';
  if (place <= Math.floor(n * 0.75)) return 'middle';
  return 'rebuilding';
}

export function teamStrengths(
  teams: TeamStrengthInput[],
  opts: { unscoredAs: number; useStandings: boolean },
): TeamStrength[] {
  const n = teams.length;
  const withAvg = teams.map((t) => ({
    t,
    avg: rosterAverageScore(t.playerScores, opts.unscoredAs),
    pct:
      t.wins === null || t.losses === null
        ? null
        : (() => {
            const games = t.wins + t.losses + (t.ties ?? 0);
            return games > 0 ? (t.wins + (t.ties ?? 0) / 2) / games : 0;
          })(),
  }));
  const rosterPlaces = places(withAvg, (x) => x.avg, true);
  const useStandings =
    opts.useStandings && withAvg.every((x) => x.pct !== null);
  const standingPlaces = useStandings
    ? places(withAvg, (x) => x.pct ?? 0, true)
    : null;

  const scored = withAvg.map((x) => {
    const rosterScore = placeScore(rosterPlaces.get(x)!, n);
    const standingsScore = standingPlaces
      ? placeScore(standingPlaces.get(x)!, n)
      : null;
    const strength =
      standingsScore === null
        ? rosterScore
        : (standingsScore + rosterScore) / 2;
    return { x, rosterScore, standingsScore, strength };
  });
  const order = [...scored].sort(
    (a, b) => b.strength - a.strength || a.x.t.teamId - b.x.t.teamId,
  );
  return order.map((s, i) => ({
    teamId: s.x.t.teamId,
    standingsScore: s.standingsScore,
    rosterScore: s.rosterScore,
    rosterAvgScore: s.x.avg,
    strength: s.strength,
    place: i + 1,
    tier: tierForPlace(i + 1, n),
  }));
}

// ---------------------------------------------------------------------------
// Picking the winner (§6 ties, §11 two-way, §4 title chaser)
// ---------------------------------------------------------------------------

export type Candidate = {
  offerId: number;
  teamId: number;
  value: number;
  twoWay: boolean;
  /** V6 5.1: any standard contract offer beats a 10-day offer. */
  tenDay?: boolean;
  tier: Tier;
  strength: number;
  tieBreak: number; // locked per player and team
};

/**
 * The offer he takes among those that clear his floor, or null.
 *
 * - A standard contract always beats a two-way offer, and (V6 5.1) any
 *   standard contract offer beats a 10-day offer.
 * - A title chaser considers contender offers first and takes the best that
 *   clears his floor (which may drop to the minimum for a contender).
 * - Ties: highest value by any amount; then the stronger team by exact
 *   strength score; then the locked random pick. Never who offered first.
 */
export function pickBest(
  candidates: Candidate[],
  floor: number,
  opts: { titleChaser: boolean; contenderFloor?: number },
): Candidate | null {
  const best = (list: Candidate[]) =>
    [...list].sort(
      (a, b) =>
        b.value - a.value || b.strength - a.strength || b.tieBreak - a.tieBreak,
    )[0] ?? null;

  const choose = (list: Candidate[], floorFor: (c: Candidate) => number) => {
    const clearing = list.filter((c) => c.value >= floorFor(c));
    const standard = clearing.filter((c) => !c.twoWay && !c.tenDay);
    if (standard.length > 0) return best(standard);
    const tenDay = clearing.filter((c) => c.tenDay);
    return best(tenDay.length > 0 ? tenDay : clearing);
  };

  if (opts.titleChaser) {
    const contenders = candidates.filter((c) => c.tier === 'contender');
    const pick = choose(contenders, () => opts.contenderFloor ?? floor);
    if (pick) return pick;
  }
  return choose(candidates, () => floor);
}

/** Hot players: 3 or more teams offering above his floor. */
export const isHot = (
  values: { teamId: number; value: number }[],
  floor: number,
) =>
  new Set(values.filter((v) => v.value > floor).map((v) => v.teamId)).size >= 3;

/** One-line "why he chose" note, stored with the decision. */
export function whyHeChose(input: {
  playerName: string;
  teamName: string;
  motivation: Motivation;
  value: number;
  runnerUpValue: number | null;
  adjustments: Adjustment[];
  tieBrokenBy: 'value' | 'strength' | 'random';
}) {
  const parts = input.adjustments
    .filter((a) => a.pct !== 0)
    .map((a) => `${a.label} ${a.pct > 0 ? '+' : ''}${a.pct}%`);
  const edge =
    input.tieBrokenBy === 'strength'
      ? ' Tied on value; the stronger team won.'
      : input.tieBrokenBy === 'random'
        ? ' Tied on value and strength; settled by the locked random pick.'
        : '';
  return `${input.playerName} chose ${input.teamName}: the best offer value for him${parts.length ? ` (${parts.join(', ')})` : ''}.${edge}`;
}
