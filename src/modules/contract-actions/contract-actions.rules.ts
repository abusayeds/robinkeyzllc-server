import { CalendarKey } from '@prisma/client';
import {
  dayAfter,
  deadlineEnd,
  onOrAfter,
  onOrBefore,
  shortDate,
  type RuleDates,
} from '../league/rule-dates';
import type { ActionState } from '../dpe/dpe.rules';
import { etMidnight } from '../dynamic-fa/dfa-context.service';

/**
 * V7 item 13: an option deadline runs to the end of its day, league time
 * (Eastern), not to midnight UTC.
 */
export const optionDeadlineEnd = (deadline: Date) =>
  etMidnight(dayAfter(deadline));

/**
 * V6 Part 3 — the Contracts page action menu, as plain functions.
 *
 * Each function answers one action for one player: shown, greyed out with the
 * reason a hover gives, or hidden. Hidden means the action does not apply to
 * him right now; greyed out means it would, but a deadline has passed or a
 * requirement is not met (3.13). Every date comes from the league calendar.
 */

export type ActionKey =
  | 'waive'
  | 'endTenDay'
  | 'trade'
  | 'tradeBlock'
  | 'extension'
  | 'teamOption'
  | 'qualifyingOffer'
  | 'convert'
  | 'dpe'
  | 'renounce'
  | 'resign'
  | 'offerSheet'
  | 'signDraftPick';

/** The order the client's table lists them in (PDF page 7). */
export const ACTION_ORDER: ActionKey[] = [
  'waive',
  'endTenDay',
  'trade',
  'tradeBlock',
  'extension',
  'teamOption',
  'qualifyingOffer',
  'convert',
  'dpe',
  'renounce',
  'resign',
  'offerSheet',
  'signDraftPick',
];

export type MenuAction = {
  key: ActionKey;
  label: string;
  state: 'shown' | 'disabled';
  reason?: string;
  /** What the action's screen needs: amounts, seasons, ids. */
  detail?: Record<string, unknown>;
};

/** Calendar dates for any league year, by the year it starts in. */
export type DatesFor = (startYear: number) => RuleDates;

const date = (d: Date) => shortDate(d);
const dateY = (d: Date) => shortDate(d, true);
const at = (dates: RuleDates, key: CalendarKey) => dates[key].start;

export type ContractView = {
  id: number;
  contractType: string;
  source: string;
  signedSeasonStartYear: number | null;
  startSeasonStartYear: number;
  endSeasonStartYear: number;
  createdAt: Date;
  rfaOnExpiry: boolean;
  qualifyingOfferStatus: 'extended' | 'withdrawn' | 'accepted' | null;
  qualifyingOfferAmount: number | null;
  draftRound: number | null;
  draftPick: number | null;
  /** V6 5.1: when a 10-day contract ends. */
  endsAt?: Date | null;
  years: {
    seasonStartYear: number;
    salary: number;
    optionType: string | null;
    optionDecision: 'exercised' | 'declined' | null;
  }[];
};

export type PlayerView = {
  leaguePlayerId: number;
  name: string;
  status: 'rostered' | 'rightsHeld' | 'freeAgent' | 'waived';
  slotType: 'standard' | 'twoWay' | 'injuredReserve';
  yearsOfService: number;
  /** The contract covering this season, or for a free agent his last one. */
  contract: ContractView | null;
  /** A second active contract: an extension already signed on top. */
  hasExtension: boolean;
  /** This team carries a cap hold for him this league year. */
  hasCapHold: boolean;
  /** Already listed on the league's trade block. */
  onTradeBlock: boolean;
  /** Drafted by this team and not signed yet. */
  draftSlot: { round: number; pick: number; seasonStartYear: number } | null;
  /** An offer sheet he signed with another team, waiting on this one. */
  offerSheet: {
    offerId: number;
    matchDeadline: Date;
    hardCapProblem: string | null;
  } | null;
  /** He has signed an offer sheet with another team (ends Withdraw QO). */
  signedOfferSheet: boolean;
};

