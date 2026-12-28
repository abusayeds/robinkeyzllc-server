import type { TaxPill } from '../cap/tax-history.rules';
import { seasonLabel } from '../../utils/season';

/**
 * V6 5.5 (PDF pages 26-27) — frozen first-round picks, as plain functions.
 *
 * Checked at the trade deadline (Tax Day), the same moment Repeat Taxpayer
 * status is recorded:
 * - over the second apron that day freezes the furthest-out first-round pick
 *   the team still owns. It unfreezes once the team has finished under the
 *   second apron in 3 of the 4 seasons after the freeze; finishing over it in
 *   2 of those 4 keeps it frozen for good and marks it "Move to end of round";
 * - a Repeat Taxpayer over the tax line that day also has its furthest-out
 *   first frozen. It is never moved to the end of the round and every such
 *   freeze lifts at the deadline where the team stops being a Repeat
 *   Taxpayer;
 * - a team that triggers both in one season has one pick frozen for it,
 *   counted as a second-apron freeze.
 */
export type FreezeReason = 'secondApron' | 'repeatTaxpayer';

/** The seasons a second-apron freeze is judged on after it. */
export const FREEZE_WINDOW = 4;
/** Under the second apron in this many of them unfreezes it. */
export const UNFREEZE_UNDER = 3;
/** Over the second apron in this many of them moves it to the end. */
export const MOVE_TO_END_OVER = 2;

/** Under the second apron: Under or Over Tax. */
const underSecondApron = (pill: TaxPill | null | undefined) =>
  pill === 'under' || pill === 'overTax';

/** The freeze a season's Tax Day sets, if any. */
export function freezeFor(
  pill: TaxPill | null,
  isRepeaterAfterDeadline: boolean,
): FreezeReason | null {
  if (pill === 'overSecondApron') return 'secondApron';
  if (pill === 'overTax' && isRepeaterAfterDeadline) return 'repeatTaxpayer';
  return null;
}

/**
 * Where a second-apron freeze stands, from the Tax Days recorded after it.
 * A season with nothing recorded counts for neither side.
 */
export function secondApronClock(
  frozenInSeason: number,
  pillOf: (seasonStartYear: number) => TaxPill | null,
): {
  under: number;
  over: number;
  /** Seasons of the four still to come. */
  left: number;
  unfreeze: boolean;
  moveToEnd: boolean;
} {
  let under = 0;
  let over = 0;
  let recorded = 0;
  for (let i = 1; i <= FREEZE_WINDOW; i += 1) {
    const pill = pillOf(frozenInSeason + i);
    if (pill === null) continue;
    recorded += 1;
    if (underSecondApron(pill)) under += 1;
    else over += 1;
  }
  const moveToEnd = over >= MOVE_TO_END_OVER;
  return {
    under,
    over,
    left: FREEZE_WINDOW - recorded,
    unfreeze: !moveToEnd && under >= UNFREEZE_UNDER,
    moveToEnd,
  };
}

/** The tag a frozen pick shows. */
export const FREEZE_LABEL: Record<FreezeReason, string> = {
  secondApron: 'Frozen · 2nd apron',
  repeatTaxpayer: 'Frozen · Repeat Taxpayer',
};

/**
 * What it takes to unfreeze it. V8 item 13 — word for word what the
 * commissioner's Edit pick dialog says, e.g. "Unfreezes if under the 2nd
 * apron in 3 of 2027-28 to 2030-31. So far: 0 of 0 counted."
 */
export function unfreezeText(
  reason: FreezeReason,
  frozenInSeason: number,
  pillOf: (seasonStartYear: number) => TaxPill | null,
  movedToEndOfRound: boolean,
): string {
  if (reason === 'repeatTaxpayer') {
    return 'Stays frozen until the team’s Repeat Taxpayer status resets.';
  }
  const clock = secondApronClock(frozenInSeason, pillOf);
  if (movedToEndOfRound || clock.moveToEnd) {
    return `Frozen for good: over the 2nd apron in ${Math.max(clock.over, MOVE_TO_END_OVER)} of the 4 seasons after the freeze. Move to end of round.`;
  }
  const counted = FREEZE_WINDOW - clock.left;
  return `Unfreezes if under the 2nd apron in ${UNFREEZE_UNDER} of ${seasonLabel(frozenInSeason + 1)} to ${seasonLabel(frozenInSeason + FREEZE_WINDOW)}. So far: ${clock.under} of ${counted} counted.`;
}

/**
 * The pick a new freeze lands on: the furthest-out first-round pick the team
 * still owns that is not used or frozen already.
 */
export function pickToFreeze<
  T extends {
    id: number;
    round: number;
    seasonStartYear: number;
    frozenInSeason: number | null;
    usedAt: Date | null;
  },
>(owned: T[]): T | null {
  const open = owned
    .filter(
      (pick) =>
        pick.round === 1 &&
        pick.usedAt === null &&
        pick.frozenInSeason === null,
    )
    .sort((a, b) => b.seasonStartYear - a.seasonStartYear || a.id - b.id);
  return open[0] ?? null;
}
