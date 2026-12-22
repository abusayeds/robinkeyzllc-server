import { protectionLabel, untradeableReason } from './draft.rules';
import {
  StepienPick,
  conditionalBase,
  firstlessYears,
  stepienBlocks,
  stepienMessage,
  stepienYears,
} from './stepien.rules';

const BOS = 1;
const NYK = 2;
const YEARS = [2027, 2028, 2029, 2030, 2031, 2032, 2033];

/** Every team's first in every draft, each held by the team it was born to. */
function league(): StepienPick[] {
  let id = 0;
  return [BOS, NYK].flatMap((team) =>
    YEARS.map((year) => ({
      id: (id += 1),
      seasonStartYear: year,
      round: 1,
      originalTeamId: team,
      currentTeamId: team,
      protectedTopN: null,
      protectionOutcome: null,
      protectionFinalYear: null,
      conveysAfterPickId: null,
      usedAt: null,
    })),
  );
}

const find = (picks: StepienPick[], team: number, year: number) =>
  picks.find((p) => p.originalTeamId === team && p.seasonStartYear === year)!;

/** The picks after one of them moves (with whatever terms it carries now). */
function move(
  picks: StepienPick[],
  team: number,
  year: number,
  to: number,
  terms: Partial<StepienPick> = {},
): StepienPick[] {
  const target = find(picks, team, year);
  return picks.map((p) =>
    p.id === target.id ? { ...p, currentTeamId: to, ...terms } : p,
  );
}

describe('Stepien rule (V6 6.2)', () => {
  it('future drafts are the trading window, without drafts already held', () => {
    const picks = league();
    expect(stepienYears(picks, 2027, 7)).toEqual(YEARS);
    const held = picks.map((p) =>
      p.seasonStartYear === 2027 ? { ...p, usedAt: new Date() } : p,
    );
    expect(stepienYears(held, 2027, 7)).toEqual(YEARS.slice(1));
  });

  describe('the PDF example: Boston traded its 2028 first unprotected', () => {
    const before = move(league(), BOS, 2028, NYK);

    it('cannot trade its 2027 or its 2029 first', () => {
      for (const year of [2027, 2029]) {
        const blocks = stepienBlocks(
          before,
          move(before, BOS, year, NYK),
          [BOS, NYK],
          YEARS,
        );
        expect(blocks).toHaveLength(1);
        expect(blocks[0].teamId).toBe(BOS);
        expect(blocks[0].pickYear).toBe(year);
      }
    });

    it('names the team and the drafts, and suggests the fix', () => {
      const [block] = stepienBlocks(
        before,
        move(before, BOS, 2029, NYK),
        [BOS, NYK],
        YEARS,
      );
      expect(stepienMessage(block, 'Boston')).toBe(
        "Boston can't trade its 2029 first: it would have no first-round pick in 2028 or 2029 (Stepien rule). Include another team's first in one of those drafts.",
      );
    });

    it('can, if it gets another team’s 2029 first in the same trade', () => {
      let after = move(before, BOS, 2029, NYK);
      after = move(after, NYK, 2029, BOS);
      expect(stepienBlocks(before, after, [BOS, NYK], YEARS)).toEqual([]);
    });

    it('can, if it already holds another team’s 2029 first', () => {
      const holding = move(before, NYK, 2029, BOS);
      expect(
        stepienBlocks(
          holding,
          move(holding, BOS, 2029, NYK),
          [BOS, NYK],
          YEARS,
        ),
      ).toEqual([]);
    });

    it('a protected first it acquired does not count', () => {
      const holding = move(before, NYK, 2029, BOS, { protectedTopN: 5 });
      expect(
        stepienBlocks(
          holding,
          move(holding, BOS, 2029, NYK),
          [BOS, NYK],
          YEARS,
        ),
      ).toHaveLength(1);
    });

    it('its 2030 first is free to trade', () => {
      expect(
        stepienBlocks(before, move(before, BOS, 2030, NYK), [BOS], YEARS),
      ).toEqual([]);
    });
  });

  describe('the PDF example with the 2028 pick top-5 protected', () => {
    const before = move(league(), BOS, 2028, NYK, {
      protectedTopN: 5,
      protectionOutcome: 'end',
    });

    it('still cannot trade its 2027 or 2029 first unconditionally', () => {
      for (const year of [2027, 2029]) {
        expect(
          stepienBlocks(before, move(before, BOS, year, NYK), [BOS], YEARS),
        ).toHaveLength(1);
      }
    });

    it('suggests the conditional pick for the 2029 first', () => {
      const [block] = stepienBlocks(
        before,
        move(before, BOS, 2029, NYK),
        [BOS],
        YEARS,
      );
      expect(block.conditionalFits).toBe(true);
      expect(stepienMessage(block, 'Boston')).toContain(
        'Make it a conditional pick ("Conveys the year after the 2028 1st conveys")',
      );
    });

    it('can trade the 2029 first as a conditional pick', () => {
      const base = find(before, BOS, 2028);
      expect(conditionalBase(find(before, BOS, 2029), before)?.id).toBe(
        base.id,
      );
      const after = move(before, BOS, 2029, NYK, {
        conveysAfterPickId: base.id,
      });
      expect(stepienBlocks(before, after, [BOS, NYK], YEARS)).toEqual([]);
    });

    it('no conditional pick fits without a protected first the year before', () => {
      expect(conditionalBase(find(before, BOS, 2031), before)).toBeNull();
    });
  });

  it('every draft a protected pick it owes could roll into counts as no first', () => {
    const picks = move(league(), BOS, 2028, NYK, {
      protectedTopN: 5,
      protectionOutcome: 'rollover',
      protectionFinalYear: 2030,
    });
    expect([...firstlessYears(picks, BOS, YEARS)]).toEqual([2028, 2029, 2030]);
  });

  it('trading the first in the last tradeable year never breaks the rule because of the next', () => {
    // 2034 cannot be traded, so Boston has its own first there.
    const before = league();
    expect(
      stepienBlocks(before, move(before, BOS, 2033, NYK), [BOS], YEARS),
    ).toEqual([]);
    // But 2032 and 2033 together still leave two drafts in a row.
    expect(
      stepienBlocks(
        before,
        move(move(before, BOS, 2032, NYK), BOS, 2033, NYK),
        [BOS],
        YEARS,
      ),
    ).toHaveLength(1);
  });

  it('a gap already there (imported ownership) is not blocked after the fact', () => {
    let imported = move(league(), BOS, 2028, NYK);
    imported = move(imported, BOS, 2029, NYK);
    expect(
      stepienBlocks(imported, move(imported, BOS, 2031, NYK), [BOS], YEARS),
    ).toEqual([]);
  });

  it('second-round picks are never limited', () => {
    const picks = league().map((p) => ({ ...p, round: 2 }));
    const firsts = league();
    const all = [...firsts, ...picks.map((p) => ({ ...p, id: p.id + 100 }))];
    const after = all.map((p) =>
      p.round === 2 && p.originalTeamId === BOS
        ? { ...p, currentTeamId: NYK }
        : p,
    );
    expect(stepienBlocks(all, after, [BOS], YEARS)).toEqual([]);
  });

  it('the Draft Picks page marks a first that cannot be traded on its own', () => {
    const picks = move(league(), BOS, 2028, NYK).map((p) => ({
      ...p,
      frozenInSeason: null,
    }));
    const options = {
      currentSeasonStartYear: 2027,
      windowDrafts: 7,
      allowDraftPickTrading: true,
    };
    expect(
      untradeableReason(find(picks, BOS, 2029) as never, picks, options),
    ).toBe('backToBack');
    expect(
      untradeableReason(find(picks, BOS, 2030) as never, picks, options),
    ).toBeNull();
  });
});

