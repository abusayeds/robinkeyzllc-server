/**
 * V6 rankings: Contract Rank and the season lock (PDF pages 4-5).
 *
 * | Situation                                  | Contract Rank        |
 * |--------------------------------------------|----------------------|
 * | 15+ games this season                      | Live Rank            |
 * | Under 15 games, locked rank from last year | Last year's locked   |
 * | Under 15 games, no prior season, 10-14 gp  | Live Rank            |
 * | Under 10 games, no prior season            | Unranked             |
 *
 * Only games actually played count; missed games never lower a score.
 */

export type ContractSource = 'live' | 'priorLocked' | 'unranked';

export type CutoffOptions = {
  /** 15: games for a current-season Contract Rank. */
  gameCutoff: number;
  /** 10: with no prior season, Live Rank counts from here. */
  noPriorGameCutoff: number;
};

export type PriorLocked = {
  season: number;
  rank: number;
  score: number;
};

export type LiveFigures = {
  gp: number;
  rank: number | null;
  score: number | null;
};

export type ContractRank = {
  source: ContractSource;
  rank: number | null;
  score: number | null;
  /** The season a priorLocked value was locked in. */
  fromSeason: number | null;
};

export function contractRankFor(
  live: LiveFigures,
  prior: PriorLocked | null,
  options: CutoffOptions,
): ContractRank {
  const hasLive = live.rank !== null && live.score !== null;

  if (hasLive && live.gp >= options.gameCutoff) {
    return {
      source: 'live',
      rank: live.rank,
      score: live.score,
      fromSeason: null,
    };
  }
  if (prior) {
    return {
      source: 'priorLocked',
      rank: prior.rank,
      score: prior.score,
      fromSeason: prior.season,
    };
  }
  if (hasLive && live.gp >= options.noPriorGameCutoff) {
    return {
      source: 'live',
      rank: live.rank,
      score: live.score,
      fromSeason: null,
    };
  }
  return { source: 'unranked', rank: null, score: null, fromSeason: null };
}

/**
 * What the season lock saves for one player: his Contract Rank and the score
 * behind it on the last night of the regular season. Under 15 games carries
 * forward his previous locked values, which is exactly the Contract Rank
 * rule above, so the lock is that rule applied one final time.
 */
export function lockedValues(
  live: LiveFigures,
  prior: PriorLocked | null,
  options: CutoffOptions,
) {
  const contract = contractRankFor(live, prior, options);
  return {
    contractRank: contract.rank,
    contractScore: contract.score,
    contractSource: contract.source,
    carriedFromSeason:
      contract.source === 'priorLocked' ? contract.fromSeason : null,
  };
}
