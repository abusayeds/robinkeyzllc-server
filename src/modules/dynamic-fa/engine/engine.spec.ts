import {
  motivationOdds,
  optsOut,
  rollHiddenValues,
  isFranchiseIcon,
  replyDelayHours,
} from './agent';
import {
  askingRange,
  bumpedAsk,
  computeAsk,
  interestBumpPct,
  marketTemperature,
  yearsWanted,
  wantsPlayerOption,
} from './ask';
import {
  extensionAnswer,
  extensionLimit,
  extensionLimitLabel,
  extensionWindow,
  homeAnswer,
  replyToOffer,
  tradeableFrom,
} from './negotiation';
import { offersThatNoLongerFit, type FundingPosition } from './funding';
import { draw, drawInt } from './random';
import {
  fillByShape,
  fixToLegal,
  fromYear1,
  lengthLimits,
  maxChangePct,
  maxSalary,
  over38Problem,
  proratedYear1,
  salaryProblems,
  shapeOf,
  totalOf,
} from './salary';
import {
  isHot,
  lengthAdjustmentPct,
  offerValue,
  pickBest,
  teamStrengths,
  tierForPlace,
  visibleOfferValue,
  type OfferForScoring,
  type PlayerForScoring,
} from './scoring';
import { autoYearsOfService } from '../../nba/years-of-service';

const M = (v: number) => Math.round(v / 10_000) / 100;

describe('§20 average per year math', () => {
  it('fills the spec example: $20M × 4 years', () => {
    expect(fillByShape(20_000_000, 4, 'flat', 0)).toEqual(
      Array(4).fill(20_000_000),
    );
    expect(fillByShape(20_000_000, 4, 'rising', 8).map(M)).toEqual([
      17.86, 19.29, 20.71, 22.14,
    ]);
    expect(fillByShape(20_000_000, 4, 'declining', 8).map(M)).toEqual([
      22.73, 20.91, 19.09, 17.27,
    ]);
  });

  it('fills Rising 5% to the dollar', () => {
    const s = fillByShape(20_000_000, 4, 'rising', 5);
    expect(s).toEqual([18_604_652, 19_534_884, 20_465_116, 21_395_348]);
    expect(totalOf(s)).toBe(80_000_000);
  });

  it('passes every rule in a large randomized check (the client ran ~27,000)', () => {
    let checks = 0;
    for (let i = 0; i < 27_000; i += 1) {
      const seed = `fill-${i}`;
      const avg = drawInt(seed, 'avg', 1_300_000, 60_000_000);
      const years = drawInt(seed, 'years', 1, 5);
      const pct = drawInt(seed, 'pct', 0, 8);
      const shape = (['flat', 'rising', 'declining'] as const)[
        drawInt(seed, 'shape', 0, 2)
      ];
      const s = fillByShape(avg, years, shape, pct);
      expect(totalOf(s)).toBe(avg * years);
      const limit = Math.floor((s[0] * pct) / 100);
      for (let y = 1; y < years; y += 1) {
        const change = s[y] - s[y - 1];
        expect(Math.abs(change)).toBeLessThanOrEqual(
          shape === 'flat' ? 0 : limit,
        );
        if (shape === 'rising') expect(change).toBeGreaterThanOrEqual(0);
        if (shape === 'declining') expect(change).toBeLessThanOrEqual(0);
      }
      checks += 1;
    }
    expect(checks).toBe(27_000);
  });

  it('reads a shape back, and calls hand edits Custom', () => {
    expect(shapeOf(fillByShape(20_000_000, 4, 'rising', 5))).toEqual({
      shape: 'rising',
      changePct: 5,
    });
    expect(shapeOf([20_000_000, 21_000_000, 20_000_000]).shape).toBe('custom');
  });
});

