import { RankingType } from '@prisma/client';
import {
  buildPreview,
  defaultMarketValue,
  dropOneDay,
  pickImport,
  RankBand,
  rankTableProblems,
  readRankingFile,
} from './rankings.rules';

const CLIENT_TABLE: RankBand[] = [
  { fromRank: 1, toRank: 15, value: 'max' },
  { fromRank: 16, toRank: 30, value: 25 },
  { fromRank: 31, toRank: 50, value: 20 },
  { fromRank: 51, toRank: 75, value: 15 },
  { fromRank: 76, toRank: 100, value: 11 },
  { fromRank: 101, toRank: 150, value: 8 },
  { fromRank: 151, toRank: 200, value: 5 },
  { fromRank: 201, toRank: 250, value: 3 },
  { fromRank: 251, toRank: null, value: 'minimum' },
];

describe('readRankingFile', () => {
  it('reads the client format', () => {
    const file = readRankingFile(
      'Player Name,Rank,Season,Type\nNikola Jokic,1,2026-27,Final\n"Brown Jr., Jaylen",12.0,2026-27,Final\n',
    );
    expect(file.fileIssues).toEqual([]);
    expect(file.seasonStartYear).toBe(2026);
    expect(file.type).toBe(RankingType.final);
    expect(file.rows.map((r) => [r.lineNumber, r.player, r.rank])).toEqual([
      [2, 'Nikola Jokic', 1],
      [3, 'Brown Jr., Jaylen', 12],
    ]);
  });

  it('refuses missing columns, mixed seasons and mixed types', () => {
    expect(readRankingFile('Player,Rank\nA,1\n').fileIssues[0]).toMatch(
      /Season, Type/,
    );
    expect(
      readRankingFile(
        'Player Name,Rank,Season,Type\nA,1,2026-27,Final\nB,2,2025-26,Final\n',
      ).fileIssues[0],
    ).toMatch(/mixes seasons/);
    expect(
      readRankingFile(
        'Player Name,Rank,Season,Type\nA,1,2026-27,Final\nB,2,2026-27,Current\n',
      ).fileIssues[0],
    ).toMatch(/mixes Final and Current/);
    expect(
      readRankingFile('Player Name,Rank,Season,Type\nA,1,2026,Final\n')
        .fileIssues[0],
    ).toMatch(/not readable/);
  });

  it('flags a bad rank on its row only', () => {
    const file = readRankingFile(
      'Player Name,Rank,Season,Type\nA,0,2026-27,Current\nB,2.5,2026-27,Current\nC,,2026-27,Current\n',
    );
    expect(file.fileIssues).toEqual([]);
    expect(file.rows.map((r) => r.issue === null)).toEqual([
      false,
      false,
      false,
    ]);
  });
});

describe('buildPreview', () => {
  const rows = readRankingFile(
    'Player Name,Rank,Season,Type\nA,1,2026-27,Final\nB,2,2026-27,Final\nC,2,2026-27,Final\nD,4,2026-27,Final\nE,5,2026-27,Final\n',
  ).rows;

  it('flags unmatched, ambiguous, duplicate players and duplicate ranks', () => {
    const preview = buildPreview(
      rows,
      [
        { status: 'matched', playerId: 10 },
        { status: 'matched', playerId: 11 },
        { status: 'matched', playerId: 11 },
        { status: 'needsReview', playerId: null },
        { status: 'notFound', playerId: null },
      ],
      [],
    );
    expect(preview.map((r) => r.status)).toEqual([
      'ok',
      'duplicatePlayer',
      'duplicatePlayer',
      'needsReview',
      'notFound',
    ]);
    expect(preview.map((r) => r.duplicateRank)).toEqual([
      false,
      true,
      true,
      false,
      false,
    ]);
  });

  it('applies picks: a player, or null to leave the row out', () => {
    const preview = buildPreview(
      rows,
      [
        { status: 'matched', playerId: 10 },
        { status: 'matched', playerId: 11 },
        { status: 'matched', playerId: 11 },
        { status: 'needsReview', playerId: null },
        { status: 'notFound', playerId: null },
      ],
      [
        { lineNumber: 4, playerId: null },
        { lineNumber: 5, playerId: 13 },
        { lineNumber: 6, playerId: 14 },
      ],
    );
    expect(preview.map((r) => r.status)).toEqual([
      'ok',
      'ok',
      'skipped',
      'picked',
      'picked',
    ]);
    // The skipped row's rank no longer ties.
    expect(preview.some((r) => r.duplicateRank)).toBe(false);
  });
});