export type TeamView = {
  standardCount: number;
  maxRoster: number;
  twoWayCount: number;
  maxTwoWay: number;
};

const shown = (
  key: ActionKey,
  label: string,
  detail?: Record<string, unknown>,
): MenuAction => ({ key, label, state: 'shown', detail });

const disabled = (
  key: ActionKey,
  label: string,
  reason: string,
  detail?: Record<string, unknown>,
): MenuAction => ({ key, label, state: 'disabled', reason, detail });

const isTwoWay = (p: PlayerView) =>
  p.slotType === 'twoWay' || p.contract?.contractType === 'twoWay';

const underContract = (p: PlayerView) =>
  p.status === 'rostered' && p.contract !== null;

/** A first-round rookie-scale deal; an imported one carries no round. */
export const isFirstRoundRookie = (c: ContractView | null) =>
  !!c && c.contractType === 'rookieScale' && c.draftRound !== 2;

// ---------------------------------------------------------------- 3.2 Waive
export function waiveAction(p: PlayerView): MenuAction | null {
  // Any player under a standard or two-way contract, any time in the league
  // year. A free agent who is only a cap hold has nothing to waive.
  if (!underContract(p)) return null;
  return shown('waive', 'Waive');
}

// ------------------------------------------------- V6 5.1 End 10-day contract
/**
 * A 10-day contract ends on its own; the team can end it early to open the
 * roster spot. It takes Waive's place, and nothing else applies to it.
 */
export const isTenDay = (p: PlayerView) =>
  underContract(p) && p.contract?.contractType === 'tenDay';

export function endTenDayAction(p: PlayerView): MenuAction | null {
  if (!isTenDay(p)) return null;
  return shown('endTenDay', 'End 10-Day Contract', {
    contractId: p.contract!.id,
    endsAt: p.contract!.endsAt ?? null,
  });
}

// ---------------------------------------------------------------- 3.3 Trade
/**
 * Closed from the trade deadline until the day after the Finals, and during
 * the free agency moratorium. A new signing waits until Dec 15 or three months
 * after he signed, whichever is later.
 */
export function tradeAction(
  p: PlayerView,
  year: number,
  dates: DatesFor,
  now: Date,
): MenuAction | null {
  if (!underContract(p)) return null;
  const d = dates(year);

  const deadline = at(d, CalendarKey.tradeDeadline);
  const finals = at(d, CalendarKey.finalsEnd);
  // V8 item 1: a deadline with a time keeps trades open until that time ET.
  if (
    !onOrBefore(d[CalendarKey.tradeDeadline], now) &&
    now < deadlineEnd(d[CalendarKey.finalsEnd])
  ) {
    return disabled(
      'trade',
      'Trade',
      `Trading is closed from the trade deadline (${date(deadline)}) until the day after the Finals (${date(dayAfter(finals))}).`,
    );
  }

  // Dynamic FA (spec §13): trades are allowed through the draft, the
  // moratorium and free agency, so teams can clear space by trade.

  const c = p.contract!;
  const signedThisYear =
    c.signedSeasonStartYear === year &&
    (c.source === 'signing' || c.source === 'import');
  if (signedThisYear) {
    const dec15 = at(d, CalendarKey.newSigningTradeDate);
    // An import says only "signed this season", not the day.
    let from = dec15;
    if (c.source === 'signing') {
      const threeMonths = new Date(c.createdAt);
      threeMonths.setUTCMonth(threeMonths.getUTCMonth() + 3);
      if (threeMonths > from) from = threeMonths;
    }
    if (now < from) {
      return disabled(
        'trade',
        'Trade',
        `Newly signed: tradeable from ${dateY(from)}.`,
        { tradeableFrom: from },
      );
    }
  }

  return shown('trade', 'Trade');
}

// ---------------------------------------------------- Add to Trade Block
/**
 * V6 (client notes page 40) — back in the menu. Any player under contract
 * can be listed; one already listed says so instead.
 */
export function tradeBlockAction(p: PlayerView): MenuAction | null {
  if (!underContract(p)) return null;
  if (p.onTradeBlock) {
    return disabled(
      'tradeBlock',
      'Add to Trade Block',
      'Already on the trade block.',
    );
  }
  return shown('tradeBlock', 'Add to Trade Block');
}