describe('§20 raise rules and hand edits', () => {
  it('8% with Bird rights and extensions, 5% otherwise, 0 on scale deals', () => {
    expect(
      maxChangePct({
        funding: 'birdRights',
        contractKind: 'standard',
        dealKind: 'freeAgency',
      }),
    ).toBe(8);
    expect(
      maxChangePct({
        funding: 'nonTaxpayerMle',
        contractKind: 'standard',
        dealKind: 'freeAgency',
      }),
    ).toBe(5);
    expect(
      maxChangePct({
        funding: 'capSpace',
        contractKind: 'standard',
        dealKind: 'freeAgency',
      }),
    ).toBe(5);
    expect(
      maxChangePct({
        funding: 'birdRights',
        contractKind: 'standard',
        dealKind: 'veteranExtension',
      }),
    ).toBe(8);
    expect(
      maxChangePct({
        funding: 'minimum',
        contractKind: 'veteranMinimum',
        dealKind: 'freeAgency',
      }),
    ).toBe(0);
  });

  it('names the rule broken and fixes to the nearest legal amounts', () => {
    const rules = {
      year1Cap: 30_000_000,
      year1CapReason: 'his max',
      minimum: 1_300_000,
      maxChangePct: 5,
      minYears: 1,
      maxYears: 4,
      lengthReason: 'Up to 4 years.',
    };
    const bad = [20_000_000, 23_000_000, 23_000_000];
    expect(salaryProblems(bad, rules).map((p) => p.rule)).toEqual(['change']);
    const fixed = fixToLegal(bad, rules);
    expect(fixed).toEqual([20_000_000, 21_000_000, 22_000_000]);
    expect(salaryProblems(fixed, rules)).toEqual([]);
    expect(salaryProblems([31_000_000], rules)[0].rule).toBe('year1Cap');
    expect(salaryProblems([1_000_000], rules)[0].rule).toBe('minimum');
  });
});

describe('§19 limits', () => {
  it('max by service, 105% rule, supermax and Rose rule', () => {
    const base = {
      salaryCap: 164_961_000,
      yearsOfService: 3,
      previousFinalYearSalary: null,
      honorsEligible: false,
      supermaxEligible: false,
      ownTeam: false,
      signAndTrade: false,
      rookieExtension: false,
    };
    expect(M(maxSalary(base).amount)).toBe(41.24);
    expect(M(maxSalary({ ...base, yearsOfService: 8 }).amount)).toBe(49.49);
    expect(M(maxSalary({ ...base, yearsOfService: 11 }).amount)).toBe(57.74);
    expect(
      maxSalary({ ...base, previousFinalYearSalary: 50_000_000 }).amount,
    ).toBe(52_500_000);
    const supermax = {
      ...base,
      yearsOfService: 8,
      honorsEligible: true,
      supermaxEligible: true,
      ownTeam: true,
    };
    expect(maxSalary(supermax).rule).toBe('35% supermax');
    expect(maxSalary({ ...supermax, signAndTrade: true }).rule).toBe('30% max');
    expect(maxSalary({ ...supermax, ownTeam: false }).rule).toBe('30% max');
    expect(
      maxSalary({ ...base, honorsEligible: true, rookieExtension: true }).rule,
    ).toBe('30% max (Rose rule)');
  });

  it('lengths', () => {
    const fa = {
      dealKind: 'freeAgency' as const,
      contractKind: 'standard' as const,
    };
    expect(
      lengthLimits({
        ...fa,
        funding: 'birdRights',
        ownTeam: true,
        bird: 'full',
      }).max,
    ).toBe(5);
    expect(
      lengthLimits({ ...fa, funding: 'capSpace', ownTeam: false, bird: 'none' })
        .max,
    ).toBe(4);
    expect(
      lengthLimits({
        ...fa,
        funding: 'nonTaxpayerMle',
        ownTeam: true,
        bird: 'full',
      }).max,
    ).toBe(4);
    expect(
      lengthLimits({ ...fa, funding: 'roomMle', ownTeam: false, bird: 'none' })
        .max,
    ).toBe(3);
    expect(
      lengthLimits({
        ...fa,
        funding: 'signAndTrade',
        ownTeam: false,
        bird: 'none',
      }),
    ).toMatchObject({ min: 3, max: 4 });
    expect(
      lengthLimits({
        ...fa,
        funding: 'offerSheet',
        ownTeam: false,
        bird: 'none',
        isOfferSheet: true,
      }).min,
    ).toBe(2);
    expect(
      lengthLimits({
        ...fa,
        contractKind: 'twoWay',
        funding: 'capSpace',
        ownTeam: false,
        bird: 'none',
      }).max,
    ).toBe(2);
    expect(
      lengthLimits({
        ...fa,
        contractKind: 'veteranMinimum',
        funding: 'minimum',
        ownTeam: false,
        bird: 'none',
      }).max,
    ).toBe(2);
    expect(
      lengthLimits({
        dealKind: 'veteranExtension',
        funding: 'birdRights',
        contractKind: 'standard',
        ownTeam: true,
        bird: 'full',
        yearsLeftOnCurrent: 2,
      }).max,
    ).toBe(3);
  });

  it('over-38 rule', () => {
    const born = new Date(Date.UTC(1990, 0, 1));
    expect(
      over38Problem({ years: 3, startSeasonStartYear: 2026, birthdate: born }),
    ).toBeNull();
    expect(
      over38Problem({ years: 4, startSeasonStartYear: 2026, birthdate: born }),
    ).toMatch(/38/);
    expect(
      over38Problem({ years: 4, startSeasonStartYear: 2020, birthdate: born }),
    ).toBeNull();
  });

  it('prorates in-season Year 1: $10M with 93 of 166 days left ≈ $5.6M', () => {
    const start = new Date(Date.UTC(2026, 9, 20));
    const end = new Date(start.getTime() + 166 * 86_400_000);
    const signed = new Date(end.getTime() - 93 * 86_400_000);
    expect(M(proratedYear1(10_000_000, signed, start, end))).toBe(5.6);
  });
});