describe('pickImport', () => {
  const at = (d: string) => new Date(d);
  const imports = [
    {
      id: 1,
      seasonStartYear: 2025,
      type: RankingType.current,
      importedAt: at('2026-03-01'),
    },
    {
      id: 2,
      seasonStartYear: 2025,
      type: RankingType.final,
      importedAt: at('2026-04-10'),
    },
    {
      id: 3,
      seasonStartYear: 2026,
      type: RankingType.current,
      importedAt: at('2026-11-05'),
    },
    {
      id: 4,
      seasonStartYear: 2026,
      type: RankingType.current,
      importedAt: at('2026-11-12'),
    },
  ];

  it('uses the latest list of the league year', () => {
    expect(pickImport(imports, 2026)?.id).toBe(4);
  });

  it("falls back to last year's Final in the offseason", () => {
    expect(pickImport(imports.slice(0, 2), 2026)?.id).toBe(2);
  });

  it("uses last year's latest list when it has no Final", () => {
    expect(pickImport(imports.slice(0, 1), 2026)?.id).toBe(1);
  });

  it('never reaches two seasons back', () => {
    expect(pickImport(imports.slice(0, 2), 2027)).toBeNull();
  });
});

describe('default rank table', () => {
  it("is the client's table, valid as given", () => {
    expect(rankTableProblems(CLIENT_TABLE)).toEqual([]);
  });

  it('reads each band', () => {
    expect(defaultMarketValue(1, CLIENT_TABLE)).toEqual({ kind: 'max' });
    expect(defaultMarketValue(15, CLIENT_TABLE)).toEqual({ kind: 'max' });
    expect(defaultMarketValue(16, CLIENT_TABLE)).toEqual({
      kind: 'pctOfCap',
      pct: 25,
    });
    expect(defaultMarketValue(40, CLIENT_TABLE)).toEqual({
      kind: 'pctOfCap',
      pct: 20,
    });
    expect(defaultMarketValue(250, CLIENT_TABLE)).toEqual({
      kind: 'pctOfCap',
      pct: 3,
    });
    expect(defaultMarketValue(251, CLIENT_TABLE)).toEqual({ kind: 'minimum' });
    expect(defaultMarketValue(null, CLIENT_TABLE)).toEqual({ kind: 'minimum' });
  });

  it('refuses gaps, overlaps, a closed last band and bad values', () => {
    expect(
      rankTableProblems([{ fromRank: 2, toRank: null, value: 'max' }]),
    ).toHaveLength(1);
    expect(
      rankTableProblems([
        { fromRank: 1, toRank: 10, value: 'max' },
        { fromRank: 12, toRank: null, value: 'minimum' },
      ]),
    ).toHaveLength(1);
    expect(
      rankTableProblems([{ fromRank: 1, toRank: 50, value: 20 }]),
    ).toHaveLength(1);
    expect(
      rankTableProblems([{ fromRank: 1, toRank: null, value: 40 }]),
    ).toHaveLength(1);
  });
});

describe('dropOneDay', () => {
  it('compounds on the previous day and stops at the minimum', () => {
    const day1 = dropOneDay(10_000_000, 5, 1_200_000);
    const day2 = dropOneDay(day1, 5, 1_200_000);
    expect(day1).toBe(9_500_000);
    expect(day2).toBe(9_025_000);
    expect(dropOneDay(1_250_000, 5, 1_200_000)).toBe(1_200_000);
  });
});
