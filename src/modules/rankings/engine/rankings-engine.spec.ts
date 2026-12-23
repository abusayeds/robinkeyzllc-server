import { honorLabel, honorsEligible, seasonHonors } from './honors';
import { SeasonLine, STARTING_WEIGHTS } from './categories';
import { scoreSeason } from './score';
import { contractRankFor, lockedValues } from './contract';
import { blendScores, blendSeasons } from './blend';
import {
  anchorPosition,
  DEFAULT_PAY_CURVE,
  minimumAnchorScore,
  payCurvePct,
  payCurveProblems,
  placeAnchors,
} from './pay-curve';
import { gScoreWeights, weekStart, WeekTotals } from './weights';

const line = (id: number, over: Partial<SeasonLine> = {}): SeasonLine => ({
  bdlPlayerId: id,
  gp: 20,
  pts: 15,
  reb: 5,
  ast: 3,
  stl: 1,
  blk: 0.5,
  fg3m: 1.5,
  to: 2,
  fgm: 6,
  fga: 13,
  ftm: 2,
  fta: 2.5,
  ...over,
});

const opts = { poolSize: 300, passes: 3, cap: 3 };

describe('V6 rankings: score', () => {
  it('an average player scores about zero and a better one ranks first', () => {
    const lines = [
      line(1),
      line(2),
      line(3, { pts: 30, reb: 10, ast: 8 }),
      line(4, { pts: 5, reb: 2, ast: 1 }),
    ];
    const out = scoreSeason(lines, STARTING_WEIGHTS, opts);
    expect(out[0].bdlPlayerId).toBe(3);
    expect(out[0].rank).toBe(1);
    expect(out[out.length - 1].bdlPlayerId).toBe(4);
  });

  it('turnovers count in reverse', () => {
    const lines = [line(1, { to: 1 }), line(2, { to: 2 }), line(3, { to: 3 })];
    const out = scoreSeason(lines, STARTING_WEIGHTS, opts);
    const z = new Map(out.map((p) => [p.bdlPlayerId, p.z.to]));
    expect(z.get(1)!).toBeGreaterThan(0);
    expect(z.get(3)!).toBeLessThan(0);
  });

  it('FG% counts by volume: the same % on more attempts is worth more', () => {
    const lines = [
      line(1, { fgm: 12, fga: 20 }), // 60% on 20
      line(2, { fgm: 3, fga: 5 }), // 60% on 5
      line(3, { fgm: 4, fga: 10 }),
      line(4, { fgm: 5, fga: 12 }),
    ];
    const out = scoreSeason(lines, STARTING_WEIGHTS, opts);
    const z = new Map(out.map((p) => [p.bdlPlayerId, p.z.fgPct]));
    expect(z.get(1)!).toBeGreaterThan(z.get(2)!);
    expect(z.get(2)!).toBeGreaterThan(0);
  });

  it('each category score is capped at +/- 3', () => {
    const lines = [
      ...Array.from({ length: 20 }, (_, i) => line(i + 1)),
      line(99, { blk: 50 }),
    ];
    const out = scoreSeason(lines, STARTING_WEIGHTS, opts);
    const star = out.find((p) => p.bdlPlayerId === 99)!;
    expect(star.z.blk).toBe(3);
  });

  it('players who have not played are left out', () => {
    const out = scoreSeason(
      [line(1), line(2, { gp: 0 })],
      STARTING_WEIGHTS,
      opts,
    );
    expect(out.map((p) => p.bdlPlayerId)).toEqual([1]);
  });

  it('the pool is re-drawn from the top players', () => {
    // 10 good players and 30 poor ones: with a pool of 10 the good players
    // are measured against each other, so the best of them is no longer
    // miles above "average".
    const good = Array.from({ length: 10 }, (_, i) =>
      line(i + 1, { pts: 20 + i, reb: 8, ast: 5 }),
    );
    const poor = Array.from({ length: 30 }, (_, i) =>
      line(100 + i, { pts: 3, reb: 1, ast: 0.5 }),
    );
    const all = scoreSeason([...good, ...poor], STARTING_WEIGHTS, {
      ...opts,
      poolSize: 40,
    });
    const top10 = scoreSeason([...good, ...poor], STARTING_WEIGHTS, {
      ...opts,
      poolSize: 10,
    });
    const best = (list: typeof all) =>
      list.find((p) => p.bdlPlayerId === 10)!.score;
    expect(best(top10)).toBeLessThan(best(all));
    expect(top10[0].bdlPlayerId).toBe(10);
  });
});

