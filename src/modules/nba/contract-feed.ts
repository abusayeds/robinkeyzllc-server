import {
  ContractOptionType,
  ContractType,
  GuaranteeType,
} from '@prisma/client';

/**
 * V8 item 9: turning balldontlie's contract feed into the global contract
 * database (`PlayerContractReference`).
 *
 * The feed gives two things per player: a cap hit for each season (from
 * /v1/contracts/teams) and the deal itself (from the aggregates), whose
 * options and guarantees are only written out as notes such as
 * "2029-30: Player Option (deadline 6/29/29)". This file reads those notes.
 * Pure, so it can be tested without the API.
 */

export type FeedAggregate = {
  start_year: number;
  end_year: number;
  contract_type: string | null;
  contract_status: string | null;
  contract_notes: string[] | null;
};

export type FeedSeasonRow = {
  seasonStartYear: number;
  salary: number;
  optionType: ContractOptionType | null;
  guaranteeType: GuaranteeType;
  guaranteedAmount: number | null;
  endSeasonStartYear: number | null;
  contractType: ContractType;
};

/** The feed's contract type, in this app's terms. */
export function feedContractType(raw: string | null | undefined): ContractType {
  const text = (raw ?? '').trim().toLowerCase();
  if (text.startsWith('two-way')) return ContractType.twoWay;
  if (text === 'rookie' || text.includes('rookie scale')) {
    return ContractType.rookieScale;
  }
  if (text.includes('10-day') || text.includes('ten-day')) {
    return ContractType.tenDay;
  }
  if (text.includes('designated veteran')) return ContractType.supermax;
  if (text.includes('minimum')) return ContractType.veteranMinimum;
  if (text.startsWith('exhibit')) return ContractType.nonGuaranteed;
  return ContractType.standard;
}

/** "6/29/29" or "1/10/2027" as a UTC date; null when it is not one. */
function noteDate(raw: string): Date | null {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(raw.trim());
  if (!m) return null;
  const year = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
  return new Date(Date.UTC(year, Number(m[1]) - 1, Number(m[2])));
}

/** Roughly when a season tips off, for "fully guaranteed Opening Night". */
const openingNight = (seasonStartYear: number) =>
  new Date(Date.UTC(seasonStartYear, 9, 21));

type SeasonTerms = {
  optionType: ContractOptionType | null;
  guaranteeType: GuaranteeType;
  guaranteedAmount: number | null;
};

/**
 * What one season's note says. An option already exercised is no longer an
 * option, and a guarantee whose "fully guaranteed" date has passed is full.
 */
export function readSeasonNote(
  text: string,
  seasonStartYear: number,
  today: Date,
): SeasonTerms {
  const lower = text.toLowerCase();

  let optionType: ContractOptionType | null = null;
  if (!/exercised|declined/.test(lower)) {
    if (lower.includes('player option')) optionType = ContractOptionType.player;
    else if (/(club|team) option/.test(lower)) {
      optionType = ContractOptionType.team;
    } else if (lower.includes('early termination')) {
      optionType = ContractOptionType.earlyTermination;
    }
  }

  // "fully guaranteed 1/10/27" or "fully guaranteed Opening Night".
  const fully = /fully guaranteed\s+([^,(;]+)/i.exec(text);
  let fullyBy: Date | null = null;
  if (fully) {
    const when = fully[1].trim();
    fullyBy = /opening night/i.test(when)
      ? openingNight(seasonStartYear)
      : noteDate(when);
  }
  if (fullyBy && fullyBy.getTime() <= today.getTime()) {
    return {
      optionType,
      guaranteeType: GuaranteeType.full,
      guaranteedAmount: null,
    };
  }

  const amount = /\$([\d,]+)\s+guaranteed/i.exec(text);
  if (amount) {
    return {
      optionType,
      guaranteeType: GuaranteeType.partial,
      guaranteedAmount: Number(amount[1].replace(/,/g, '')),
    };
  }
  if (lower.includes('non-guaranteed')) {
    return {
      optionType,
      guaranteeType: GuaranteeType.none,
      guaranteedAmount: null,
    };
  }
  return {
    optionType,
    guaranteeType: GuaranteeType.full,
    guaranteedAmount: null,
  };
}

/**
 * One player's rows, from this season on. `salaries` is his cap hit per
 * season; `aggregates` are his deals, of which the live ones (current, or an
 * extension still to start) give the type, the end and the notes.
 */
export function feedSeasons(
  salaries: Map<number, number>,
  aggregates: FeedAggregate[],
  fromSeason: number,
  today: Date,
): FeedSeasonRow[] {
  const live = aggregates.filter(
    (a) =>
      a.contract_status?.toLowerCase() !== 'expired' &&
      a.end_year >= fromSeason,
  );
  const current =
    live.find((a) => a.start_year <= fromSeason && a.end_year >= fromSeason) ??
    live.sort((a, b) => a.start_year - b.start_year)[0] ??
    null;
  const endSeasonStartYear = live.length
    ? Math.max(...live.map((a) => a.end_year))
    : null;

  const notes = new Map<number, string>();
  for (const aggregate of live) {
    for (const note of aggregate.contract_notes ?? []) {
      const m = /^(\d{4})-\d{2}:\s*(.*)$/.exec(note.trim());
      if (m) notes.set(Number(m[1]), m[2]);
    }
  }

  const contractType = feedContractType(current?.contract_type);
  // A two-way deal carries no salary in the feed; any other zero is a gap.
  const zeroOk = contractType === ContractType.twoWay;

  return [...salaries.entries()]
    .filter(
      ([season, salary]) =>
        season >= fromSeason &&
        (salary > 0 || zeroOk) &&
        (endSeasonStartYear === null || season <= endSeasonStartYear),
    )
    .sort(([a], [b]) => a - b)
    .map(([season, salary]) => {
      const note = notes.get(season);
      const terms = note
        ? readSeasonNote(note, season, today)
        : {
            optionType: null,
            guaranteeType: GuaranteeType.full,
            guaranteedAmount: null,
          };
      return {
        seasonStartYear: season,
        salary,
        ...terms,
        endSeasonStartYear,
        contractType,
      };
    });
}
