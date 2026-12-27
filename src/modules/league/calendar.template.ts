import { CalendarKey, CalendarPhase } from '@prisma/client';

// A league's starting calendar. Dates are stored as month and day with the
// year worked out from the season, because the same template is reused every
// season. yearOffset 0 is the season's first year, 1 is the next one, so a
// season written "2026-27" runs from April 2026 to April 2027.
type TCalendarTemplateEntry = {
  // V6 — set on the dates the contract rules read; see CalendarKey.
  key?: CalendarKey;
  title: string;
  phase: CalendarPhase;
  description: string;
  month: number;
  day: number;
  yearOffset: 0 | 1;
  endMonth?: number;
  endDay?: number;
  isApproximate?: boolean;
  displayLabel?: string;
};

export const DEFAULT_CALENDAR_TEMPLATE: TCalendarTemplateEntry[] = [
  {
    key: CalendarKey.leagueYearStart,
    title: 'Start of New League Year',
    phase: CalendarPhase.leagueYear,
    description: 'Beginning of the new league year.',
    month: 4,
    day: 19,
    yearOffset: 0,
  },
  {
    // V8 item 3: the rollover runs on this date.
    key: CalendarKey.contractRollover,
    title: 'Contract Years Roll Over',
    phase: CalendarPhase.leagueYear,
    description: 'All active contracts advance to their next contract year.',
    month: 4,
    day: 19,
    yearOffset: 0,
  },
  {
    key: CalendarKey.ownFreeAgentNegotiations,
    title: 'Negotiations With Own Free Agents Begin',
    phase: CalendarPhase.freeAgency,
    description:
      'Teams may begin negotiating with their own upcoming free agents.',
    month: 4,
    day: 26,
    yearOffset: 0,
  },
  {
    key: CalendarKey.teamOptionDeadline,
    title: 'Player & Team Option Deadline',
    phase: CalendarPhase.contracts,
    description:
      'Deadline for players and teams to exercise or decline options.',
    month: 5,
    day: 10,
    yearOffset: 0,
  },
  {
    title: 'NBA Draft',
    phase: CalendarPhase.nba,
    description: 'The real-world NBA Draft.',
    month: 6,
    day: 25,
    yearOffset: 0,
    isApproximate: true,
    displayLabel: 'Late June',
  },
  {
    key: CalendarKey.draftDay,
    title: 'Fantasy Rookie Draft Begins',
    phase: CalendarPhase.draft,
    description: "The league's fantasy rookie draft begins.",
    month: 7,
    day: 5,
    yearOffset: 0,
  },
  {
    title: 'Rookie Contract Signing Period Begins',
    phase: CalendarPhase.draft,
    description: 'Teams may begin signing drafted rookies to their contracts.',
    month: 7,
    day: 12,
    yearOffset: 0,
  },
  {
    key: CalendarKey.qualifyingOfferDeadline,
    title: 'Qualifying Offer Deadline',
    phase: CalendarPhase.contracts,
    description:
      'Deadline to submit qualifying offers to eligible restricted free agents.',
    month: 7,
    day: 16,
    yearOffset: 0,
  },
  {
    key: CalendarKey.freeAgencyStart,
    title: 'Fantasy Free Agency Begins',
    phase: CalendarPhase.freeAgency,
    description: 'Teams may officially sign free agents.',
    month: 7,
    day: 19,
    yearOffset: 0,
  },
  {
    // Dynamic FA: unsigned qualifying-offer players sign their QO today.
    key: CalendarKey.complianceDeadline,
    title: 'Final Roster / Cap Compliance Deadline',
    phase: CalendarPhase.roster,
    description:
      'All teams must be in full roster and salary cap compliance. Restricted free agents still unsigned sign their qualifying offer automatically.',
    month: 10,
    day: 6,
    yearOffset: 0,
  },
  {
    key: CalendarKey.veteranExtensionDeadline,
    title: 'Veteran Contract Extension Deadline',
    phase: CalendarPhase.contracts,
    description:
      'Veteran extensions follow the NBA timing rule: a player with 2+ years left can extend only in the offseason, through today; a player in his final contract year can extend any time until the new league year.',
    month: 10,
    day: 19,
    yearOffset: 0,
  },
  {
    key: CalendarKey.rookieExtensionDeadline,
    title: 'Rookie Scale Extension Deadline',
    phase: CalendarPhase.contracts,
    description: 'Last day to sign eligible rookie scale extensions.',
    month: 10,
    day: 19,
    yearOffset: 0,
  },
  {
    key: CalendarKey.regularSeasonStart,
    title: 'Start of Regular Season',
    phase: CalendarPhase.season,
    description: 'Beginning of the regular season.',
    month: 10,
    day: 20,
    yearOffset: 0,
  },
  {
    key: CalendarKey.newSigningTradeDate,
    title: 'Trade Eligibility Date',
    phase: CalendarPhase.trades,
    description: 'Most offseason contracts become eligible for trade.',
    month: 12,
    day: 15,
    yearOffset: 0,
  },
  {
    // V6 5.1 (page 12): the first day a team can sign a 10-day contract.
    key: CalendarKey.tenDayContractsOpen,
    title: '10-Day Contracts Open',
    phase: CalendarPhase.contracts,
    description:
      'Teams can sign free agents to 10-day contracts from today, until 10 days before free agency closes.',
    month: 1,
    day: 5,
    yearOffset: 1,
  },
  {
    title: 'Contract Guarantee Deadline',
    phase: CalendarPhase.contracts,
    description:
      'Deadline to decide which contracts will be guaranteed for the following season.',
    month: 1,
    day: 10,
    yearOffset: 1,
  },
  {
    key: CalendarKey.tradeDeadline,
    title: 'Fantasy Trade Deadline',
    phase: CalendarPhase.trades,
    description: 'Last day to complete trades for the season.',
    month: 2,
    day: 28,
    yearOffset: 1,
  },
  {
    key: CalendarKey.playoffsStart,
    title: 'Fantasy Playoffs Begin',
    phase: CalendarPhase.playoffs,
    description:
      "The league's fantasy playoffs begin. Free agency closes (unless the commissioner closes it at the trade deadline).",
    month: 3,
    day: 15,
    yearOffset: 1,
  },
  {
    key: CalendarKey.finalsEnd,
    title: 'End of Fantasy Playoffs / Season',
    phase: CalendarPhase.playoffs,
    description: 'Final day of the fantasy playoffs and season.',
    month: 4,
    day: 4,
    yearOffset: 1,
  },
  {
    title: 'Postseason / League Freeze',
    phase: CalendarPhase.offseason,
    description: 'League activity is frozen between seasons.',
    month: 4,
    day: 5,
    yearOffset: 1,
    endMonth: 4,
    endDay: 18,
  },
  // V6 — dates the contract action menu needs that the calendar did not have.
  // The client wrote them against the NBA's calendar (June 29, July 13...);
  // this league's offseason runs on its own dates, so the ones tied to the
  // qualifying offer deadline and free agency sit relative to those here.
  {
    key: CalendarKey.freeAgencyMoratorium,
    title: 'Moratorium Opens',
    // Not the freeAgency phase: free agency reads that phase as open.
    phase: CalendarPhase.offseason,
    description:
      '72 hours before free agency opens (the commissioner can set 48). Every team can send offers and players counter, but no deal can be agreed. Market temperature is applied to asks.',
    month: 7,
    day: 16,
    yearOffset: 0,
    endMonth: 7,
    endDay: 18,
  },
  {
    key: CalendarKey.rookieOptionDeadline,
    title: 'Rookie Scale Team Option Deadline',
    phase: CalendarPhase.contracts,
    description:
      'Last day to exercise or decline 3rd and 4th year rookie scale team options. An option left undecided is declined.',
    month: 10,
    day: 31,
    yearOffset: 0,
  },
  {
    key: CalendarKey.dpeApplicationDeadline,
    title: 'Disabled Player Exception Application Deadline',
    phase: CalendarPhase.contracts,
    description: 'Last day a team may apply for a Disabled Player Exception.',
    month: 1,
    day: 15,
    yearOffset: 1,
  },
  {
    key: CalendarKey.dpeUseDeadline,
    title: 'Disabled Player Exception Use Deadline',
    phase: CalendarPhase.contracts,
    description: 'Last day an approved Disabled Player Exception may be used.',
    month: 3,
    day: 10,
    yearOffset: 1,
  },
  {
    key: CalendarKey.regularSeasonEnd,
    title: 'End of Regular Season',
    phase: CalendarPhase.season,
    description:
      'Last day of the regular season. Two-way contracts can be converted until this day.',
    month: 3,
    day: 14,
    yearOffset: 1,
  },
];

