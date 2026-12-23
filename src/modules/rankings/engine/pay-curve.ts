/**
 * V6 rankings: the pay curve (PDF pages 6-7).
 *
 * Each anchor is a position on the global ranking, set as players per team
 * and multiplied by the league's team count. The anchor's score is the score
 * of the player at that position. A blended score is placed on a straight
 * line between the two anchors it falls between; above the first anchor it
 * gets the first share, below the last the last share.
 *
 * The 0.8333, 2.1667 and 3.3333 per-team values reproduce the PDF's table
 * for both league sizes (#25/#65/#100 in 30 teams, #10/#26/#40 in 12).
 *
 * V7 (item 1): below the last anchor the curve does not stay flat. A fixed
 * anchor at 13 players per team sits at the player's own minimum for his
 * years of service: from the last anchor to it the share slides on a
 * straight line down to his minimum, and at or past it he asks his minimum.
 */

export type PayAnchor = { perTeam: number; pct: number };

export const DEFAULT_PAY_CURVE: PayAnchor[] = [
  { perTeam: 0.5, pct: 35 },
  { perTeam: 0.8333, pct: 29 },
  { perTeam: 1.5, pct: 23 },
  { perTeam: 2.1667, pct: 17 },
  { perTeam: 3.3333, pct: 14 },
  { perTeam: 5, pct: 9 },
  { perTeam: 7.1, pct: 6 },
  { perTeam: 10, pct: 2.5 },
];

/** V7 item 1: the minimum anchor, 13 players per team (#78 in 6 teams). */
export const MINIMUM_ANCHOR_PER_TEAM = 13;

/** Reads anchors from stored JSON, or the defaults when it is not usable. */
export function readPayCurve(raw: unknown): PayAnchor[] {
  if (!Array.isArray(raw) || raw.length < 2) return DEFAULT_PAY_CURVE;
  const anchors = raw
    .map((item: unknown) => item as Partial<PayAnchor>)
    .filter(
      (a): a is PayAnchor =>
        typeof a.perTeam === 'number' &&
        a.perTeam > 0 &&
        typeof a.pct === 'number' &&
        a.pct >= 0,
    )
    .sort((a, b) => a.perTeam - b.perTeam);
  return anchors.length >= 2 ? anchors : DEFAULT_PAY_CURVE;
}

/** Problems with a proposed curve, for the Super Admin's form. */
export function payCurveProblems(anchors: PayAnchor[]): string[] {
  const problems: string[] = [];
  if (anchors.length < 2)
    problems.push('The pay curve needs at least two anchors.');
  const sorted = [...anchors].sort((a, b) => a.perTeam - b.perTeam);
  for (let i = 0; i < sorted.length; i += 1) {
    const a = sorted[i];
    if (!(a.perTeam > 0)) problems.push('Players per team must be above 0.');
    if (!(a.pct >= 0 && a.pct <= 100))
      problems.push('Share of cap must be between 0 and 100.');
    if (i > 0 && sorted[i - 1].perTeam === a.perTeam)
      problems.push('Two anchors share the same players per team.');
    if (i > 0 && sorted[i - 1].pct < a.pct)
      problems.push('Share of cap must fall as players per team rises.');
  }
  return [...new Set(problems)];
}

/** An anchor's position in a league of `teamCount` teams (1 = best). */
export function anchorPosition(perTeam: number, teamCount: number) {
  return Math.max(1, Math.round(perTeam * teamCount));
}

export type PlacedAnchor = PayAnchor & { position: number; score: number };

/**
 * Anchor scores for a league size, from a list of season scores (any order).
 * An anchor past the end of the list takes the last score.
 */
export function placeAnchors(
  anchors: PayAnchor[],
  scores: number[],
  teamCount: number,
): PlacedAnchor[] {
  const sorted = [...scores].sort((a, b) => b - a);
  if (sorted.length === 0) return [];
  return [...anchors]
    .sort((a, b) => a.perTeam - b.perTeam)
    .map((anchor) => {
      const position = anchorPosition(anchor.perTeam, teamCount);
      const index = Math.min(sorted.length, position) - 1;
      return { ...anchor, position, score: sorted[index] };
    });
}

/**
 * The minimum anchor's score in a league of `teamCount` teams: the score at
 * position 13 × teams. Past the end of the list it takes the last score.
 */
export function minimumAnchorScore(
  scores: number[],
  teamCount: number,
): { position: number; score: number } | null {
  const sorted = [...scores].sort((a, b) => b - a);
  if (sorted.length === 0) return null;
  const position = anchorPosition(MINIMUM_ANCHOR_PER_TEAM, teamCount);
  return { position, score: sorted[Math.min(sorted.length, position) - 1] };
}

/**
 * Share of cap (percent) for a blended score. With `minimum` (V7 item 1:
 * the minimum anchor's score and his minimum as a share of the cap), a score
 * below the last anchor slides down to his minimum instead of staying flat.
 */
export function payCurvePct(
  score: number,
  placed: PlacedAnchor[],
  minimum?: { score: number; pct: number } | null,
): number {
  if (placed.length === 0) return 0;
  const first = placed[0];
  const last = placed[placed.length - 1];
  if (score >= first.score) return first.pct;
  if (score <= last.score) {
    if (!minimum || minimum.pct >= last.pct) return last.pct;
    if (score <= minimum.score) return minimum.pct;
    const span = last.score - minimum.score;
    if (span <= 0) return minimum.pct;
    const t = (score - minimum.score) / span;
    return minimum.pct + t * (last.pct - minimum.pct);
  }

  for (let i = 0; i < placed.length - 1; i += 1) {
    const hi = placed[i];
    const lo = placed[i + 1];
    if (score <= hi.score && score >= lo.score) {
      const span = hi.score - lo.score;
      if (span <= 0) return hi.pct;
      const t = (score - lo.score) / span;
      return lo.pct + t * (hi.pct - lo.pct);
    }
  }
  return last.pct;
}
