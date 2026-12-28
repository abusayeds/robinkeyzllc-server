import { draftYearLabel } from './draft.rules';

/**
 * V8 item 5 — draft pick protections, swaps and better/worse of picks, as
 * pure functions: the levels a league may use, the plain-words chain a trade
 * review shows, and what a draft order decides.
 */

export type StepThen = 'convert' | 'unprotected' | 'gone';

/** "Protection changes each year": the years after the first one. */
export type ProtectionSteps = {
  steps: { year: number; topN: number }[];
  then: StepThen;
};

/** One 2nd round pick a conversion turns into. topN counts within the round. */
export type SecondRound = { year: number; pickId: number; topN: number | null };

export const asSteps = (value: unknown): ProtectionSteps | null => {
  if (!value || typeof value !== 'object') return null;
  const raw = value as { steps?: unknown; then?: unknown };
  if (!Array.isArray(raw.steps)) return null;
  return {
    steps: raw.steps
      .map((one: { year?: unknown; topN?: unknown }) => ({
        year: Number(one?.year),
        topN: Number(one?.topN),
      }))
      .filter((one) => Number.isInteger(one.year) && one.topN > 0),
    then:
      raw.then === 'unprotected' || raw.then === 'gone' ? raw.then : 'convert',
  };
};

export const asSeconds = (value: unknown): SecondRound[] => {
  if (!Array.isArray(value)) return [];
  return value
    .map((one: { year?: unknown; pickId?: unknown; topN?: unknown }) => ({
      year: Number(one?.year),
      pickId: Number(one?.pickId),
      topN:
        one?.topN === null || one?.topN === undefined ? null : Number(one.topN),
    }))
    .filter((one) => Number.isInteger(one.pickId) && one.pickId > 0);
};

// ---------------------------------------------------------------------------
// Protection levels and league size (PDF page 17)

export type LevelSettings = {
  lotteryTeams: number | null;
  blockBottomLotteryProtections: boolean;
  maxPickProtection: number | null;
};

/**
 * The league's lottery size. Null on the setting means by league size: 16
 * in a 30-team league, half the league from 8 teams, and no lottery below
 * that. 0 means the draft order is by standings with no lottery.
 */
export function lotterySize(teams: number, setting: number | null): number {
  if (setting !== null && setting !== undefined) {
    return Math.max(0, Math.min(setting, teams - 1));
  }
  if (teams >= 30) return 16;
  if (teams < 8) return 0;
  return Math.floor(teams / 2);
}

export const defaultMaxProtection = (teams: number) => Math.floor(teams / 2);

export type ProtectionLevels = {
  teams: number;
  lottery: number;
  max: number;
  /** Protections covering only the last quarter of the lottery. */
  blocked: { from: number; to: number } | null;
  /** "Top-12 to top-15 aren't listed: they're blocked in this league." */
  blockedNote: string | null;
  /** First round levels, lightest last: Lottery protected first if any. */
  levels: { topN: number; label: string }[];
  /** 2nd round: top-1 to top-(teams - 1) of the round. */
  secondRound: { topN: number; label: string }[];
};

export const coverLabel = (topN: number, lottery: number) =>
  lottery > 0 && topN === lottery
    ? 'Lottery protected'
    : `Top-${topN} protected`;

export function protectionLevels(
  teams: number,
  settings: LevelSettings,
): ProtectionLevels {
  const lottery = lotterySize(teams, settings.lotteryTeams);
  const max = Math.max(
    1,
    Math.min(
      settings.maxPickProtection ?? defaultMaxProtection(teams),
      teams - 1,
    ),
  );

  const blocked =
    settings.blockBottomLotteryProtections && lottery >= 8
      ? { from: lottery - Math.floor(lottery / 4), to: lottery - 1 }
      : null;

  const levels: { topN: number; label: string }[] = [];
  if (lottery > 0) {
    levels.push({ topN: lottery, label: 'Lottery protected' });
  }
  for (let n = Math.min(max, teams - 1); n >= 1; n -= 1) {
    if (n === lottery) continue;
    if (blocked && n >= blocked.from && n <= blocked.to) continue;
    levels.push({ topN: n, label: `Top-${n} protected` });
  }

  const secondRound: { topN: number; label: string }[] = [];
  for (let n = 1; n <= teams - 1; n += 1) {
    secondRound.push({ topN: n, label: `Top-${n} of round` });
  }

  return {
    teams,
    lottery,
    max,
    blocked,
    blockedNote: blocked
      ? `Top-${blocked.from} to top-${blocked.to} aren't listed: they're blocked in this league.`
      : null,
    levels,
    secondRound,
  };
}

