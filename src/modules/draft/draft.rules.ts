import { DraftFormat, PickProtectionOutcome } from '@prisma/client';
import { stepienBlocks, stepienYears } from './stepien.rules';

/**
 * Article 12 of the AVORA CBA, as pure functions.
 *
 * Nothing here touches the database. Every rule that decides whether a pick
 * can move, or where a pick sits in an order, is worked out from values the
 * caller has already read, so each rule can be read on its own.
 */

/**
 * The draft year, written the way the rest of the app writes it.
 *
 * A pick belongs to one draft, which is held in one calendar year, so the span
 * form "2026-2027" read as though a pick could land in either. Every other
 * screen — the dashboard's draft assets, the draft room, the pick pages —
 * already shows the single year.
 */
export const draftYearLabel = (seasonStartYear: number) => `${seasonStartYear}`;

export const roundLabel = (round: number) =>
  round === 1 ? '1st Round' : round === 2 ? '2nd Round' : `Round ${round}`;

/**
 * How a pick is named wherever it appears — the trade builder, the asset
 * picker, a trade's detail, the transaction log and League News. One format,
 * so the same pick is not "2027 1st" on one page and "2027 1st Round Pick"
 * on the next.
 */
export const pickLabel = (seasonStartYear: number, round: number) =>
  `${draftYearLabel(seasonStartYear)} ${roundLabel(round)} Pick`;

/**
 * Rules 12.5-12.7 in one sentence, for wherever a protected pick is shown.
 *
 * Top-14 is written as "Lottery protected" because that is what every owner
 * calls it, and the two mean the same thing: the pick conveys only if it falls
 * outside the lottery.
 */
export function protectionLabel(
  topN: number | null,
  outcome: PickProtectionOutcome | null,
  finalYear: number | null,
  extra: {
    rolloverTopN?: number | null;
    convertSecondRounds?: number | null;
    /** V6 6.2 — the draft of the protected pick a conditional pick waits on. */
    conveysAfterYear?: number | null;
  } = {},
): string {
  if (extra.conveysAfterYear) {
    return `Conveys the year after the ${draftYearLabel(extra.conveysAfterYear)} 1st conveys`;
  }
  if (!topN) return 'Unprotected';

  const coverOf = (n: number) =>
    n === 14 ? 'Lottery protected' : `Top-${n} protected`;
  const cover = coverOf(topN);

  // V6 6.1 — the NBA fallbacks: roll over (same or a different protection),
  // convert to one or more second-round picks, or be extinguished.
  switch (outcome) {
    case 'rollover': {
      const next =
        extra.rolloverTopN && extra.rolloverTopN !== topN
          ? ` ${coverOf(extra.rolloverTopN).toLowerCase()}`
          : '';
      return finalYear
        ? `${cover}, rolls over${next} to the next draft, unprotected in ${draftYearLabel(finalYear)}`
        : `${cover}, rolls over${next}`;
    }
    case 'convert': {
      const count = extra.convertSecondRounds ?? 1;
      return count > 1
        ? `${cover}, converts to ${count} second-round picks`
        : `${cover}, converts to a second-round pick`;
    }
    case 'end':
      return `${cover}, extinguished if it doesn't convey`;
    default:
      return cover;
  }
}

/**
 * Rule 12.1 — the drafts a pick may be traded in.
 *
 * The current league year's own draft counts as one of them: it has not
 * happened yet, and a pick in it is as tradeable as any other. So a window of
 * 7 is 7 drafts in all, this year plus the six after it, and not 8.
 */
export function draftWindowYears(
  currentSeasonStartYear: number,
  windowDrafts: number,
): number[] {
  const years: number[] = [];
  for (let i = 0; i < windowDrafts; i += 1) {
    years.push(currentSeasonStartYear + i);
  }
  return years;
}

export type PickShape = {
  id: number;
  seasonStartYear: number;
  round: number;
  originalTeamId: number;
  currentTeamId: number;
  protectedTopN: number | null;
  protectionOutcome: string | null;
  protectionFinalYear: number | null;
  frozenInSeason: number | null;
  usedAt: Date | null;
  /** V6 6.2 — set on a conditional pick. */
  conveysAfterPickId?: number | null;
  /** V8 item 5 — the team that keeps it if the protection holds. */
  keptByTeamId?: number | null;
};

export type UntradeableReason =
  | 'used'
  | 'leagueDisabled'
  | 'frozen'
  | 'outsideWindow'
  | 'backToBack'
  | 'owedUnderProtection'
  | 'inBetterOrWorse';

