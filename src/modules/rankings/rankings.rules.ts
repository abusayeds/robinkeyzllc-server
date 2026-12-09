import { RankingType } from '@prisma/client';
import { headerKey, parseCsv } from '../../utils/csv';
import { parseSeasonLabel, seasonLabel } from '../../utils/season';

// Dynamic Free Agency, Part 0 — the player rankings import, as pure functions.
//
// The file (client answer 2, 8 Dec 2026): Player Name, Rank, Season
// ("2026-27") and Type ("Final" or "Current"). One file holds one season and
// one type.

export type RankingFileRow = {
  /** The header is line 1, so the first row of data is line 2. */
  lineNumber: number;
  player: string;
  rawRank: string;
  rank: number | null;
  issue: string | null;
};

export type RankingFile = {
  rows: RankingFileRow[];
  seasonStartYear: number | null;
  type: RankingType | null;
  /** Problems with the file as a whole. Any one of them stops the import. */
  fileIssues: string[];
  ignoredColumns: string[];
};

const PLAYER_HEADERS = ['player_name', 'player', 'name'];
const RANK_HEADERS = ['rank', 'ranking', 'rk'];
const SEASON_HEADERS = ['season', 'season_year'];
const TYPE_HEADERS = ['type', 'ranking_type'];

export const RANKING_TEMPLATE_HEADER = 'Player Name,Rank,Season,Type';

export function parseRankingType(raw: string): RankingType | null {
  const value = raw.trim().toLowerCase();
  if (value === 'final') return RankingType.final;
  if (value === 'current') return RankingType.current;
  return null;
}

/** A rank is a whole number from 1. "12.0" from a spreadsheet is fine. */
export function parseRank(raw: string): number | null {
  const cleaned = raw.trim();
  if (!/^\d+(\.0+)?$/.test(cleaned)) return null;
  const value = Number(cleaned);
  return Number.isSafeInteger(value) && value >= 1 ? value : null;
}

export function readRankingFile(text: string): RankingFile {
  const table = parseCsv(text);
  const fileIssues: string[] = [];
  if (table.length === 0) {
    return {
      rows: [],
      seasonStartYear: null,
      type: null,
      fileIssues: ['The file is empty.'],
      ignoredColumns: [],
    };
  }

  const headers = table[0].map(headerKey);
  const find = (names: string[]) => headers.findIndex((h) => names.includes(h));
  const playerCol = find(PLAYER_HEADERS);
  const rankCol = find(RANK_HEADERS);
  const seasonCol = find(SEASON_HEADERS);
  const typeCol = find(TYPE_HEADERS);

  const missing: string[] = [];
  if (playerCol < 0) missing.push('Player Name');
  if (rankCol < 0) missing.push('Rank');
  if (seasonCol < 0) missing.push('Season');
  if (typeCol < 0) missing.push('Type');
  if (missing.length > 0) {
    fileIssues.push(
      `Missing column${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}. The header must be: ${RANKING_TEMPLATE_HEADER}.`,
    );
  }

  const known = new Set([playerCol, rankCol, seasonCol, typeCol]);
  const ignoredColumns = table[0].filter((_, index) => !known.has(index));

  if (fileIssues.length > 0) {
    return {
      rows: [],
      seasonStartYear: null,
      type: null,
      fileIssues,
      ignoredColumns,
    };
  }

  const seasons = new Set<string>();
  const types = new Set<string>();
  const rows: RankingFileRow[] = [];

  table.slice(1).forEach((cells, index) => {
    const cell = (col: number) => (cells[col] ?? '').trim();
    const player = cell(playerCol).replace(/\s+/g, ' ');
    const rawRank = cell(rankCol);
    const rank = parseRank(rawRank);
    if (cell(seasonCol)) seasons.add(cell(seasonCol));
    if (cell(typeCol)) types.add(cell(typeCol).toLowerCase());

    let issue: string | null = null;
    if (!player) issue = 'Player Name is empty.';
    else if (!rawRank) issue = 'Rank is empty.';
    else if (rank === null)
      issue = `Rank "${rawRank}" is not a whole number from 1.`;

    rows.push({ lineNumber: index + 2, player, rawRank, rank, issue });
  });

  if (rows.length === 0)
    fileIssues.push('The file has a header but no players.');

  // One file is one list. A file mixing seasons or types is two lists pasted
  // together, and importing it as one would rank players against each other
  // who were never ranked together.
  let seasonStartYear: number | null = null;
  if (seasons.size === 0) {
    fileIssues.push('The Season column is empty. Write the season as 2026-27.');
  } else if (seasons.size > 1) {
    fileIssues.push(
      `The file mixes seasons (${[...seasons].join(', ')}). Upload one season per file.`,
    );
  } else {
    const [raw] = [...seasons];
    seasonStartYear = parseSeasonLabel(raw);
    if (seasonStartYear === null) {
      fileIssues.push(`Season "${raw}" is not readable. Write it as 2026-27.`);
    }
  }

  let type: RankingType | null = null;
  if (types.size === 0) {
    fileIssues.push('The Type column is empty. Write Final or Current.');
  } else if (types.size > 1) {
    fileIssues.push(
      'The file mixes Final and Current rows. Upload one type per file.',
    );
  } else {
    const [raw] = [...types];
    type = parseRankingType(raw);
    if (type === null) {
      fileIssues.push(`Type "${raw}" must be Final or Current.`);
    }
  }

  return { rows, seasonStartYear, type, fileIssues, ignoredColumns };
}

