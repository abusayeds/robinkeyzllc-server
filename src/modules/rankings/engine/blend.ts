/**
 * V6 rankings: the season blend (PDF pages 5-6).
 *
 * A player's contract value blends his scores from his last three seasons.
 * Fewer seasons keep the preset's proportions (the PDF's two-season split);
 * one season stands alone.
 */

export type BlendPreset = 'nbaStyle' | 'balanced' | 'conservative';

export const BLEND_PRESETS: Record<
  BlendPreset,
  { label: string; three: [number, number, number]; two: [number, number] }
> = {
  nbaStyle: { label: 'NBA-style', three: [70, 20, 10], two: [78, 22] },
  balanced: { label: 'Balanced', three: [60, 25, 15], two: [70, 30] },
  conservative: {
    label: 'Conservative',
    three: [50, 30, 20],
    two: [62.5, 37.5],
  },
};

export type SeasonScore = { season: number; score: number };

/**
 * Blends up to three season scores, newest first. Seasons he does not have
 * are left out; the weights of the seasons he has follow the preset.
 * Returns null when there is nothing to blend.
 */
export function blendScores(
  seasons: SeasonScore[],
  preset: BlendPreset,
): { score: number; parts: (SeasonScore & { pct: number })[] } | null {
  const list = [...seasons]
    .filter((s) => Number.isFinite(s.score))
    .sort((a, b) => b.season - a.season)
    .slice(0, 3);
  if (list.length === 0) return null;

  const table = BLEND_PRESETS[preset] ?? BLEND_PRESETS.nbaStyle;
  const pcts =
    list.length === 3 ? table.three : list.length === 2 ? table.two : [100];

  const parts = list.map((s, index) => ({ ...s, pct: pcts[index] }));
  const score = parts.reduce((sum, p) => sum + (p.score * p.pct) / 100, 0);
  return { score, parts };
}

/**
 * Which seasons count (PDF page 6). "This season" is the live season once
 * it counts for him (Contract Rank source live), otherwise his blend starts
 * from the season before. Only seasons in the three-year window are used.
 *
 * `locked` holds his own locked scores by season: seasons where he played
 * and the score is his, not a carried one.
 */
export function blendSeasons(input: {
  currentSeason: number;
  liveCounts: boolean;
  liveScore: number | null;
  locked: SeasonScore[];
}): SeasonScore[] {
  const newest = input.liveCounts
    ? input.currentSeason
    : input.currentSeason - 1;
  const window = [newest, newest - 1, newest - 2];

  const out: SeasonScore[] = [];
  for (const season of window) {
    if (
      season === input.currentSeason &&
      input.liveCounts &&
      input.liveScore !== null
    ) {
      out.push({ season, score: input.liveScore });
      continue;
    }
    const row = input.locked.find((s) => s.season === season);
    if (row) out.push(row);
  }
  return out;
}
