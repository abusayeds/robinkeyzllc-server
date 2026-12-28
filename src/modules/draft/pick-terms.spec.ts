import {
  describeProtection,
  protectionLevels,
  resolveDraft,
  type ResolvePick,
} from './pick-terms';

const settings = {
  lotteryTeams: null,
  blockBottomLotteryProtections: true,
  maxPickProtection: null,
};

describe('protectionLevels (PDF page 17)', () => {
  it.each([
    [30, 16, { from: 12, to: 15 }, 15],
    [20, 10, { from: 8, to: 9 }, 10],
    [12, 6, null, 6],
    [6, 0, null, 3],
  ])('%i teams', (teams, lottery, blocked, max) => {
    const levels = protectionLevels(teams, settings);
    expect(levels.lottery).toBe(lottery);
    expect(levels.blocked).toEqual(blocked);
    expect(levels.max).toBe(max);
    const tops = levels.levels.map((one) => one.topN);
    if (lottery) expect(levels.levels[0].label).toBe('Lottery protected');
    else
      expect(
        levels.levels.some((one) => one.label === 'Lottery protected'),
      ).toBe(false);
    if (blocked) {
      for (let n = blocked.from; n <= blocked.to; n += 1)
        expect(tops).not.toContain(n);
    }
    expect(Math.max(...tops.filter((n) => n !== lottery))).toBeLessThanOrEqual(
      max,
    );
    expect(levels.secondRound).toHaveLength(teams - 1);
  });

  it('30 teams: top-11 is the heaviest listed below the lottery', () => {
    const tops = protectionLevels(30, settings).levels.map((one) => one.topN);
    expect(tops.slice(0, 3)).toEqual([16, 11, 10]);
  });
});

const BOS = 1;
const DEN = 2;
const MIA = 3;
const names: Record<number, string> = { 1: 'Boston', 2: 'Denver', 3: 'Miami' };

const pick = (over: Partial<ResolvePick> & { id: number }): ResolvePick => ({
  seasonStartYear: 2027,
  round: 1,
  originalTeamId: BOS,
  currentTeamId: BOS,
  protectedTopN: null,
  protectionOutcome: null,
  protectionFinalYear: null,
  rolloverTopN: null,
  conveysAfterPickId: null,
  protectionSteps: null,
  secondRounds: null,
  keptByTeamId: null,
  owedToTeamId: null,
  usedAt: null,
  ...over,
});

const slots = (order: [number, number][]) =>
  order.map(([pickId, teamId], index) => ({
    round: 1,
    pickInRound: index + 1,
    teamId,
    draftPickId: pickId,
  }));

describe('resolveDraft', () => {
  const city = (id: number) => names[id];

  it('protection holds and changes each year: rolls to the next year', () => {
    const picks = [
      pick({
        id: 10,
        currentTeamId: DEN,
        protectedTopN: 10,
        protectionOutcome: 'changesEachYear',
        protectionSteps: { steps: [{ year: 2028, topN: 8 }], then: 'convert' },
        secondRounds: [{ year: 2029, pickId: 30, topN: null }],
        keptByTeamId: BOS,
        owedToTeamId: DEN,
      }),
      pick({ id: 11, seasonStartYear: 2028 }),
      pick({ id: 20, originalTeamId: DEN, currentTeamId: DEN }),
    ];
    const out = resolveDraft({
      year: 2027,
      slots: slots([
        [20, DEN],
        [10, DEN],
      ]),
      picks,
      swaps: [],
      choices: [],
      lottery: 0,
      city,
    });
    expect(out.slots[1].teamId).toBe(BOS);
    const next = out.changes.find((one) => one.id === 11)!;
    expect(next).toMatchObject({
      currentTeamId: DEN,
      protectedTopN: 8,
      keptByTeamId: BOS,
      protectionOutcome: 'changesEachYear',
    });
    expect(out.results[0]).toMatchObject({
      status: 'rolledOver',
      nextPickId: 11,
    });
    expect(out.results[0].message).toBe(
      '2027 pick landed #2 (top-2 protected), so it rolled over. Now top-8 protected in 2028.'.replace(
        'top-2',
        'top-10',
      ),
    );
  });

  it('swap: Denver swaps when Boston lands better; protection blocks it', () => {
    const picks = [
      pick({ id: 1 }),
      pick({ id: 2, originalTeamId: DEN, currentTeamId: DEN }),
    ];
    const swap = {
      id: 5,
      round: 1,
      givingPickId: 1,
      holderPickId: 2,
      protectionTopN: null,
    };
    const swapped = resolveDraft({
      year: 2027,
      slots: slots([
        [1, BOS],
        [2, DEN],
      ]),
      picks,
      swaps: [swap],
      choices: [],
      lottery: 0,
      city,
    });
    expect(swapped.slots.map((slot) => slot.teamId)).toEqual([DEN, BOS]);
    expect(swapped.swapStatus[0].status).toBe('swapped');

    const blocked = resolveDraft({
      year: 2027,
      slots: slots([
        [1, BOS],
        [2, DEN],
      ]),
      picks,
      swaps: [{ ...swap, protectionTopN: 1 }],
      choices: [],
      lottery: 0,
      city,
    });
    expect(blocked.swapStatus[0].status).toBe('notUsed');
  });

  it('worse of two: Denver gets the later pick, Boston keeps the other', () => {
    const picks = [pick({ id: 1 }), pick({ id: 3, originalTeamId: MIA })];
    const out = resolveDraft({
      year: 2027,
      slots: slots([
        [1, BOS],
        [3, BOS],
      ]),
      picks,
      swaps: [],
      choices: [
        {
          id: 9,
          round: 1,
          mode: 'worse',
          pickIds: [1, 3],
          fromTeamId: BOS,
          toTeamId: DEN,
        },
      ],
      lottery: 0,
      city,
    });
    expect(out.slots.map((slot) => slot.teamId)).toEqual([BOS, DEN]);
    expect(out.choiceStatus[0].result).toBe(
      "Boston's pick landed #1, Miami's pick landed #2. Denver gets #2, Boston keeps #1.",
    );
  });
});

describe('describeProtection', () => {
  const ctx = {
    lottery: 16,
    keeperCity: 'Boston',
    second: (id: number) => ({ year: id, city: 'Boston' }),
  };
  it('changes each year, then converts', () => {
    expect(
      describeProtection(
        {
          seasonStartYear: 2027,
          round: 1,
          protectedTopN: 10,
          protectionOutcome: 'changesEachYear',
          protectionFinalYear: null,
          protectionSteps: {
            steps: [{ year: 2028, topN: 8 }],
            then: 'convert',
          },
          secondRounds: [
            { year: 2029, pickId: 2029, topN: null },
            { year: 2030, pickId: 2030, topN: null },
          ],
        },
        ctx,
      ),
    ).toBe(
      "Top-10 protected in 2027, top-8 in 2028. Then converts to Boston's 2029 and 2030 2nds.",
    );
  });
});