// ---------------------------------------------------------------------------
// Preview
// ---------------------------------------------------------------------------

/** How the matcher placed a name, as the preview needs it. */
export type RowMatch = {
  status: 'matched' | 'needsReview' | 'notFound';
  playerId: number | null;
};

/**
 * The Super Admin's answer for one flagged row: the player meant, or null to
 * leave the row out (that player then counts as unranked).
 */
export type RowPick = { lineNumber: number; playerId: number | null };

export type PreviewStatus =
  | 'ok'
  | 'picked'
  | 'skipped'
  | 'invalid'
  | 'notFound'
  | 'needsReview'
  | 'duplicatePlayer';

/** Statuses that must be resolved (picked or skipped) before confirming. */
export const BLOCKING: ReadonlySet<PreviewStatus> = new Set([
  'invalid',
  'notFound',
  'needsReview',
  'duplicatePlayer',
]);

export type PreviewRow = {
  lineNumber: number;
  player: string;
  rank: number | null;
  rawRank: string;
  status: PreviewStatus;
  playerId: number | null;
  message: string | null;
  /** True when another row in the file has the same rank. A warning only. */
  duplicateRank: boolean;
};

/**
 * Applies the matcher's results and the Super Admin's picks to every row.
 *
 * A pick always wins over the matcher, so a wrong automatic match can be
 * corrected as well as a missing one filled in. Two rows landing on the same
 * player are both flagged rather than one silently replacing the other.
 */
export function buildPreview(
  rows: RankingFileRow[],
  matches: RowMatch[],
  picks: RowPick[],
): PreviewRow[] {
  const pickByLine = new Map(picks.map((p) => [p.lineNumber, p.playerId]));

  const placed: PreviewRow[] = rows.map((row, index) => {
    const base = {
      lineNumber: row.lineNumber,
      player: row.player,
      rank: row.rank,
      rawRank: row.rawRank,
      duplicateRank: false,
    };

    if (pickByLine.has(row.lineNumber)) {
      const playerId = pickByLine.get(row.lineNumber) ?? null;
      if (playerId === null) {
        return {
          ...base,
          status: 'skipped',
          playerId: null,
          message: 'Left out: counts as unranked.',
        };
      }
      if (row.issue) {
        // A pick cannot repair an unreadable rank.
        return { ...base, status: 'invalid', playerId, message: row.issue };
      }
      return { ...base, status: 'picked', playerId, message: null };
    }

    if (row.issue) {
      return { ...base, status: 'invalid', playerId: null, message: row.issue };
    }

    const match = matches[index];
    if (match.status === 'notFound' || match.playerId === null) {
      return match.status === 'needsReview'
        ? {
            ...base,
            status: 'needsReview',
            playerId: null,
            message: `More than one player could be "${row.player}". Pick the right one.`,
          }
        : {
            ...base,
            status: 'notFound',
            playerId: null,
            message: `No player matches "${row.player}". Pick the right one, or leave him out.`,
          };
    }
    return { ...base, status: 'ok', playerId: match.playerId, message: null };
  });

  // The same player twice: both rows are flagged, since either could be the
  // wrong one.
  const linesByPlayer = new Map<number, number>();
  for (const row of placed) {
    if (
      row.playerId === null ||
      (row.status !== 'ok' && row.status !== 'picked')
    )
      continue;
    linesByPlayer.set(row.playerId, (linesByPlayer.get(row.playerId) ?? 0) + 1);
  }
  for (const row of placed) {
    if (
      row.playerId !== null &&
      (row.status === 'ok' || row.status === 'picked') &&
      (linesByPlayer.get(row.playerId) ?? 0) > 1
    ) {
      row.status = 'duplicatePlayer';
      row.message =
        'This player is in the file more than once. Leave out the wrong row, or pick another player for it.';
    }
  }

  const countByRank = new Map<number, number>();
  for (const row of placed) {
    if (row.rank === null || row.status === 'skipped') continue;
    countByRank.set(row.rank, (countByRank.get(row.rank) ?? 0) + 1);
  }
  for (const row of placed) {
    if (
      row.rank !== null &&
      row.status !== 'skipped' &&
      (countByRank.get(row.rank) ?? 0) > 1
    ) {
      row.duplicateRank = true;
    }
  }

  return placed;
}

// ---------------------------------------------------------------------------
// Which import is in force
// ---------------------------------------------------------------------------