// ------------------------------------------------------ 3.4 Offer Extension
/**
 * Rookie scale: in the league year of his contract's final season, until the
 * day before the regular season. Veteran: once his contract was signed at
 * least two seasons ago (three for a five-year deal) — all league year in its
 * final season, otherwise until the day before the regular season.
 */
export function extensionAction(
  p: PlayerView,
  year: number,
  dates: DatesFor,
  now: Date,
): MenuAction | null {
  if (!underContract(p) || isTwoWay(p) || p.hasExtension) return null;
  const c = p.contract!;
  const d = dates(year);
  const finalSeason = c.endSeasonStartYear === year;

  if (isFirstRoundRookie(c)) {
    if (!finalSeason) return null;
    if (!onOrAfter(at(d, CalendarKey.leagueYearStart), now)) return null;
    const deadline = at(d, CalendarKey.rookieExtensionDeadline);
    if (onOrBefore(deadline, now)) {
      return shown('extension', 'Offer Extension', {
        kind: 'rookieScale',
        deadline,
      });
    }
    return disabled(
      'extension',
      'Offer Extension',
      `Rookie extension deadline passed on ${dateY(deadline)}. He is not eligible again before free agency.`,
    );
  }

  const signed = c.signedSeasonStartYear ?? c.startSeasonStartYear;
  const length = c.endSeasonStartYear - c.startSeasonStartYear + 1;
  const eligibleFrom = signed + (length >= 5 ? 3 : 2);
  if (year < eligibleFrom) return null;

  if (finalSeason) {
    return shown('extension', 'Offer Extension', { kind: 'veteran' });
  }

  const deadline = at(d, CalendarKey.veteranExtensionDeadline);
  if (onOrBefore(deadline, now)) {
    return shown('extension', 'Offer Extension', { kind: 'veteran', deadline });
  }
  const next = at(dates(year + 1), CalendarKey.leagueYearStart);
  return disabled(
    'extension',
    'Offer Extension',
    `Extension deadline passed on ${dateY(deadline)}. Eligible again from ${dateY(next)}.`,
    { nextEligible: next },
  );
}

// ----------------------------------------------- 3.5 Exercise / Decline Option
export type OptionWindow = {
  seasonStartYear: number;
  salary: number;
  rookie: boolean;
  opens: Date;
  deadline: Date;
};

/**
 * The window for a team option on season `optionYear`.
 *
 * V8 item 3: options are decided after the rollover, so they're for the new
 * current season. The option on `optionYear` is decided in that league year:
 * from its Contract Years Roll Over until its Player & Team Option Deadline
 * (rookie-scale 3rd and 4th year options: its Rookie Scale Team Option
 * Deadline). Until then the cap sheet shows the option as pending.
 */
export function optionWindow(
  c: ContractView,
  optionYear: number,
  dates: DatesFor,
): OptionWindow | null {
  const year = c.years.find((y) => y.seasonStartYear === optionYear);
  if (!year || year.optionType !== 'team' || year.optionDecision) return null;
  const within = dates(optionYear);
  const rookie = isFirstRoundRookie(c);
  return rookie
    ? {
        seasonStartYear: optionYear,
        salary: year.salary,
        rookie,
        opens: at(within, CalendarKey.contractRollover),
        deadline: at(within, CalendarKey.rookieOptionDeadline),
      }
    : {
        seasonStartYear: optionYear,
        salary: year.salary,
        rookie,
        opens: at(within, CalendarKey.contractRollover),
        deadline: at(within, CalendarKey.teamOptionDeadline),
      };
}

/** The undecided team options on a contract, earliest first. */
export function openOptions(c: ContractView, dates: DatesFor) {
  return c.years
    .filter((y) => y.optionType === 'team' && !y.optionDecision)
    .map((y) => optionWindow(c, y.seasonStartYear, dates))
    .filter((w): w is OptionWindow => !!w)
    .sort((a, b) => a.seasonStartYear - b.seasonStartYear);
}