describe('§3 ask (V6: pay curve x temperature)', () => {
  const value = (pctOfCap: number | null) => ({
    pctOfCap,
    blendedScore: pctOfCap === null ? null : 3,
    basis: 'test',
    askUsesPreviousSeason: false,
  });
  const input = {
    value: value(20),
    salaryCap: 150_000_000,
    maxSalary: 45_000_000,
    minimumSalary: 1_300_000,
    temperaturePct: -15,
    temperature: 'cold' as const,
  };

  it('20% of a $150M cap, cold market: $30M x 0.85 = $25.5M; age adds nothing', () => {
    const ask = computeAsk(input);
    expect(ask.market.amount).toBe(30_000_000);
    expect(ask.market.source).toBe('payCurve');
    expect(ask.ask).toBe(25_500_000);
    expect(
      yearsWanted({ age: 31, ownTeamWithBird: false, oldPlayerDraw: 0 }),
    ).toBe(3);
    expect(wantsPlayerOption(false, 31)).toBe(true);
  });

  it('capped at his max, floored at his minimum; no top-15 max rule', () => {
    const top = { ...input, value: value(35), temperaturePct: 0 };
    expect(computeAsk(top).ask).toBe(45_000_000);
    expect(computeAsk(top).limitedBy).toBe('max');
    expect(computeAsk({ ...input, value: value(0.5) }).ask).toBe(1_300_000);
    expect(computeAsk({ ...input, value: value(0.5) }).minimumTrack).toBe(true);
  });

  it('extensions leave out market temperature', () => {
    expect(computeAsk({ ...input, forExtension: true }).ask).toBe(30_000_000);
  });

  it('unranked asks his minimum, extensions included (V6 rule 14)', () => {
    expect(computeAsk({ ...input, value: value(null) }).ask).toBe(1_300_000);
    expect(computeAsk({ ...input, value: value(null) }).minimumTrack).toBe(
      true,
    );
    expect(
      computeAsk({ ...input, value: value(null), forExtension: true }).ask,
    ).toBe(1_300_000);
  });

  it('temperature bands, interest bump, years and range', () => {
    expect(marketTemperature(130, 100).temperature).toBe('hot');
    expect(marketTemperature(100, 100).temperature).toBe('normal');
    expect(marketTemperature(70, 100).temperature).toBe('cold');
    expect(interestBumpPct(2)).toBe(0);
    expect(interestBumpPct(3)).toBe(5);
    expect(interestBumpPct(5)).toBe(10);
    expect(bumpedAsk(44_000_000, 10, 45_000_000)).toBe(45_000_000);
    expect(
      yearsWanted({ age: 28, ownTeamWithBird: true, oldPlayerDraw: 0 }),
    ).toBe(5);
    expect(
      yearsWanted({ age: 28, ownTeamWithBird: false, oldPlayerDraw: 0 }),
    ).toBe(4);
    const r = askingRange(15_300_000, 0.4);
    expect(r.low).toBeLessThanOrEqual(15_300_000);
    expect(r.high).toBeGreaterThanOrEqual(15_300_000);
    expect((r.high - r.low) / 15_300_000).toBeCloseTo(0.2, 1);
  });
});