describe('V6 rankings: Contract Rank', () => {
  const cut = { gameCutoff: 15, noPriorGameCutoff: 10 };
  const prior = { season: 2025, rank: 40, score: 3.2 };

  it('15+ games uses his Live Rank', () => {
    expect(contractRankFor({ gp: 15, rank: 12, score: 5 }, prior, cut)).toEqual(
      { source: 'live', rank: 12, score: 5, fromSeason: null },
    );
  });
  it('under 15 games with a locked rank uses last season', () => {
    expect(contractRankFor({ gp: 14, rank: 3, score: 9 }, prior, cut)).toEqual({
      source: 'priorLocked',
      rank: 40,
      score: 3.2,
      fromSeason: 2025,
    });
  });
  it('no prior season and 10-14 games uses his Live Rank', () => {
    expect(
      contractRankFor({ gp: 10, rank: 80, score: 1 }, null, cut).source,
    ).toBe('live');
  });
  it('no prior season and under 10 games is unranked', () => {
    expect(contractRankFor({ gp: 9, rank: 80, score: 1 }, null, cut)).toEqual({
      source: 'unranked',
      rank: null,
      score: null,
      fromSeason: null,
    });
  });
  it('a player who has not played yet keeps his locked rank', () => {
    expect(
      contractRankFor({ gp: 0, rank: null, score: null }, prior, cut).rank,
    ).toBe(40);
  });
  it('the season lock carries forward under 15 games', () => {
    expect(lockedValues({ gp: 8, rank: 5, score: 7 }, prior, cut)).toEqual({
      contractRank: 40,
      contractScore: 3.2,
      contractSource: 'priorLocked',
      carriedFromSeason: 2025,
    });
  });
});

describe('V6 rankings: season blend', () => {
  const s = (season: number, score: number) => ({ season, score });

  it('three seasons blend 70/20/10', () => {
    const out = blendScores([s(2024, 1), s(2026, 10), s(2025, 5)], 'nbaStyle');
    expect(out!.score).toBeCloseTo(7 + 1 + 0.1);
  });
  it('two seasons blend 78/22', () => {
    expect(
      blendScores([s(2026, 10), s(2025, 0)], 'nbaStyle')!.score,
    ).toBeCloseTo(7.8);
    expect(
      blendScores([s(2026, 10), s(2025, 0)], 'conservative')!.score,
    ).toBeCloseTo(6.25);
  });
  it('one season stands alone; none is null', () => {
    expect(blendScores([s(2026, 4)], 'balanced')!.score).toBe(4);
    expect(blendScores([], 'nbaStyle')).toBeNull();
  });
  it('before 15 games the current season is left out', () => {
    const locked = [s(2025, 5), s(2024, 4), s(2023, 3), s(2022, 2)];
    expect(
      blendSeasons({
        currentSeason: 2026,
        liveCounts: false,
        liveScore: 9,
        locked,
      }).map((x) => x.season),
    ).toEqual([2025, 2024, 2023]);
    expect(
      blendSeasons({
        currentSeason: 2026,
        liveCounts: true,
        liveScore: 9,
        locked,
      }),
    ).toEqual([s(2026, 9), s(2025, 5), s(2024, 4)]);
  });
});