export const isAllowedLevel = (levels: ProtectionLevels, topN: number) =>
  levels.levels.some((one) => one.topN === topN);

// ---------------------------------------------------------------------------
// Plain words

/** "Boston" out of "Boston Warriors": the trade review names teams by city. */
export function cityOf(name: string): string {
  const words = name.trim().split(/\s+/);
  if (words.length < 2 || /^\d+$/.test(words[words.length - 1])) return name;
  return words.slice(0, -1).join(' ');
}

const ordinal = (round: number) =>
  round === 1
    ? '1st'
    : round === 2
      ? '2nd'
      : round === 3
        ? '3rd'
        : `${round}th`;

export const shortPick = (city: string, year: number, round: number) =>
  `${city} ${draftYearLabel(year)} ${ordinal(round)}`;

const list = (items: string[]) =>
  items.length <= 1
    ? (items[0] ?? '')
    : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;

export type PickTermsView = {
  seasonStartYear: number;
  round: number;
  protectedTopN: number | null;
  protectionOutcome: string | null;
  protectionFinalYear: number | null;
  rolloverTopN?: number | null;
  convertSecondRounds?: number | null;
  conveysAfterPickId?: number | null;
  protectionSteps?: unknown;
  secondRounds?: unknown;
};

export type DescribeContext = {
  lottery: number;
  /** The team that keeps the pick if the protection holds. */
  keeperCity: string;
  /** A 2nd round pick by id: its year and whose pick it is. */
  second: (pickId: number) => { year: number; city: string } | null;
};

/** "Boston's 2029 and 2030 2nds" or "Boston's 2029 2nd (top-5 of round)". */
function secondsPhrase(seconds: SecondRound[], ctx: DescribeContext): string {
  if (seconds.length === 0) return 'a 2nd round pick';
  const rows = seconds.map((one) => {
    const pick = ctx.second(one.pickId);
    return {
      city: pick?.city ?? ctx.keeperCity,
      year: pick?.year ?? one.year,
      topN: one.topN,
    };
  });
  const sameOwner = rows.every((row) => row.city === rows[0].city);
  if (sameOwner && rows.every((row) => !row.topN)) {
    return `${rows[0].city}'s ${list(rows.map((row) => draftYearLabel(row.year)))} 2nd${rows.length > 1 ? 's' : ''}`;
  }
  return list(
    rows.map(
      (row) =>
        `${row.city}'s ${draftYearLabel(row.year)} 2nd${row.topN ? ` (top-${row.topN} of round)` : ''}`,
    ),
  );
}

/**
 * The chain in plain words, as the trade review shows it, e.g. "Top-10
 * protected in 2027, top-8 in 2028. Then converts to Boston's 2029 and 2030
 * 2nds."
 */
export function describeProtection(
  pick: PickTermsView,
  ctx: DescribeContext,
): string {
  if (pick.conveysAfterPickId) {
    return `Conveys the year after the ${draftYearLabel(pick.seasonStartYear - 1)} 1st conveys.`;
  }
  const topN = pick.protectedTopN;
  if (!topN) return 'Unprotected.';
  const cover =
    pick.round === 1
      ? coverLabel(topN, ctx.lottery)
      : `Top-${topN} of round protected`;
  const seconds = asSeconds(pick.secondRounds);

  switch (pick.protectionOutcome) {
    case 'rollover': {
      const changes =
        pick.rolloverTopN && pick.rolloverTopN !== topN
          ? `, top-${pick.rolloverTopN} after that`
          : ' with the same protection';
      return pick.protectionFinalYear
        ? `${cover}. If it doesn't convey, rolls over${changes}, then unprotected in ${draftYearLabel(pick.protectionFinalYear)}.`
        : `${cover}. If it doesn't convey, rolls over${changes}.`;
    }
    case 'changesEachYear': {
      const steps = asSteps(pick.protectionSteps);
      const years = [
        `${cover} in ${draftYearLabel(pick.seasonStartYear)}`,
        ...(steps?.steps ?? []).map(
          (one) => `top-${one.topN} in ${draftYearLabel(one.year)}`,
        ),
      ];
      const last =
        steps?.steps[steps.steps.length - 1]?.year ?? pick.seasonStartYear;
      const then =
        steps?.then === 'unprotected'
          ? `Then unprotected in ${draftYearLabel(last + 1)}.`
          : steps?.then === 'gone'
            ? `Then ${ctx.keeperCity} keeps it and nothing more is owed.`
            : `Then converts to ${secondsPhrase(seconds, ctx)}.`;
      return `${years.join(', ')}. ${then}`;
    }
    case 'convert':
      if (seconds.length === 0) {
        const count = pick.convertSecondRounds ?? 1;
        return `${cover}. If it doesn't convey, converts to ${count > 1 ? `${count} 2nd round picks` : 'a 2nd round pick'}.`;
      }
      return `${cover}. If it doesn't convey, converts to ${secondsPhrase(seconds, ctx)}.`;
    case 'end':
      return pick.round === 1
        ? `${cover}. If it doesn't convey, ${ctx.keeperCity} keeps it and nothing more is owed.`
        : `${cover}. If it doesn't convey, it's gone.`;
    default:
      return `${cover}.`;
  }
}

