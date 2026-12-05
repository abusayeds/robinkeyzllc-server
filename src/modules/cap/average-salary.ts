/**
 * V5 — the Average Player Salary formula, as pure functions.
 *
 *   Average   = Total League Salaries ÷ (Number of Teams × 13.2)
 *   Estimated = last season's Average × 104.5%
 *
 * Nothing here touches the database, so the client's own worked examples can
 * be checked against it directly (see average-salary.spec.ts).
 */

/**
 * The NBA's standard number of roster spots per team for this calculation.
 * Always teams × 13.2 — never the actual player count, so minimum deals and
 * $0 two-way players do not drag the average down.
 */
export const ROSTER_SPOTS_PER_TEAM = 13.2;

/** The growth built in for the new season: 104.5%. */
export const SEASON_GROWTH = 1.045;

/**
 * A startup league's first season is measured on the NBA's starting
 * salaries, and those are spread across the NBA's own thirty teams.
 */
export const NBA_TEAM_COUNT = 30;

/** Rounded to the nearest $1,000, as the NBA does. */
export const toNearestThousand = (value: number) =>
  Math.round(value / 1000) * 1000;

export type AverageSalaryFigures = {
  /** Total ÷ (teams × 13.2), to the nearest $1,000. */
  average: number;
  /** What the rules use during the season, to the nearest $1,000. */
  estimatedAverage: number;
};

/**
 * Works out both figures from one season's total.
 *
 * `grow` is false for a league's first season: an import's salaries (or the
 * NBA's starting salaries) already are this season's, so nothing is added.
 *
 * The estimate is grown from the *unrounded* average, which is how the
 * client's 20-team example reaches $13,458,000 rather than $13,459,000.
 */
export function averageSalaryFrom(
  totalSalaries: number,
  teamCount: number,
  grow: boolean,
): AverageSalaryFigures {
  if (teamCount <= 0 || totalSalaries <= 0) {
    return { average: 0, estimatedAverage: 0 };
  }

  const raw = totalSalaries / (teamCount * ROSTER_SPOTS_PER_TEAM);

  return {
    average: toNearestThousand(raw),
    estimatedAverage: toNearestThousand(grow ? raw * SEASON_GROWTH : raw),
  };
}

/**
 * A league year nobody has locked yet, grown forward from the last one that
 * was — 104.5% a season, the same growth a rollover applies.
 */
export function projectEstimatedAverage(
  lockedEstimate: number,
  seasonsAhead: number,
) {
  if (seasonsAhead <= 0) return lockedEstimate;
  return toNearestThousand(lockedEstimate * SEASON_GROWTH ** seasonsAhead);
}