describe('V6 rankings: pay curve', () => {
  it('anchor positions match the PDF for 30 and 12 teams', () => {
    const at = (teams: number) =>
      DEFAULT_PAY_CURVE.map((a) => anchorPosition(a.perTeam, teams));
    expect(at(30)).toEqual([15, 25, 45, 65, 100, 150, 213, 300]);
    expect(at(12)).toEqual([6, 10, 18, 26, 40, 60, 85, 120]);
  });

  it('PDF example: halfway between #45 and #65 gives 20% (about $33.0M)', () => {
    // 400 scores, the best first: player at position p scores 400 - p.
    const scores = Array.from({ length: 400 }, (_, i) => 400 - (i + 1));
    const placed = placeAnchors(DEFAULT_PAY_CURVE, scores, 30);
    const at45 = 400 - 45;
    const at65 = 400 - 65;
    const pct = payCurvePct((at45 + at65) / 2, placed);
    expect(pct).toBeCloseTo(20);
    expect(Math.round((164_961_000 * pct) / 100 / 100_000) / 10).toBe(33.0);
  });

  it('above the top anchor 35%, below the last 2.5%', () => {
    const scores = Array.from({ length: 400 }, (_, i) => 400 - i);
    const placed = placeAnchors(DEFAULT_PAY_CURVE, scores, 30);
    expect(payCurvePct(10_000, placed)).toBe(35);
    expect(payCurvePct(-10_000, placed)).toBe(2.5);
  });

  it('V7: from 10 to 13 per team the share slides to his minimum', () => {
    // 6 teams: last anchor #60, minimum anchor #78. Player at p scores 400 - p.
    const scores = Array.from({ length: 400 }, (_, i) => 400 - (i + 1));
    const placed = placeAnchors(DEFAULT_PAY_CURVE, scores, 6);
    const min = minimumAnchorScore(scores, 6)!;
    expect(min.position).toBe(78);
    const minimum = { score: min.score, pct: 1.5 };
    expect(payCurvePct(400 - 60, placed, minimum)).toBe(2.5);
    expect(payCurvePct(400 - 69, placed, minimum)).toBeCloseTo(2);
    expect(payCurvePct(400 - 78, placed, minimum)).toBe(1.5);
    // RJ Barrett, #193 in a 6-team league: his minimum.
    expect(payCurvePct(400 - 193, placed, minimum)).toBe(1.5);
    // Without a minimum the old flat 2.5% stays.
    expect(payCurvePct(400 - 193, placed)).toBe(2.5);
    expect(anchorPosition(13, 30)).toBe(390);
    expect(anchorPosition(13, 12)).toBe(156);
  });

  it('V7: a missed season is left out, the two he has blend 78/22', () => {
    // Niang: 2026-27 live, no own 2025-26 score, 2024-25 locked.
    const seasons = blendSeasons({
      currentSeason: 2026,
      liveCounts: true,
      liveScore: 10,
      locked: [{ season: 2024, score: 0 }],
    });
    const out = blendScores(seasons, 'nbaStyle')!;
    expect(out.parts.map((p) => [p.season, p.pct])).toEqual([
      [2026, 78],
      [2024, 22],
    ]);
  });

  it('rejects a curve whose share rises with position', () => {
    expect(
      payCurveProblems([
        { perTeam: 1, pct: 10 },
        { perTeam: 2, pct: 20 },
      ]),
    ).toContain('Share of cap must fall as players per team rises.');
    expect(payCurveProblems(DEFAULT_PAY_CURVE)).toEqual([]);
  });
});

describe('V6 rankings: yearly weights', () => {
  it('weeks run Monday to Sunday', () => {
    expect(weekStart(new Date('2026-12-14T00:00:00Z'))).toBe('2026-12-14'); // Mon
    expect(weekStart(new Date('2026-12-20T00:00:00Z'))).toBe('2026-12-14'); // Sun
  });

  it('a streaky category weighs less and the nine average 1', () => {
    const week = (over: Partial<WeekTotals>): WeekTotals => ({
      pts: 60,
      reb: 20,
      ast: 10,
      stl: 3,
      blk: 2,
      fg3m: 5,
      to: 6,
      fgm: 24,
      fga: 50,
      ftm: 8,
      fta: 10,
      ...over,
    });
    const weeks = new Map<number, WeekTotals[]>();
    for (let p = 0; p < 20; p += 1) {
      // Players differ steadily in points and rebounds; rebounds also swing
      // wildly from week to week.
      weeks.set(
        p,
        Array.from({ length: 10 }, (_, w) =>
          week({
            pts: 40 + p * 4 + (w % 2),
            reb: 10 + p * 2 + (w % 2 ? 30 : -30),
            ast: 10 + (p % 3),
            stl: 3 + (p % 2),
            blk: 2 + (p % 4),
            fg3m: 5 + (p % 5),
            to: 6 + (p % 3),
            fgm: 20 + (p % 7),
          }),
        ),
      );
    }
    const w = gScoreWeights(weeks)!;
    expect(w.reb).toBeLessThan(w.pts);
    const mean = Object.values(w).reduce((a, b) => a + b, 0) / 9;
    expect(mean).toBeCloseTo(1, 2);
  });

  it('too little data keeps the weights it has', () => {
    expect(gScoreWeights(new Map())).toBeNull();
  });
});