export type ImportRef = {
  id: number;
  seasonStartYear: number;
  type: RankingType;
  importedAt: Date;
};

/**
 * The import the free agency rules read for a league year.
 *
 * The latest import for that league year, whichever its type. Before any
 * exists (the offseason, and the first 2–3 weeks of the season), last league
 * year's latest Final list, then any of last year's lists. Nothing older: a
 * rank two seasons stale is not a rank. Null means every player is unranked.
 */
export function pickImport(
  imports: ImportRef[],
  seasonStartYear: number,
): ImportRef | null {
  const latest = (list: ImportRef[]) =>
    list.reduce<ImportRef | null>(
      (best, row) =>
        !best ||
        row.importedAt.getTime() > best.importedAt.getTime() ||
        (row.importedAt.getTime() === best.importedAt.getTime() &&
          row.id > best.id)
          ? row
          : best,
      null,
    );

  const thisYear = imports.filter((i) => i.seasonStartYear === seasonStartYear);
  if (thisYear.length > 0) return latest(thisYear);

  const lastYear = imports.filter(
    (i) => i.seasonStartYear === seasonStartYear - 1,
  );
  return (
    latest(lastYear.filter((i) => i.type === RankingType.final)) ??
    latest(lastYear)
  );
}

export function importLabel(ref: {
  seasonStartYear: number;
  type: RankingType;
}) {
  return `${seasonLabel(ref.seasonStartYear)} ${ref.type === RankingType.final ? 'Final' : 'Current'}`;
}

// ---------------------------------------------------------------------------
// Default rank → market value table (spec §3, client answer 3)
// ---------------------------------------------------------------------------

export type RankBand = {
  fromRank: number;
  /** Null on the last band: "and beyond". */
  toRank: number | null;
  /** Percent of the cap, or his max, or the minimum salary. */
  value: number | 'max' | 'minimum';
};

export type DefaultMarketValue =
  | { kind: 'max' }
  | { kind: 'minimum' }
  | { kind: 'pctOfCap'; pct: number };

/**
 * The market value for a rank when too few comparable contracts exist.
 * Unranked players are on the minimum track (client answer 2).
 */
export function defaultMarketValue(
  rank: number | null,
  table: RankBand[],
): DefaultMarketValue {
  if (rank === null) return { kind: 'minimum' };
  const band = table.find(
    (b) => rank >= b.fromRank && (b.toRank === null || rank <= b.toRank),
  );
  if (!band || band.value === 'minimum') return { kind: 'minimum' };
  if (band.value === 'max') return { kind: 'max' };
  return { kind: 'pctOfCap', pct: band.value };
}

/**
 * Checks a table the Super Admin edited: bands start at rank 1, follow each
 * other with no gap or overlap, and the last one runs on forever. Percentages
 * sit between 0 and 35 (the largest max contract). Returns the problems, if
 * any; an empty list means the table is usable.
 */
export function rankTableProblems(table: RankBand[]): string[] {
  const problems: string[] = [];
  if (!Array.isArray(table) || table.length === 0) {
    return ['The table needs at least one band.'];
  }
  let expectedFrom = 1;
  table.forEach((band, index) => {
    const name = `Band ${index + 1}`;
    const last = index === table.length - 1;
    if (!Number.isInteger(band.fromRank) || band.fromRank !== expectedFrom) {
      problems.push(`${name} must start at rank ${expectedFrom}.`);
    }
    if (last) {
      if (band.toRank !== null) {
        problems.push(
          `${name} is the last band, so it must run on with no end rank.`,
        );
      }
    } else if (
      band.toRank === null ||
      !Number.isInteger(band.toRank) ||
      band.toRank < band.fromRank
    ) {
      problems.push(`${name} needs an end rank at or after its start.`);
    }
    if (
      band.value !== 'max' &&
      band.value !== 'minimum' &&
      !(typeof band.value === 'number' && band.value > 0 && band.value <= 35)
    ) {
      problems.push(
        `${name}: the value must be "max", "minimum" or a percent of the cap above 0 and up to 35.`,
      );
    }
    expectedFrom = (band.toRank ?? expectedFrom) + 1;
  });
  return problems;
}

/** Spec §4, client answer 4: the drop rates as a share, checked. */
export function dropPctProblems(dailyDropPct: number, rfaDailyDropPct: number) {
  const problems: string[] = [];
  for (const [label, value] of [
    ['Daily drop', dailyDropPct],
    ['Restricted free agent daily drop', rfaDailyDropPct],
  ] as const) {
    if (!(Number.isFinite(value) && value >= 0 && value <= 50)) {
      problems.push(`${label} must be a percent from 0 to 50.`);
    }
  }
  return problems;
}

/**
 * One day's drop after patience runs out: a share of the previous day's
 * amount (compounding), never below the minimum, rounded to whole dollars.
 */
export function dropOneDay(amount: number, pct: number, minimum: number) {
  return Math.max(minimum, Math.round(amount * (1 - pct / 100)));
}