/**
 * The warning a trade review shows on a pick that may never convey, or null.
 * "The Boston 2027 1st may never convey: if it stays protected through 2028,
 * Denver gets two 2nd round picks instead."
 */
export function neverConveysWarning(
  pick: PickTermsView,
  names: { pick: string; receiverCity: string; keeperCity: string },
): string | null {
  if (!pick.protectedTopN) return null;
  const seconds = asSeconds(pick.secondRounds);
  const count = seconds.length || pick.convertSecondRounds || 1;
  const seconds2 =
    count === 1
      ? 'a 2nd round pick'
      : `${['', 'one', 'two', 'three', 'four'][count] ?? count} 2nd round picks`;
  if (pick.protectionOutcome === 'convert') {
    return `The ${names.pick} may never convey: if it stays protected, ${names.receiverCity} gets ${seconds2} instead.`;
  }
  if (pick.protectionOutcome === 'end') {
    return `The ${names.pick} may never convey: if it stays protected, ${names.keeperCity} keeps it and nothing more is owed.`;
  }
  if (pick.protectionOutcome === 'changesEachYear') {
    const steps = asSteps(pick.protectionSteps);
    if (!steps || steps.then === 'unprotected') return null;
    const through = draftYearLabel(
      steps.steps[steps.steps.length - 1]?.year ?? pick.seasonStartYear,
    );
    return steps.then === 'gone'
      ? `The ${names.pick} may never convey: if it stays protected through ${through}, ${names.keeperCity} keeps it and nothing more is owed.`
      : `The ${names.pick} may never convey: if it stays protected through ${through}, ${names.receiverCity} gets ${seconds2} instead.`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// What the draft order decides

export type ResolvePick = {
  id: number;
  seasonStartYear: number;
  round: number;
  originalTeamId: number;
  currentTeamId: number;
  protectedTopN: number | null;
  protectionOutcome: string | null;
  protectionFinalYear: number | null;
  rolloverTopN: number | null;
  conveysAfterPickId: number | null;
  protectionSteps: unknown;
  secondRounds: unknown;
  keptByTeamId: number | null;
  owedToTeamId: number | null;
  usedAt: Date | null;
};

/** A pick's new fields after a resolution. Only the keys set change. */
export type PickChange = { id: number } & Partial<
  Omit<ResolvePick, 'id' | 'seasonStartYear' | 'round' | 'originalTeamId'>
>;

export type ResolutionResult = {
  kind: 'protection' | 'swap' | 'choice';
  pickId?: number;
  swapId?: number;
  choiceId?: number;
  status:
    | 'conveyed'
    | 'rolledOver'
    | 'converted'
    | 'gone'
    | 'swapped'
    | 'notUsed'
    | 'decided'
    | 'unresolved';
  message: string;
  /** Where a rollover moved the obligation. */
  nextPickId?: number;
};

export type ResolveSwap = {
  id: number;
  round: number;
  givingPickId: number;
  holderPickId: number;
  protectionTopN: number | null;
};

export type ResolveChoice = {
  id: number;
  round: number;
  mode: 'better' | 'worse';
  pickIds: number[];
  fromTeamId: number;
  toTeamId: number;
};

export type ResolveSlot = {
  round: number;
  pickInRound: number;
  teamId: number;
  draftPickId: number | null;
};

/**
 * Decides every protection, swap and better/worse deal in one draft once its
 * order is set, in that order: protection already on a pick applies first.
 *
 * `slots` come in with each seat's pick and its current holder, and go out
 * with who actually picks there. `picks` must hold every pick of the league,
 * because a rollover or a conversion moves a later draft's pick.
 */
export function resolveDraft(input: {
  year: number;
  slots: ResolveSlot[];
  picks: ResolvePick[];
  swaps: ResolveSwap[];
  choices: ResolveChoice[];
  lottery: number;
  city: (teamId: number) => string;
}): {
  slots: ResolveSlot[];
  changes: PickChange[];
  results: ResolutionResult[];
  swapStatus: { id: number; status: 'swapped' | 'notUsed'; result: string }[];
  choiceStatus: { id: number; chosenPickId: number | null; result: string }[];
} {
  const { year, city } = input;
  const slots = input.slots.map((slot) => ({ ...slot }));
  const picks = new Map(input.picks.map((pick) => [pick.id, { ...pick }]));
  const changes = new Map<number, PickChange>();
  const results: ResolutionResult[] = [];

  const change = (id: number, patch: Omit<PickChange, 'id'>) => {
    const pick = picks.get(id);
    if (pick) Object.assign(pick, patch);
    changes.set(id, { ...(changes.get(id) ?? { id }), ...patch });
  };
  const slotOf = (pickId: number) =>
    slots.find((slot) => slot.draftPickId === pickId) ?? null;
  const label = (pick: ResolvePick) =>
    shortPick(city(pick.originalTeamId), pick.seasonStartYear, pick.round);
  const cover = (topN: number, round: number) =>
    round === 1
      ? coverLabel(topN, input.lottery).toLowerCase()
      : `top-${topN} of round protected`;

  /** The same draft's next pick of the same round, still held by `teamId`. */
  const nextYearPick = (pick: ResolvePick, teamId: number) =>
    [...picks.values()].find(
      (one) =>
        one.seasonStartYear === pick.seasonStartYear + 1 &&
        one.round === pick.round &&
        one.originalTeamId === pick.originalTeamId &&
        one.currentTeamId === teamId &&
        !one.usedAt,
    ) ?? null;

  // 1. Protections.
  for (const slot of slots) {
    if (!slot.draftPickId) continue;
    const pick = picks.get(slot.draftPickId);
    if (!pick || pick.seasonStartYear !== year || !pick.protectedTopN) continue;
    // A pick protected for the team that holds it owes nothing.
    const keeper = pick.keptByTeamId ?? pick.originalTeamId;
    const holder = pick.currentTeamId;
    if (holder === keeper) continue;
    // The terms as they stood, before this resolution clears them.
    const terms = { ...pick };

    const at = slot.pickInRound;
    const topN = pick.protectedTopN;
    const finalYear = pick.protectionFinalYear;
    const outcome = pick.protectionOutcome;
    const unprotectedNow =
      outcome === 'rollover' &&
      finalYear !== null &&
      pick.seasonStartYear >= finalYear;

    // Settled either way: the pick no longer carries the protection.
    const settled: Omit<PickChange, 'id'> = {
      protectedTopN: null,
      protectionOutcome: null,
      protectionFinalYear: null,
      rolloverTopN: null,
      protectionSteps: null,
      secondRounds: null,
      owedToTeamId: null,
      keptByTeamId: null,
    };

    if (at > topN || unprotectedNow) {
      change(pick.id, settled);
      results.push({
        kind: 'protection',
        pickId: pick.id,
        status: 'conveyed',
        message: unprotectedNow
          ? `${label(pick)} landed #${at}. ${draftYearLabel(pick.seasonStartYear)} was its unprotected year, so it conveyed.`
          : `${label(pick)} landed #${at} (${cover(topN, pick.round)}), so it conveyed.`,
      });
      continue;
    }

    // The protection holds: the keeper picks here.
    slot.teamId = keeper;
    change(pick.id, { ...settled, currentTeamId: keeper });
    const landed = `${draftYearLabel(pick.seasonStartYear)} pick landed #${at} (${cover(topN, pick.round)})`;

    const rollTo = (
      nextTopN: number | null,
      carry: Omit<PickChange, 'id'>,
      text: string,
    ) => {
      const next = nextYearPick(pick, keeper);
      if (!next) {
        results.push({
          kind: 'protection',
          pickId: pick.id,
          status: 'unresolved',
          message: `${landed}, so it should roll over, but ${city(keeper)} no longer holds the ${draftYearLabel(pick.seasonStartYear + 1)} pick. A commissioner has to decide.`,
        });
        return;
      }
      change(next.id, {
        currentTeamId: holder,
        owedToTeamId: nextTopN ? holder : null,
        keptByTeamId: nextTopN ? keeper : null,
        protectedTopN: nextTopN,
        ...carry,
      });
      results.push({
        kind: 'protection',
        pickId: pick.id,
        status: 'rolledOver',
        nextPickId: next.id,
        message: `${landed}, so it rolled over. ${text}`,
      });
    };

    const convert = (seconds: SecondRound[], prefix: string) => {
      const moved: string[] = [];
      for (const one of seconds) {
        const second = picks.get(one.pickId);
        if (!second || second.currentTeamId !== keeper || second.usedAt)
          continue;
        change(second.id, {
          currentTeamId: holder,
          owedToTeamId: one.topN ? holder : null,
          keptByTeamId: one.topN ? keeper : null,
          protectedTopN: one.topN,
          // A protected 2nd that doesn't convey is gone.
          protectionOutcome: one.topN ? 'end' : null,
          protectionFinalYear: null,
          rolloverTopN: null,
          protectionSteps: null,
          secondRounds: null,
        });
        moved.push(label(second));
      }
      results.push({
        kind: 'protection',
        pickId: pick.id,
        status: moved.length === seconds.length ? 'converted' : 'unresolved',
        message:
          moved.length === seconds.length
            ? `${prefix}, so it converted: ${city(holder)} gets the ${list(moved)}.`
            : `${prefix}, so it converts to 2nd round picks ${city(keeper)} no longer holds. A commissioner has to decide.`,
      });
    };

    if (outcome === 'rollover') {
      const nextYear = pick.seasonStartYear + 1;
      const last = finalYear !== null && nextYear >= finalYear;
      const nextTopN = last ? null : (terms.rolloverTopN ?? topN);
      rollTo(
        nextTopN,
        last
          ? {
              protectionOutcome: null,
              protectionFinalYear: null,
              rolloverTopN: null,
            }
          : {
              protectionOutcome: 'rollover',
              protectionFinalYear: finalYear,
              rolloverTopN: terms.rolloverTopN,
            },
        nextTopN
          ? `Now ${cover(nextTopN, pick.round)} in ${draftYearLabel(nextYear)}.`
          : `Now unprotected in ${draftYearLabel(nextYear)}.`,
      );
    } else if (outcome === 'changesEachYear') {
      const steps = asSteps(terms.protectionSteps);
      const nextYear = pick.seasonStartYear + 1;
      const step = steps?.steps.find((one) => one.year === nextYear);
      if (step) {
        rollTo(
          step.topN,
          {
            protectionOutcome: 'changesEachYear',
            protectionSteps: steps,
            secondRounds: terms.secondRounds ?? null,
          },
          `Now ${cover(step.topN, pick.round)} in ${draftYearLabel(nextYear)}.`,
        );
      } else if (steps?.then === 'unprotected') {
        rollTo(
          null,
          {
            protectionOutcome: null,
            protectionSteps: null,
            secondRounds: null,
          },
          `Now unprotected in ${draftYearLabel(nextYear)}.`,
        );
      } else if (steps?.then === 'gone') {
        results.push({
          kind: 'protection',
          pickId: pick.id,
          status: 'gone',
          message: `${landed}, so ${city(keeper)} keeps it and nothing more is owed.`,
        });
      } else {
        convert(asSeconds(terms.secondRounds), landed);
      }
    } else if (outcome === 'convert') {
      const seconds = asSeconds(terms.secondRounds);
      if (seconds.length) convert(seconds, landed);
      else
        results.push({
          kind: 'protection',
          pickId: pick.id,
          status: 'unresolved',
          message: `${landed}, so it converts to 2nd round picks the trade didn't name. A commissioner has to decide.`,
        });
    } else {
      results.push({
        kind: 'protection',
        pickId: pick.id,
        status: 'gone',
        message: `${landed}, so ${city(keeper)} keeps it and nothing more is owed.`,
      });
    }
  }

  // 2. Swaps: the holder swaps if its pick would improve.
  const swapStatus: {
    id: number;
    status: 'swapped' | 'notUsed';
    result: string;
  }[] = [];
  for (const swap of input.swaps) {
    const giving = slotOf(swap.givingPickId);
    const holding = slotOf(swap.holderPickId);
    const givingPick = picks.get(swap.givingPickId);
    const holderPick = picks.get(swap.holderPickId);
    if (!giving || !holding || !givingPick || !holderPick) {
      const result = 'One of the two picks is not in this draft order.';
      swapStatus.push({ id: swap.id, status: 'notUsed', result });
      results.push({
        kind: 'swap',
        swapId: swap.id,
        status: 'notUsed',
        message: result,
      });
      continue;
    }
    const giver = city(givingPick.originalTeamId);
    const taker = city(holderPick.originalTeamId);
    const protectedNow =
      swap.protectionTopN !== null && giving.pickInRound <= swap.protectionTopN;
    if (giving.pickInRound < holding.pickInRound && !protectedNow) {
      const a = giving.teamId;
      const b = holding.teamId;
      giving.teamId = b;
      holding.teamId = a;
      change(givingPick.id, { currentTeamId: b });
      change(holderPick.id, { currentTeamId: a });
      const result = `${giver}'s pick landed #${giving.pickInRound}, ${taker}'s #${holding.pickInRound}. ${taker} now picks #${giving.pickInRound}, ${giver} picks #${holding.pickInRound}.`;
      swapStatus.push({ id: swap.id, status: 'swapped', result });
      results.push({
        kind: 'swap',
        swapId: swap.id,
        status: 'swapped',
        message: result,
      });
    } else {
      const result = protectedNow
        ? `${giver}'s pick landed #${giving.pickInRound} (protected), so there was no swap.`
        : `${giver}'s pick landed #${giving.pickInRound}, ${taker}'s #${holding.pickInRound}: ${taker}'s pick was already better.`;
      swapStatus.push({ id: swap.id, status: 'notUsed', result });
      results.push({
        kind: 'swap',
        swapId: swap.id,
        status: 'notUsed',
        message: result,
      });
    }
  }

  // 3. Better or worse of: only the picks the sender still has.
  const choiceStatus: {
    id: number;
    chosenPickId: number | null;
    result: string;
  }[] = [];
  for (const choice of input.choices) {
    const rows = choice.pickIds
      .map((id) => ({ pick: picks.get(id), slot: slotOf(id) }))
      .filter(
        (row): row is { pick: ResolvePick; slot: ResolveSlot } =>
          !!row.pick && !!row.slot,
      );
    const held = rows.filter((row) => row.slot.teamId === choice.fromTeamId);
    const sender = city(choice.fromTeamId);
    const receiver = city(choice.toTeamId);
    const where = rows
      .map(
        (row) =>
          `${city(row.pick.originalTeamId)}'s pick landed #${row.slot.pickInRound}`,
      )
      .join(', ');
    if (held.length === 0) {
      const result = `${where}. ${sender} no longer had any of them, so nothing changed hands.`;
      choiceStatus.push({ id: choice.id, chosenPickId: null, result });
      results.push({
        kind: 'choice',
        choiceId: choice.id,
        status: 'decided',
        message: result,
      });
      continue;
    }
    const sorted = [...held].sort(
      (a, b) => a.slot.pickInRound - b.slot.pickInRound,
    );
    const chosen =
      choice.mode === 'better' ? sorted[0] : sorted[sorted.length - 1];
    chosen.slot.teamId = choice.toTeamId;
    change(chosen.pick.id, { currentTeamId: choice.toTeamId });
    const kept = sorted
      .filter((row) => row !== chosen)
      .map((row) => `#${row.slot.pickInRound}`);
    const result = `${where}. ${receiver} gets #${chosen.slot.pickInRound}${kept.length ? `, ${sender} keeps ${list(kept)}` : ''}.`;
    choiceStatus.push({ id: choice.id, chosenPickId: chosen.pick.id, result });
    results.push({
      kind: 'choice',
      choiceId: choice.id,
      status: 'decided',
      message: result,
    });
  }

  return {
    slots,
    changes: [...changes.values()],
    results,
    swapStatus,
    choiceStatus,
  };
}