describe('§4 hidden values', () => {
  it('are locked: the same seed always gives the same values', () => {
    const a = rollHiddenValues('seed-1');
    expect(rollHiddenValues('seed-1')).toEqual(a);
    expect(a.floorPct).toBeGreaterThanOrEqual(85);
    expect(a.floorPct).toBeLessThanOrEqual(90);
    expect([0, 1, 2, 3]).toContain(a.patienceDays);
    expect(draw('x', 'y')).toBe(draw('x', 'y'));
  });

  it('odds: Loyal needs Bird rights and scales with tenure, out of Money first', () => {
    expect(motivationOdds(25, 1, false)).toEqual({
      moneyFirst: 90,
      wantsToWin: 10,
      loyal: 0,
      titleChaser: 0,
    });
    expect(motivationOdds(25, 4, true)).toEqual({
      moneyFirst: 75,
      wantsToWin: 10,
      loyal: 15,
      titleChaser: 0,
    });
    expect(motivationOdds(25, 6, true)).toEqual({
      moneyFirst: 65,
      wantsToWin: 10,
      loyal: 25,
      titleChaser: 0,
    });
    expect(motivationOdds(35, 9, true)).toEqual({
      moneyFirst: 10,
      wantsToWin: 30,
      loyal: 35,
      titleChaser: 25,
    });
  });

  it('franchise icon and player options', () => {
    expect(isFranchiseIcon('loyal', 34, 8)).toBe(true);
    expect(isFranchiseIcon('loyal', 33, 8)).toBe(false);
    expect(optsOut(11_000_000, 10_000_000)).toBe(true);
    expect(optsOut(10_900_000, 10_000_000)).toBe(false);
  });
});