export function teamOptionAction(
  p: PlayerView,
  dates: DatesFor,
  now: Date,
): MenuAction | null {
  if (!underContract(p)) return null;
  const window = openOptions(p.contract!, dates)[0];
  if (!window) return null; // hidden once exercised or declined
  if (!onOrAfter(window.opens, now)) return null;
  const detail = {
    seasonStartYear: window.seasonStartYear,
    salary: window.salary,
    rookie: window.rookie,
    deadline: window.deadline,
  };
  if (now < optionDeadlineEnd(window.deadline)) {
    return shown('teamOption', 'Exercise / Decline Team Option', detail);
  }
  return disabled(
    'teamOption',
    'Exercise / Decline Team Option',
    `Option deadline passed on ${dateY(window.deadline)}. An option left undecided is declined.`,
    detail,
  );
}

// --------------------------------------- 3.6 Extend / Withdraw Qualifying Offer
/** A first-round rookie contract, or 3 or fewer years of service. */
export const willBeRestricted = (p: PlayerView) =>
  isFirstRoundRookie(p.contract) || p.yearsOfService <= 3;

export const qoExtended = (c: ContractView | null) =>
  !!c &&
  (c.qualifyingOfferStatus === 'extended' ||
    (c.qualifyingOfferStatus === null && c.rfaOnExpiry));

export function qualifyingOfferAction(
  p: PlayerView,
  year: number,
  dates: DatesFor,
  now: Date,
  amount: number | null,
): MenuAction | null {
  const c = p.contract;
  if (!c || isTwoWay(p)) return null;

  // His final season now, or a free agent whose rights this team holds
  // after the contract just ended.
  const expiring =
    (p.status === 'rostered' && c.endSeasonStartYear === year) ||
    (p.status === 'rightsHeld' && c.endSeasonStartYear === year - 1);
  if (!expiring) return null;

  const end = c.endSeasonStartYear;
  const opens = dayAfter(at(dates(end), CalendarKey.finalsEnd));
  const extendBy = at(dates(end + 1), CalendarKey.qualifyingOfferDeadline);

  // Dynamic FA (spec §9): issuing a qualifying offer is final. Once out it
  // stands as his team's one-year offer and can't be withdrawn.
  if (qoExtended(c)) return null;

  if (!willBeRestricted(p)) return null;
  if (c.qualifyingOfferStatus === 'withdrawn') return null;
  if (!onOrAfter(opens, now)) return null;
  const detail = { mode: 'extend', amount, deadline: extendBy };
  if (onOrBefore(extendBy, now)) {
    return shown('qualifyingOffer', 'Extend Qualifying Offer', detail);
  }
  return disabled(
    'qualifyingOffer',
    'Extend Qualifying Offer',
    `Qualifying offer deadline passed on ${dateY(extendBy)}. He is an unrestricted free agent.`,
    detail,
  );
}

// --------------------------------------------- 3.7 Convert to Standard Contract
export function convertAction(
  p: PlayerView,
  team: TeamView,
  year: number,
  dates: DatesFor,
  now: Date,
): MenuAction | null {
  if (p.status !== 'rostered' || !isTwoWay(p)) return null;
  if (!onOrBefore(at(dates(year), CalendarKey.regularSeasonEnd), now))
    return null;
  if (team.standardCount >= team.maxRoster) {
    return disabled(
      'convert',
      'Convert to Standard Contract',
      `No open standard roster spot (${team.standardCount} of ${team.maxRoster}).`,
    );
  }
  return shown('convert', 'Convert to Standard Contract');
}

// --------------------------------------------------------- 3.8 DPE (dpe.rules)
export function dpeAction(state: ActionState | undefined): MenuAction | null {
  if (!state || state.state === 'hidden') return null;
  const label = 'Apply for Disabled Player Exception';
  return state.state === 'disabled'
    ? disabled('dpe', label, state.reason)
    : shown('dpe', label);
}

// ------------------------------------------- 3.9 Renounce, 3.10 Re-sign
const ownFreeAgent = (p: PlayerView) =>
  p.status === 'rightsHeld' && p.hasCapHold;