export const UNTRADEABLE_MESSAGE: Record<UntradeableReason, string> = {
  used: 'This pick has already been used in a draft.',
  leagueDisabled: 'Draft pick trading is turned off for this league.',
  frozen: 'Frozen (2nd apron or Repeat Taxpayer). It cannot be traded at all.',
  outsideWindow: "Outside the league's pick trading window.",
  backToBack:
    "Stepien rule: on its own, trading this would leave the team without a first-round pick in two drafts in a row. Include another team's first in one of those drafts, or make it a conditional pick if it follows a protected first the team owes.",
  owedUnderProtection:
    'Still owed to another team under a protection, rollover or conversion.',
  inBetterOrWorse:
    'In a better or worse of picks deal still waiting on its draft order.',
};

/**
 * Rule 12.11 — the reason a pick cannot be traded, or null when it can.
 *
 * `leaguePicks` must hold every pick of the league, because the back-to-back
 * rule is a question about the original team's other drafts, not about this
 * pick alone.
 */
export function untradeableReason(
  pick: PickShape,
  leaguePicks: PickShape[],
  options: {
    currentSeasonStartYear: number;
    windowDrafts: number;
    allowDraftPickTrading: boolean;
    /** V8 item 5 — picks in a pending better/worse deal. */
    lockedPickIds?: number[];
  },
): UntradeableReason | null {
  if (pick.usedAt) return 'used';
  if (!options.allowDraftPickTrading) return 'leagueDisabled';

  // Rule 12.3 — a frozen pick cannot be traded, with or without protections.
  if (pick.frozenInSeason !== null) return 'frozen';

  // The window counts this draft as one of its own, so the last tradeable
  // year is one short of the plain sum.
  const lastTradeableYear =
    options.currentSeasonStartYear + options.windowDrafts - 1;
  if (
    pick.seasonStartYear < options.currentSeasonStartYear ||
    pick.seasonStartYear > lastTradeableYear
  ) {
    return 'outsideWindow';
  }

  // Rule 12.11 — a pick that may still be owed to someone else is not the
  // current owner's to trade on.
  if (
    pick.protectedTopN !== null &&
    pick.currentTeamId === (pick.keptByTeamId ?? pick.originalTeamId)
  ) {
    return 'owedUnderProtection';
  }

  if (options.lockedPickIds?.includes(pick.id)) return 'inBetterOrWorse';

  // V6 6.2 — the Stepien rule, for this pick alone: would trading it leave
  // the team holding it without a first in two future drafts in a row? The
  // trade screen runs the full check on the whole trade, where another
  // team's first in the same deal can make it legal.
  if (pick.round === 1) {
    const shape = (one: PickShape) => ({
      ...one,
      conveysAfterPickId: one.conveysAfterPickId ?? null,
    });
    const before = leaguePicks.map(shape);
    const after = before.map((one) =>
      one.id === pick.id ? { ...one, currentTeamId: -1 } : one,
    );
    const years = stepienYears(
      before,
      options.currentSeasonStartYear,
      options.windowDrafts,
    );
    if (stepienBlocks(before, after, [pick.currentTeamId], years).length) {
      return 'backToBack';
    }
  }

  return null;
}

/**
 * Rule 12.4 — the picks the commissioner has to place by hand when entering a
 * draft order. The engine cannot decide these: Rule 8.13 moves a frozen pick
 * to the end of the first round, and a protection is only resolved once the
 * order is final (Rule 12.8).
 */
export type OrderFlag = {
  pickId: number;
  seasonStartYear: number;
  round: number;
  kind: 'frozenToEndOfRound' | 'protected';
  message: string;
};

export function orderFlags(
  picks: (PickShape & { movedToEndOfRound: boolean })[],
  seasonStartYear: number,
): OrderFlag[] {
  const flags: OrderFlag[] = [];

  for (const pick of picks) {
    if (pick.seasonStartYear !== seasonStartYear || pick.usedAt) continue;

    // V6 5.5 — only a pick Avora marked "Move to end of round" (over the
    // second apron in 2 of the 4 seasons after its freeze) goes last; any
    // other frozen pick keeps its place in the order.
    if (
      pick.frozenInSeason !== null &&
      pick.round === 1 &&
      pick.movedToEndOfRound
    ) {
      flags.push({
        pickId: pick.id,
        seasonStartYear: pick.seasonStartYear,
        round: pick.round,
        kind: 'frozenToEndOfRound',
        message:
          'Move to end of round: this frozen pick is the last pick of the first round, whatever the record.',
      });
    }

    if (pick.protectedTopN !== null) {
      flags.push({
        pickId: pick.id,
        seasonStartYear: pick.seasonStartYear,
        round: pick.round,
        kind: 'protected',
        message: `Top ${pick.protectedTopN} protected: where it lands decides who keeps it.`,
      });
    }
  }

  return flags;
}