describe('§6 scoring', () => {
  const player: PlayerForScoring = {
    yearsWanted: 3,
    wantsPlayerOption: true,
    isTop15: false,
    motivation: 'wantsToWin',
    yearsWithTeam: 0,
  };
  const offer = (o: Partial<OfferForScoring>): OfferForScoring => ({
    teamId: 1,
    salaries: [],
    twoWay: false,
    hasPlayerOption: false,
    hasTeamOptionOrPartial: false,
    isHomeTeam: false,
    tier: 'middle',
    burnedBridge: false,
    ...o,
  });

  it('V6: 5% per year short ($30M × 4 years asked)', () => {
    const wants4: PlayerForScoring = { ...player, yearsWanted: 4 };
    // The salary that values at $30M on a shorter deal.
    const needed = (years: number) =>
      30 / (1 + lengthAdjustmentPct(years, 4, false) / 100);
    expect(lengthAdjustmentPct(3, 4, false)).toBe(-5);
    expect(needed(3)).toBeCloseTo(31.6, 1);
    expect(needed(2)).toBeCloseTo(33.3, 1);
    expect(needed(1)).toBeCloseTo(35.3, 1);
    const v = offerValue(
      offer({ salaries: Array(3).fill(31_600_000) }),
      wants4,
    );
    expect(M(v.value)).toBeCloseTo(30, 1);
  });

  // The DFA spec example used −10% per year short; V6 makes it −5%, so
  // Denver's 2-year offer is now worth $15.75M. Boston still signs.
  it('spec example: Miami $15.7M, Denver $15.75M, Boston $16.7M signs', () => {
    const miami = offerValue(
      offer({ salaries: Array(3).fill(16_500_000), tier: 'rebuilding' }),
      player,
    );
    const denver = offerValue(
      offer({
        salaries: Array(2).fill(15_000_000),
        hasPlayerOption: true,
        tier: 'playoff',
      }),
      player,
    );
    const boston = offerValue(
      offer({
        salaries: Array(3).fill(14_500_000),
        hasPlayerOption: true,
        tier: 'contender',
      }),
      player,
    );
    expect(M(miami.value)).toBeCloseTo(15.68, 1);
    expect(M(denver.value)).toBeCloseTo(15.75, 2);
    expect(M(boston.value)).toBeCloseTo(16.68, 1);
    const best = pickBest(
      [
        {
          offerId: 1,
          teamId: 1,
          value: miami.value,
          twoWay: false,
          tier: 'rebuilding',
          strength: 10,
          tieBreak: 0,
        },
        {
          offerId: 2,
          teamId: 2,
          value: denver.value,
          twoWay: false,
          tier: 'playoff',
          strength: 50,
          tieBreak: 0,
        },
        {
          offerId: 3,
          teamId: 3,
          value: boston.value,
          twoWay: false,
          tier: 'contender',
          strength: 90,
          tieBreak: 0,
        },
      ],
      13_000_000,
      { titleChaser: false },
    );
    expect(best?.teamId).toBe(3);
  });

  it('ties go to the stronger team, then the locked pick; a standard deal beats a two-way', () => {
    const c = (
      teamId: number,
      value: number,
      strength: number,
      tieBreak: number,
      twoWay = false,
    ) => ({
      offerId: teamId,
      teamId,
      value,
      twoWay,
      tier: 'middle' as const,
      strength,
      tieBreak,
    });
    expect(
      pickBest([c(1, 10, 50, 0.9), c(2, 10, 60, 0.1)], 5, {
        titleChaser: false,
      })?.teamId,
    ).toBe(2);
    expect(
      pickBest([c(1, 10, 50, 0.9), c(2, 10, 50, 0.1)], 5, {
        titleChaser: false,
      })?.teamId,
    ).toBe(1);
    expect(
      pickBest([c(1, 99, 50, 0.9, true), c(2, 10, 50, 0.1)], 5, {
        titleChaser: false,
      })?.teamId,
    ).toBe(2);
    expect(pickBest([c(1, 4, 50, 0.9)], 5, { titleChaser: false })).toBeNull();
    expect(
      isHot(
        [
          { teamId: 1, value: 6 },
          { teamId: 2, value: 6 },
          { teamId: 3, value: 6 },
        ],
        5,
      ),
    ).toBe(true);
  });

  it('title chaser takes a contender offer above his (lowered) floor first', () => {
    const list = [
      {
        offerId: 1,
        teamId: 1,
        value: 20,
        twoWay: false,
        tier: 'middle' as const,
        strength: 40,
        tieBreak: 0,
      },
      {
        offerId: 2,
        teamId: 2,
        value: 2,
        twoWay: false,
        tier: 'contender' as const,
        strength: 90,
        tieBreak: 0,
      },
    ];
    expect(
      pickBest(list, 15, { titleChaser: true, contenderFloor: 1 })?.teamId,
    ).toBe(2);
  });

  it('home bonus by motivation and two-way length', () => {
    const loyal = { ...player, motivation: 'loyal' as const, yearsWithTeam: 9 };
    const home = offerValue(
      offer({
        salaries: [10_000_000, 10_000_000, 10_000_000],
        isHomeTeam: true,
        hasPlayerOption: true,
      }),
      loyal,
    );
    expect(home.value).toBe(12_500_000); // +20% home, +5% option
    const tw = offerValue(offer({ salaries: [0, 0], twoWay: true }), player);
    expect(tw.adjustments[0].pct).toBe(-5);
  });
});

describe('§6 team strength', () => {
  it('30 teams: Contender 1–6, Playoff 7–15, Middle 16–22, Rebuilding 23–30', () => {
    expect(
      [1, 6, 7, 15, 16, 22, 23, 30].map((p) => tierForPlace(p, 30)),
    ).toEqual([
      'contender',
      'contender',
      'playoff',
      'playoff',
      'middle',
      'middle',
      'rebuilding',
      'rebuilding',
    ]);
  });

  it('spec example: Boston Contender, Miami Playoff, Utah Middle', () => {
    // Boston: 2nd last season, 3rd roster. Miami: 25th / 4th. Utah: 8th / 27th.
    const special: Record<number, [number, number]> = {
      100: [2, 3],
      101: [25, 4],
      102: [8, 27],
    };
    const usedS = new Set([2, 25, 8]);
    const usedR = new Set([3, 4, 27]);
    const freeS = Array.from({ length: 30 }, (_, i) => i + 1).filter(
      (p) => !usedS.has(p),
    );
    const freeR = Array.from({ length: 30 }, (_, i) => i + 1).filter(
      (p) => !usedR.has(p),
    );
    const teams = Array.from({ length: 30 }, (_, i) => {
      const id = i < 3 ? 100 + i : i;
      const [s, r] = special[id] ?? [freeS[i - 3], freeR[i - 3]];
      return {
        teamId: id,
        wins: 100 - s,
        losses: s,
        ties: 0,
        // Higher score is stronger: rank-like r maps to a falling score.
        playerScores: Array(10).fill(100 - r * 10),
      };
    });
    const result = new Map(
      teamStrengths(teams, { unscoredAs: -999, useStandings: true }).map(
        (t) => [t.teamId, t.tier],
      ),
    );
    expect(result.get(100)).toBe('contender');
    expect(result.get(101)).toBe('playoff');
    expect(result.get(102)).toBe('middle');
  });

  it('first season: 100% roster', () => {
    const t = teamStrengths(
      [
        { teamId: 1, wins: null, losses: null, ties: null, playerScores: [9] },
        { teamId: 2, wins: null, losses: null, ties: null, playerScores: [2] },
      ],
      { unscoredAs: -5, useStandings: true },
    );
    expect(t[0]).toMatchObject({
      teamId: 1,
      standingsScore: null,
      strength: 100,
    });
  });
});