export function renounceAction(
  p: PlayerView,
  year: number,
  dates: DatesFor,
  now: Date,
  holdAmount: number | null,
): MenuAction | null {
  if (!ownFreeAgent(p)) return null;
  if (!onOrAfter(at(dates(year), CalendarKey.leagueYearStart), now))
    return null;
  // A restricted free agent's qualifying offer has to go first.
  if (qoExtended(p.contract) && !p.draftSlot) return null;
  return shown('renounce', 'Renounce Rights', {
    holdAmount,
    draftPick: !!p.draftSlot,
  });
}

export function resignAction(
  p: PlayerView,
  year: number,
  dates: DatesFor,
  now: Date,
): MenuAction | null {
  if (!ownFreeAgent(p) || p.draftSlot) return null;
  // While another team's offer sheet waits on a match, matching it is the
  // only way to keep him (3.11).
  if (p.offerSheet) return null;
  const opens = at(dates(year), CalendarKey.ownFreeAgentNegotiations);
  if (!onOrAfter(opens, now)) return null;
  return shown('resign', 'Re-sign');
}

// ------------------------------------------------ 3.11 Match / Decline Offer Sheet
export function offerSheetAction(p: PlayerView, now: Date): MenuAction | null {
  const sheet = p.offerSheet;
  if (!sheet || sheet.matchDeadline <= now) return null;
  const hours = Math.max(
    0,
    Math.ceil((sheet.matchDeadline.getTime() - now.getTime()) / 3_600_000),
  );
  return {
    key: 'offerSheet',
    label: 'Match / Decline Offer Sheet',
    state: 'shown',
    reason: `${hours} hour${hours === 1 ? '' : 's'} left to match`,
    detail: {
      offerId: sheet.offerId,
      matchDeadline: sheet.matchDeadline,
      hardCapProblem: sheet.hardCapProblem,
    },
  };
}

// ------------------------------------------------------- 3.12 Sign Draft Pick
export function signDraftPickAction(
  p: PlayerView,
  team: TeamView,
  dates: DatesFor,
  now: Date,
): MenuAction | null {
  const slot = p.draftSlot;
  if (!slot || p.status !== 'rightsHeld') return null;
  const draftDay = at(dates(slot.seasonStartYear), CalendarKey.draftDay);
  if (now < dayAfter(draftDay)) return null;
  const detail = { round: slot.round, pick: slot.pick };
  const standardFull = team.standardCount >= team.maxRoster;
  // A second-rounder may also sign a two-way deal (Rule 11.10).
  const twoWayOpen = slot.round === 2 && team.twoWayCount < team.maxTwoWay;
  if (standardFull && !twoWayOpen) {
    return disabled(
      'signDraftPick',
      'Sign Draft Pick',
      `No open roster spot (${team.standardCount} of ${team.maxRoster}).`,
      detail,
    );
  }
  return shown('signDraftPick', 'Sign Draft Pick', detail);
}

/** Every action for one player, in the client's order, hidden ones left out. */
export function menuFor(
  p: PlayerView,
  team: TeamView,
  year: number,
  dates: DatesFor,
  now: Date,
  extra: {
    dpe?: ActionState;
    qoAmount: number | null;
    holdAmount: number | null;
  },
): MenuAction[] {
  if (isTenDay(p)) return [endTenDayAction(p)!];
  const all: (MenuAction | null)[] = [
    waiveAction(p),
    tradeAction(p, year, dates, now),
    tradeBlockAction(p),
    extensionAction(p, year, dates, now),
    teamOptionAction(p, dates, now),
    qualifyingOfferAction(p, year, dates, now, extra.qoAmount),
    convertAction(p, team, year, dates, now),
    dpeAction(extra.dpe),
    renounceAction(p, year, dates, now, extra.holdAmount),
    resignAction(p, year, dates, now),
    offerSheetAction(p, now),
    signDraftPickAction(p, team, dates, now),
  ];
  return all.filter((a): a is MenuAction => a !== null);
}
