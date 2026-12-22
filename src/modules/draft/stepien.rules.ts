/**
 * V6 6.2 — the Stepien rule, as pure functions.
 *
 * A team can never be left without a first-round pick in two consecutive
 * future drafts. The trade screen checks every team in a trade against its
 * picks as they would be after the trade. Nothing here touches the database.
 */

export type StepienPick = {
  id: number;
  seasonStartYear: number;
  round: number;
  originalTeamId: number;
  currentTeamId: number;
  protectedTopN: number | null;
  protectionOutcome: string | null;
  protectionFinalYear: number | null;
  conveysAfterPickId: number | null;
  usedAt: Date | null;
};

/**
 * Future drafts: every draft the league allows trading that hasn't been held
 * yet, up to the last tradeable year. A draft counts as held once any of its
 * picks has been used.
 */
export function stepienYears(
  picks: StepienPick[],
  currentSeasonStartYear: number,
  windowDrafts: number,
): number[] {
  const held = new Set(
    picks.filter((pick) => pick.usedAt).map((pick) => pick.seasonStartYear),
  );
  const years: number[] = [];
  for (let i = 0; i < windowDrafts; i += 1) {
    const year = currentSeasonStartYear + i;
    if (!held.has(year)) years.push(year);
  }
  return years;
}

/**
 * The drafts in `years` where the team is not certain to own a first.
 *
 * Having a first: its own unprotected pick, or another team's first that
 * conveys to it unconditionally. A protected own pick it owes counts as no
 * first, and so does every draft that pick could roll into. A conditional own
 * pick ("conveys the year after [pick] conveys") is left out of the check.
 */
export function firstlessYears(
  picks: StepienPick[],
  teamId: number,
  years: number[],
): Set<number> {
  const firsts = picks.filter((pick) => pick.round === 1 && !pick.usedAt);

  // Every draft a protected own pick it owes could roll into.
  const rolloverYears = new Set<number>();
  for (const pick of firsts) {
    if (
      pick.originalTeamId !== teamId ||
      pick.protectedTopN === null ||
      pick.protectionOutcome !== 'rollover' ||
      pick.protectionFinalYear === null
    ) {
      continue;
    }
    for (
      let year = pick.seasonStartYear + 1;
      year <= pick.protectionFinalYear;
      year += 1
    ) {
      rolloverYears.add(year);
    }
  }

  const lacking = new Set<number>();
  for (const year of years) {
    const inYear = firsts.filter((pick) => pick.seasonStartYear === year);

    // Its own first, traded as a conditional pick, is not counted against it.
    const conditionalOwn = inYear.some(
      (pick) =>
        pick.originalTeamId === teamId &&
        pick.currentTeamId !== teamId &&
        pick.conveysAfterPickId !== null,
    );
    if (conditionalOwn) continue;

    const has = inYear.some((pick) => {
      if (pick.currentTeamId !== teamId) return false;
      if (pick.originalTeamId === teamId) {
        return (
          pick.protectedTopN === null &&
          pick.conveysAfterPickId === null &&
          !rolloverYears.has(year)
        );
      }
      return pick.protectedTopN === null && pick.conveysAfterPickId === null;
    });
    if (!has) lacking.add(year);
  }

  return lacking;
}

/**
 * Two consecutive future drafts both lacking a first. The draft after the
 * last tradeable year can't be traded, so the team has its own first there:
 * the last year never pairs with the one after it.
 */
export function stepienGaps(
  picks: StepienPick[],
  teamId: number,
  years: number[],
): [number, number][] {
  const lacking = firstlessYears(picks, teamId, years);
  const gaps: [number, number][] = [];
  for (const year of years) {
    if (
      lacking.has(year) &&
      lacking.has(year + 1) &&
      years.includes(year + 1)
    ) {
      gaps.push([year, year + 1]);
    }
  }
  return gaps;
}

export type StepienBlock = {
  teamId: number;
  years: [number, number];
  /** Every pair of drafts this one first leaves empty, the first included. */
  gaps: [number, number][];
  /** The first this team trades away in those drafts, when there is one. */
  pickYear: number | null;
  /** A protected own first it owes the year before, so a conditional fits. */
  conditionalFits: boolean;
};

/**
 * The check: after the trade, no two consecutive future drafts can both lack
 * a first for any team. A gap that was already there before the trade (an
 * imported pick ownership) is not blocked after the fact; only gaps the trade
 * opens are.
 */
export function stepienBlocks(
  before: StepienPick[],
  after: StepienPick[],
  teamIds: number[],
  years: number[],
): StepienBlock[] {
  const blocks: StepienBlock[] = [];

  for (const teamId of teamIds) {
    const had = new Set(
      stepienGaps(before, teamId, years).map((gap) => gap.join('-')),
    );
    for (const gap of stepienGaps(after, teamId, years)) {
      if (had.has(gap.join('-'))) continue;

      // The first in those drafts this team gives up in the trade, latest
      // first, to name in the message.
      const sent = after
        .filter((pick) => {
          const was = before.find((one) => one.id === pick.id);
          return (
            pick.round === 1 &&
            gap.includes(pick.seasonStartYear) &&
            was !== undefined &&
            was.currentTeamId === teamId &&
            (pick.currentTeamId !== teamId ||
              pick.protectedTopN !== was.protectedTopN)
          );
        })
        .sort((a, b) => b.seasonStartYear - a.seasonStartYear)[0];

      const pickYear = sent?.seasonStartYear ?? null;
      const conditionalFits =
        pickYear !== null &&
        after.some(
          (pick) =>
            pick.round === 1 &&
            pick.originalTeamId === teamId &&
            pick.seasonStartYear === pickYear - 1 &&
            pick.protectedTopN !== null &&
            !pick.usedAt,
        );

      // One message per first: a pick that empties two pairs names both.
      const same = blocks.find(
        (one) =>
          one.teamId === teamId &&
          one.pickYear !== null &&
          one.pickYear === pickYear,
      );
      if (same) {
        same.gaps.push(gap);
        continue;
      }
      blocks.push({
        teamId,
        years: gap,
        gaps: [gap],
        pickYear,
        conditionalFits,
      });
    }
  }

  return blocks;
}

/** The blocking message, naming the team and the drafts, with the fixes. */
export function stepienMessage(block: StepienBlock, teamName: string): string {
  const drafts = block.gaps
    .map(([first, second]) => `${first} or ${second}`)
    .join(', or in ');
  const head =
    block.pickYear !== null
      ? `${teamName} can't trade its ${block.pickYear} first: it would have no first-round pick in ${drafts} (Stepien rule).`
      : `${teamName} would have no first-round pick in ${drafts} (Stepien rule).`;
  const fixes = block.conditionalFits
    ? `Make it a conditional pick ("Conveys the year after the ${block.pickYear! - 1} 1st conveys"), or include another team's first in one of those drafts.`
    : `Include another team's first in one of those drafts.`;
  return `${head} ${fixes}`;
}

/**
 * A conditional pick fits only the first right after a protected own first
 * the team owes: it conveys the year after that pick conveys. Returns the
 * protected pick it waits on, or null.
 */
export function conditionalBase(
  pick: Pick<StepienPick, 'seasonStartYear' | 'round' | 'originalTeamId'>,
  picks: StepienPick[],
): StepienPick | null {
  if (pick.round !== 1) return null;
  return (
    picks.find(
      (one) =>
        one.round === 1 &&
        one.originalTeamId === pick.originalTeamId &&
        one.seasonStartYear === pick.seasonStartYear - 1 &&
        one.protectedTopN !== null &&
        !one.usedAt,
    ) ?? null
  );
}
