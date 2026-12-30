import { CapHoldRule } from '@prisma/client';
import {
  calculateCapHold,
  CapHoldContext,
  DEFAULT_CAP_HOLD_PERCENTS,
} from './cap-hold.rules';
import { projectedBirdYears } from './cap-hold.service';

/**
 * V7 items 11 and 12 — the client's Downtown Dynasty examples, read against
 * an average salary of $13,725,000.
 */
describe('V7 projected cap holds', () => {
  const context: CapHoldContext = {
    salaryCap: 164_961_000,
    leagueAverage: 13_725_000,
    percents: DEFAULT_CAP_HOLD_PERCENTS,
    minimumFor: (yos) => 1_272_870 + yos * 100_000,
    maxFor: () => 57_736_350,
  };
  const base = {
    isTwoWay: false,
    yearsOfService: 6,
    offRookieScale: false,
    offMinimum: false,
    declinedOptionAmount: null,
    qualifyingOffer: null,
  };

  it('counts the seasons he plays out before the hold', () => {
    // Ends this season: the rollover adds this season first.
    expect(projectedBirdYears(2, 2027, 2026)).toBe(3);
    // Ends next season: one more again.
    expect(projectedBirdYears(1, 2028, 2026)).toBe(3);
    // This season's own hold reads him as he is.
    expect(projectedBirdYears(3, 2026, 2026)).toBe(3);
    // A startup rookie with 3 seasons left (Cooper Flagg) reaches full Bird.
    expect(projectedBirdYears(0, 2029, 2026)).toBe(3);
  });

  it('Early Bird 130%: Buddy Hield', () => {
    const r = calculateCapHold(
      { ...base, birdYears: 2, previousSalary: 9_658_536 },
      context,
    );
    expect(r.rule).toBe(CapHoldRule.earlyBird);
    expect(r.amount).toBe(12_556_097);
  });

  it('Non-Bird 120%: Kentavious Caldwell-Pope', () => {
    const r = calculateCapHold(
      { ...base, birdYears: 1, previousSalary: 5_500_000 },
      context,
    );
    expect(r.amount).toBe(6_600_000);
  });

  it('Early Bird capped at his max: Anthony Davis', () => {
    const r = calculateCapHold(
      { ...base, birdYears: 2, previousSalary: 58_500_000 },
      context,
    );
    expect(r.amount).toBe(57_736_350);
  });

  it('rookie scale: the higher of the formula and the QO', () => {
    const harper = calculateCapHold(
      {
        ...base,
        birdYears: projectedBirdYears(1, 2029, 2026),
        offRookieScale: true,
        previousSalary: 14_319_220,
        qualifyingOffer: 18_686_572,
      },
      context,
    );
    expect(harper.amount).toBe(35_798_050);
    expect(harper.qualifyingOffer).toBe(18_686_572);

    const dybantsa = calculateCapHold(
      {
        ...base,
        birdYears: projectedBirdYears(0, 2030, 2026),
        offRookieScale: true,
        previousSalary: 12_902_078,
        qualifyingOffer: 16_927_481,
      },
      context,
    );
    expect(dybantsa.amount).toBe(38_706_234);
  });
});