/** The template entry behind each rule date, for backfilling a season. */
export const RULE_DATE_TEMPLATES = DEFAULT_CALENDAR_TEMPLATE.filter(
  (entry): entry is TCalendarTemplateEntry & { key: CalendarKey } =>
    !!entry.key,
);

// "2026-27" -> 2026. Anything unexpected falls back to the current year so a
// league is never left without a calendar.
export const seasonStartYear = (season: string) => {
  const year = Number(season.slice(0, 4));
  return Number.isInteger(year) && year > 1900
    ? year
    : new Date().getFullYear();
};

// "2026-27" -> "2027-28"
export const nextSeason = (season: string) => {
  const start = seasonStartYear(season) + 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
};

// Dates are built in UTC so a deadline does not shift by a day depending on
// where the server runs.
const utcDate = (year: number, month: number, day: number) =>
  new Date(Date.UTC(year, month - 1, day));

export const buildDefaultCalendar = (season: string) => {
  const startYear = seasonStartYear(season);

  return DEFAULT_CALENDAR_TEMPLATE.map((entry) => {
    const year = startYear + entry.yearOffset;

    return {
      season,
      key: entry.key ?? null,
      title: entry.title,
      phase: entry.phase,
      description: entry.description,
      startDate: utcDate(year, entry.month, entry.day),
      endDate:
        entry.endMonth && entry.endDay
          ? utcDate(year, entry.endMonth, entry.endDay)
          : null,
      isApproximate: entry.isApproximate ?? false,
      displayLabel: entry.displayLabel ? `${entry.displayLabel} ${year}` : null,
      isDefault: true,
    };
  });
};