describe('V6 Phase 3 honors', () => {
  const raw = (over: Partial<Record<string, number>> = {}) => ({
    pts: 10,
    reb: 5,
    ast: 3,
    stl: 1,
    blk: 0.5,
    fg3m: 1,
    to: 2,
    fgPct: 0,
    ftPct: 0,
    ...over,
  });
  // 20 players ranked 1-20; rank 2 has only 12 games.
  const candidates = Array.from({ length: 20 }, (_, i) => ({
    bdlPlayerId: 100 + i,
    gp: i === 1 ? 12 : 40,
    rank: i + 1,
    raw: raw(),
  }));

  it('MVFP and All-Fantasy teams go to the top 15 with 15+ games', () => {
    const honors = seasonHonors(candidates, 15);
    const of = (h: string) =>
      honors.filter((x) => x.honor === h).map((x) => x.bdlPlayerId);
    expect(of('mvfp')).toEqual([100]);
    // The 12-game player (101) is skipped, so ranks 1, 3-6 make the 1st team.
    expect(of('allFantasy1')).toEqual([100, 102, 103, 104, 105]);
    expect(of('allFantasy2')).toEqual([106, 107, 108, 109, 110]);
    expect(of('allFantasy3')).toEqual([111, 112, 113, 114, 115]);
  });

  it('All-Category leaders use raw figures, ties share, no turnovers', () => {
    const list = candidates.map((c) => ({ ...c, raw: raw() }));
    list[5].raw.pts = 33.1;
    list[9].raw.blk = 3.2;
    list[12].raw.blk = 3.2;
    list[1].raw.ast = 12; // 12 games: does not qualify
    list[3].raw.ast = 9.5;
    const honors = seasonHonors(list, 15).filter(
      (h) => h.honor === 'allCategory',
    );
    const leader = (c: string) =>
      honors.filter((h) => h.category === c).map((h) => h.bdlPlayerId);
    expect(leader('pts')).toEqual([105]);
    expect(leader('blk')).toEqual([109, 112]);
    expect(leader('ast')).toEqual([103]);
    expect(honors.some((h) => h.category === 'to')).toBe(false);
    expect(new Set(honors.map((h) => h.category)).size).toBe(8);
  });

  it('eligibility: All-Fantasy last season, 2 of 3, or MVFP in 3', () => {
    const S = 2026;
    expect(honorsEligible([{ season: 2025, honor: 'allFantasy3' }], S)).toBe(
      true,
    );
    expect(honorsEligible([{ season: 2024, honor: 'allFantasy1' }], S)).toBe(
      false,
    );
    expect(
      honorsEligible(
        [
          { season: 2024, honor: 'allFantasy2' },
          { season: 2023, honor: 'allFantasy3' },
        ],
        S,
      ),
    ).toBe(true);
    expect(honorsEligible([{ season: 2023, honor: 'mvfp' }], S)).toBe(true);
    expect(honorsEligible([{ season: 2022, honor: 'mvfp' }], S)).toBe(false);
    expect(honorsEligible([{ season: 2025, honor: 'allCategory' }], S)).toBe(
      false,
    );
  });

  it('labels', () => {
    expect(honorLabel('mvfp')).toBe('MVFP');
    expect(honorLabel('allFantasy2')).toBe('All-Fantasy 2nd Team');
    expect(honorLabel('allCategory', 'fg3m')).toBe('All-Category (3PM)');
  });
});