describe('protection labels (V6 6.1)', () => {
  it('rolls over with the same or a different protection', () => {
    expect(protectionLabel(5, 'rollover', 2029)).toBe(
      'Top-5 protected, rolls over to the next draft, unprotected in 2029',
    );
    expect(protectionLabel(5, 'rollover', 2029, { rolloverTopN: 3 })).toBe(
      'Top-5 protected, rolls over top-3 protected to the next draft, unprotected in 2029',
    );
  });

  it('converts to one or more second-round picks, or is extinguished', () => {
    expect(protectionLabel(10, 'convert', null)).toBe(
      'Top-10 protected, converts to a second-round pick',
    );
    expect(
      protectionLabel(10, 'convert', null, { convertSecondRounds: 2 }),
    ).toBe('Top-10 protected, converts to 2 second-round picks');
    expect(protectionLabel(14, 'end', null)).toBe(
      "Lottery protected, extinguished if it doesn't convey",
    );
  });

  it('names the pick a conditional pick waits on', () => {
    expect(protectionLabel(null, null, null, { conveysAfterYear: 2028 })).toBe(
      'Conveys the year after the 2028 1st conveys',
    );
  });
});

describe('one message per first (V6 6.2)', () => {
  it('names every pair of drafts the one pick leaves empty', () => {
    // 2030 owed under protection, 2031 traded with a rollover into 2032.
    let before = league();
    before = move(before, BOS, 2030, NYK, {
      protectedTopN: 5,
      protectionOutcome: 'end',
    });
    const after = move(before, BOS, 2031, NYK, {
      protectedTopN: 3,
      protectionOutcome: 'rollover',
      protectionFinalYear: 2032,
    });
    const blocks = stepienBlocks(before, after, [BOS], YEARS);
    expect(blocks).toHaveLength(1);
    expect(stepienMessage(blocks[0], 'Boston')).toBe(
      'Boston can\'t trade its 2031 first: it would have no first-round pick in 2030 or 2031, or in 2031 or 2032 (Stepien rule). Make it a conditional pick ("Conveys the year after the 2030 1st conveys"), or include another team\'s first in one of those drafts.',
    );
  });
});