describe('§5 replies, §8 own window and extensions', () => {
  it('replies: meets ask, counter with the ask, declined below the range', () => {
    expect(
      replyToOffer({ value: 16, ask: 15, rangeLow: 13, minimumTrack: false })
        .kind,
    ).toBe('meetsAsk');
    expect(
      replyToOffer({ value: 14, ask: 15, rangeLow: 13, minimumTrack: false }),
    ).toEqual({ kind: 'counter', ask: 15 });
    expect(
      replyToOffer({ value: 12, ask: 15, rangeLow: 13, minimumTrack: false })
        .kind,
    ).toBe('declined');
  });

  it('own window: hometown discount via value; franchise icon 50%', () => {
    expect(
      homeAnswer({ value: 9, ask: 10, franchiseIcon: false, kind: 'ownWindow' })
        .message,
    ).toMatch(/test free agency/);
    expect(
      homeAnswer({ value: 5, ask: 10, franchiseIcon: true, kind: 'ownWindow' })
        .agreed,
    ).toBe(true);
  });

  it('Payton Pritchard: limit $21,228,200, Year 2 $22,926,456', () => {
    const limit = extensionLimit({
      finalYearSalary: 8_303_571,
      leagueAverageSalary: 15_163_000,
      maxSalary: 41_240_250,
      rookieExtension: false,
    });
    expect(limit).toBe(21_228_200);
    expect(fromYear1(limit, 2, 'rising', 8)).toEqual([21_228_200, 22_926_456]);
  });

  it('V7 item 3: the limit line names the rule that set it', () => {
    // RJ Barrett: 140% of his $29,616,071 = $41,462,499, under his 30% max.
    const barrett = {
      finalYearSalary: 29_616_071,
      leagueAverageSalary: 13_725_000,
      maxSalary: 49_488_300,
      rookieExtension: false,
    };
    expect(extensionLimit(barrett)).toBe(41_462_499);
    expect(extensionLimitLabel(barrett, '30% max')).toBe(
      '140% of current salary',
    );
    expect(
      extensionLimitLabel(
        { ...barrett, finalYearSalary: 5_000_000 },
        '25% max',
      ),
    ).toBe('140% of league average salary');
    expect(
      extensionLimitLabel(
        { ...barrett, finalYearSalary: 40_000_000 },
        '30% max (Rose rule)',
      ),
    ).toBe('30% max');
    expect(
      extensionLimitLabel(
        { ...barrett, rookieExtension: true },
        '35% supermax',
      ),
    ).toBe('35% max');
  });

  it('ask above the limit: Loyal or Wants to win on a contender take the most; others wait', () => {
    const base = {
      ask: 30,
      limit: 21,
      value: 21,
      maxOfferValue: 21,
      tier: 'contender' as const,
      franchiseIcon: false,
    };
    expect(extensionAnswer({ ...base, motivation: 'loyal' }).agreed).toBe(true);
    expect(extensionAnswer({ ...base, motivation: 'wantsToWin' }).agreed).toBe(
      true,
    );
    expect(
      extensionAnswer({ ...base, motivation: 'wantsToWin', tier: 'middle' })
        .agreed,
    ).toBe(false);
    expect(
      extensionAnswer({ ...base, motivation: 'moneyFirst' }).message,
    ).toMatch(/rather wait/);
  });

  it('timing rule', () => {
    const v = {
      kind: 'veteran' as const,
      leagueYear: 2026,
      signedSeasonStartYear: 2023,
      signedAt: new Date(Date.UTC(2023, 6, 10)),
    };
    // 2 years left: offseason only.
    expect(
      extensionWindow({
        ...v,
        now: new Date(Date.UTC(2026, 8, 1)),
        endSeasonStartYear: 2027,
      }).open,
    ).toBe(true);
    expect(
      extensionWindow({
        ...v,
        now: new Date(Date.UTC(2026, 11, 1)),
        endSeasonStartYear: 2027,
      }).open,
    ).toBe(false);
    // Final year: any time until Apr 19.
    expect(
      extensionWindow({
        ...v,
        now: new Date(Date.UTC(2027, 1, 1)),
        endSeasonStartYear: 2026,
      }).open,
    ).toBe(true);
    // Too soon after signing.
    expect(
      extensionWindow({
        ...v,
        now: new Date(Date.UTC(2026, 8, 1)),
        endSeasonStartYear: 2028,
        signedAt: new Date(Date.UTC(2025, 6, 1)),
      }).open,
    ).toBe(false);
    // Rookie: offseason before his 4th season, through Oct 19.
    const r = {
      kind: 'rookie' as const,
      leagueYear: 2026,
      endSeasonStartYear: 2026,
      signedSeasonStartYear: 2023,
      signedAt: null,
      firstSeasonStartYear: 2023,
    };
    expect(
      extensionWindow({ ...r, now: new Date(Date.UTC(2026, 9, 19, 12)) }).open,
    ).toBe(true);
    expect(
      extensionWindow({ ...r, now: new Date(Date.UTC(2026, 9, 21)) }).open,
    ).toBe(false);
  });

  it('new signings are tradeable on Dec 15 or 3 months later, whichever is later', () => {
    const dec15 = new Date(Date.UTC(2026, 11, 15));
    expect(tradeableFrom(new Date(Date.UTC(2026, 6, 20)), dec15)).toEqual(
      dec15,
    );
    expect(tradeableFrom(new Date(Date.UTC(2026, 10, 1)), dec15)).toEqual(
      new Date(Date.UTC(2027, 1, 1)),
    );
  });
});