/**
 * Rule 12.8 — once the order is final, a protected pick either changes hands
 * or does not, and the trade says what happens next.
 */
export type ProtectionResolution = {
  pickId: number;
  landedAt: number;
  changesHands: boolean;
  outcome: 'delivered' | 'rollover' | 'convert' | 'end' | 'unresolved';
  message: string;
};

export function resolveProtection(
  pick: PickShape,
  landedAt: number,
): ProtectionResolution {
  if (pick.protectedTopN === null) {
    return {
      pickId: pick.id,
      landedAt,
      changesHands: true,
      outcome: 'delivered',
      message: 'Unprotected: the pick changes hands.',
    };
  }

  // Rule 12.5 — it changes hands only if it falls outside the top N.
  if (landedAt > pick.protectedTopN) {
    return {
      pickId: pick.id,
      landedAt,
      changesHands: true,
      outcome: 'delivered',
      message: `Landed at ${landedAt}, outside the top ${pick.protectedTopN}: the pick changes hands.`,
    };
  }

  // Rule 12.7 — in the final year it changes hands unprotected, unless the
  // trade said the obligation ends or converts.
  if (
    pick.protectionFinalYear !== null &&
    pick.seasonStartYear >= pick.protectionFinalYear &&
    pick.protectionOutcome === 'rollover'
  ) {
    return {
      pickId: pick.id,
      landedAt,
      changesHands: true,
      outcome: 'delivered',
      message: `Final rollover year: the pick changes hands even though it landed at ${landedAt}.`,
    };
  }

  const base = `Landed at ${landedAt}, inside the top ${pick.protectedTopN}: the original team keeps it.`;

  switch (pick.protectionOutcome) {
    case 'rollover':
      return {
        pickId: pick.id,
        landedAt,
        changesHands: false,
        outcome: 'rollover',
        message: `${base} The obligation rolls over to the next draft.`,
      };
    case 'convert':
      return {
        pickId: pick.id,
        landedAt,
        changesHands: false,
        outcome: 'convert',
        message: `${base} The obligation converts to the pick named in the trade.`,
      };
    case 'end':
      return {
        pickId: pick.id,
        landedAt,
        changesHands: false,
        outcome: 'end',
        message: `${base} The obligation ends.`,
      };
    default:
      return {
        pickId: pick.id,
        landedAt,
        changesHands: false,
        outcome: 'unresolved',
        message: `${base} The trade did not say what happens next, so a commissioner has to decide.`,
      };
  }
}

/**
 * The running order of a draft.
 *
 * Snake turns the order around from `reversalRound` on, which is why the round
 * is compared against it rather than simply tested for being even: a league
 * may start the reversal at round 3 and run the first two straight.
 */
export function buildDraftOrder(
  teamIds: number[],
  options: {
    rounds: number;
    format: DraftFormat;
    reversalRound: number;
    /**
     * Rule 8.13 — seats whose first-round pick has been placed at the end of
     * that round. Only the first round moves: the penalty is on one pick, not
     * on the team's whole draft.
     */
    movedToEndOfFirstRound?: number[];
  },
): { round: number; pickInRound: number; overall: number; teamId: number }[] {
  const slots: {
    round: number;
    pickInRound: number;
    overall: number;
    teamId: number;
  }[] = [];

  const moved = new Set(options.movedToEndOfFirstRound ?? []);
  const firstRound =
    moved.size === 0
      ? teamIds
      : [
          ...teamIds.filter((id) => !moved.has(id)),
          ...teamIds.filter((id) => moved.has(id)),
        ];

  let overall = 1;
  for (let round = 1; round <= options.rounds; round += 1) {
    const reversed =
      options.format === DraftFormat.snake &&
      round >= options.reversalRound &&
      (round - options.reversalRound) % 2 === 0;

    const base = round === 1 ? firstRound : teamIds;
    const order = reversed ? [...base].reverse() : base;

    order.forEach((teamId, index) => {
      slots.push({ round, pickInRound: index + 1, overall, teamId });
      overall += 1;
    });
  }

  return slots;
}