describe('§5 groups that no longer fit after a signing', () => {
  const base: FundingPosition = {
    capRoom: 0,
    exceptions: { nonTaxpayerMle: 10_000_000, biAnnual: 5_000_000 },
    taxPayroll: 170_000_000,
    hardCap: null,
    firstApron: 190_000_000,
    secondApron: 200_000_000,
    openStandard: 3,
    openTwoWay: 1,
  };
  const hold = (
    offerId: number,
    groupId: number | null,
    funding: 'nonTaxpayerMle' | 'biAnnual' | 'minimum' | 'capSpace',
    year1: number,
  ) => ({
    offerId,
    leaguePlayerId: offerId,
    funding,
    groupId,
    year1,
    twoWay: false,
  });

  it('keeps everything that still fits', () => {
    expect(
      offersThatNoLongerFit({
        position: base,
        holds: [
          hold(1, 10, 'nonTaxpayerMle', 8_000_000),
          hold(2, 11, 'biAnnual', 4_000_000),
        ],
        groupPriority: new Map([
          [10, 1],
          [11, 2],
        ]),
      }),
    ).toEqual([]);
  });

  it('a new hard cap drops the lowest-priority group first', () => {
    // Hard cap at $185M: $170M + $8M fits, + $12M more doesn't.
    const ids = offersThatNoLongerFit({
      position: {
        ...base,
        hardCap: 185_000_000,
        exceptions: { nonTaxpayerMle: 20_000_000 },
      },
      holds: [
        hold(1, 10, 'nonTaxpayerMle', 8_000_000),
        hold(2, 10, 'nonTaxpayerMle', 6_000_000),
        hold(3, 11, 'nonTaxpayerMle', 12_000_000),
      ],
      groupPriority: new Map([
        [10, 1],
        [11, 2],
      ]),
    });
    expect(ids).toEqual([3]);
  });

  it('follows the owner order, not creation order', () => {
    const ids = offersThatNoLongerFit({
      position: {
        ...base,
        hardCap: 185_000_000,
        exceptions: { nonTaxpayerMle: 20_000_000 },
      },
      holds: [
        hold(1, 10, 'nonTaxpayerMle', 8_000_000),
        hold(3, 11, 'nonTaxpayerMle', 12_000_000),
      ],
      groupPriority: new Map([
        [10, 2],
        [11, 1],
      ]),
    });
    expect(ids).toEqual([1]);
  });

  it('a spent exception or a full roster releases its offers; minimum offers hold nothing', () => {
    expect(
      offersThatNoLongerFit({
        position: { ...base, exceptions: { nonTaxpayerMle: null } },
        holds: [
          hold(1, null, 'nonTaxpayerMle', 5_000_000),
          hold(2, null, 'minimum', 2_000_000),
        ],
        groupPriority: new Map(),
      }),
    ).toEqual([1]);
    expect(
      offersThatNoLongerFit({
        position: { ...base, openStandard: 0 },
        holds: [hold(2, null, 'minimum', 2_000_000)],
        groupPriority: new Map(),
      }),
    ).toEqual([2]);
  });
});

describe('V6 agent reply timing', () => {
  it('2–6 hours in the offseason, 1–2 hours in season', () => {
    for (let i = 0; i < 50; i += 1) {
      const off = replyDelayHours('seed', `k${i}`);
      const inn = replyDelayHours('seed', `k${i}`, true);
      expect(off).toBeGreaterThanOrEqual(2);
      expect(off).toBeLessThanOrEqual(6);
      expect(inn).toBeGreaterThanOrEqual(1);
      expect(inn).toBeLessThanOrEqual(2);
    }
  });
});

describe('V6 live range check uses only what the owner can see', () => {
  const offer = {
    salaries: [10_000_000, 10_000_000, 10_000_000],
    twoWay: false,
    hasPlayerOption: false,
    hasTeamOptionOrPartial: false,
    isHomeTeam: false,
  };
  const player = { yearsWanted: 4, wantsPlayerOption: true, isTop15: false };

  it('ignores the hidden contender bonus and motivation', () => {
    const seen = visibleOfferValue(offer, player);
    // 1 year short: -5% only.
    expect(seen.value).toBe(9_500_000);
    const full = offerValue(
      { ...offer, teamId: 1, tier: 'contender', burnedBridge: false },
      { ...player, motivation: 'wantsToWin', yearsWithTeam: 0 },
    );
    // The decision itself still counts the +10% contender bonus.
    expect(full.value).toBe(10_500_000);
  });

  it('counts the visible factors: option he wants and home team (+3%)', () => {
    const seen = visibleOfferValue(
      {
        ...offer,
        salaries: [10_000_000, 10_000_000, 10_000_000, 10_000_000],
        hasPlayerOption: true,
        isHomeTeam: true,
      },
      player,
    );
    // 4 years as wanted, +5% player option, +3% home team.
    expect(seen.value).toBe(10_800_000);
  });

  it('never gives a Loyal player his hidden larger home bonus', () => {
    const seen = visibleOfferValue({ ...offer, isHomeTeam: true }, player);
    expect(seen.adjustments.find((a) => a.label === 'Home team')?.pct).toBe(3);
  });
});

describe('V6 years of service worked out automatically', () => {
  it('counts from the draft year', () => {
    expect(
      autoYearsOfService({
        draftYear: 2019,
        firstSeason: 2019,
        currentSeason: 2026,
      }),
    ).toEqual({ years: 7, estimated: false });
    // A rookie drafted this June has none yet.
    expect(
      autoYearsOfService({
        draftYear: 2026,
        firstSeason: null,
        currentSeason: 2026,
      }),
    ).toEqual({ years: 0, estimated: false });
  });

  it('uses the first NBA season for an undrafted player, marked estimated', () => {
    expect(
      autoYearsOfService({
        draftYear: null,
        firstSeason: 2020,
        currentSeason: 2026,
      }),
    ).toEqual({ years: 6, estimated: true });
  });

  it('leaves a player with no data alone', () => {
    expect(
      autoYearsOfService({
        draftYear: null,
        firstSeason: null,
        currentSeason: 2026,
      }),
    ).toBeNull();
  });
});
