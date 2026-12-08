import { CapHoldLimit, CapHoldRule } from '@prisma/client';
import {
  calculateCapHold,
  CapHoldContext,
  CapHoldInput,
  DEFAULT_CAP_HOLD_PERCENTS,
  veteranQualifyingOffer,
} from './cap-hold.rules';

/**
 * V6 — the client's own examples (notes page 5): a league average salary of
 * $12,000,000 and a salary cap of $150,000,000. One test per row.
 */
const CAP = 150_000_000;

// The client's minimum salary scale, page 6.
const SCALE = [
  0.823, 1.325, 1.485, 1.538, 1.592, 1.725, 1.859, 1.992, 2.126, 2.136, 2.35,
];

const context: CapHoldContext = {
  salaryCap: CAP,
  leagueAverage: 12_000_000,
  percents: DEFAULT_CAP_HOLD_PERCENTS,
  minimumFor: (yos) =>
    Math.round((CAP * SCALE[Math.min(Math.max(yos, 0), 10)]) / 100),
  maxFor: (yos) => (CAP * (yos >= 10 ? 35 : yos >= 7 ? 30 : 25)) / 100,
};

const player = (overrides: Partial<CapHoldInput>): CapHoldInput => ({
  isTwoWay: false,
  birdYears: 3,
  yearsOfService: 5,
  previousSalary: 8_000_000,
  offRookieScale: false,
  offMinimum: false,
  declinedOptionAmount: null,
  qualifyingOffer: null,
  ...overrides,
});

describe('cap holds — the client examples (V6 page 5)', () => {
  it('Bird, veteran contract, 5 years of service: 190% of $8M = $15,200,000', () => {
    const hold = calculateCapHold(
      player({ birdYears: 3, yearsOfService: 5, previousSalary: 8_000_000 }),
      context,
    );
    expect(hold.amount).toBe(15_200_000);
    expect(hold.rule).toBe(CapHoldRule.bird);
    expect(hold.percent).toBe(190);
    expect(hold.basis).toBe('Bird · 190% of $8.0M');
  });

  it('Bird, veteran contract, 8 years of service: 150% of $40M limited to 30% of the cap = $45,000,000', () => {
    const hold = calculateCapHold(
      player({ birdYears: 4, yearsOfService: 8, previousSalary: 40_000_000 }),
      context,
    );
    expect(hold.amount).toBe(45_000_000);
    expect(hold.percent).toBe(150);
    expect(hold.limit).toBe(CapHoldLimit.maximum);
  });

  it('Early Bird: 130% of $5M = $6,500,000', () => {
    const hold = calculateCapHold(
      player({ birdYears: 2, yearsOfService: 3, previousSalary: 5_000_000 }),
      context,
    );
    expect(hold.amount).toBe(6_500_000);
    expect(hold.rule).toBe(CapHoldRule.earlyBird);
  });

  it('Restricted free agent, Bird, rookie scale, $4.5M QO: 300% of $3M = $9,000,000, higher than the QO', () => {
    const hold = calculateCapHold(
      player({
        birdYears: 4,
        yearsOfService: 4,
        previousSalary: 3_000_000,
        offRookieScale: true,
        qualifyingOffer: 4_500_000,
      }),
      context,
    );
    expect(hold.amount).toBe(9_000_000);
    expect(hold.rule).toBe(CapHoldRule.birdRookieScale);
    expect(hold.percent).toBe(300);
  });

  it('Rookie-scale player, team option declined: the $2,800,000 option amount', () => {
    const hold = calculateCapHold(
      player({
        birdYears: 3,
        yearsOfService: 3,
        previousSalary: 2_500_000,
        offRookieScale: true,
        declinedOptionAmount: 2_800_000,
      }),
      context,
    );
    expect(hold.amount).toBe(2_800_000);
    expect(hold.rule).toBe(CapHoldRule.declinedOption);
    expect(hold.reSignCeiling).toBe(2_800_000);
  });

  it('Non-Bird, minimum contract, 4 years of service: the two-year minimum, 1.485% of the cap = $2,227,500', () => {
    const hold = calculateCapHold(
      player({
        birdYears: 1,
        yearsOfService: 4,
        previousSalary: 2_388_000,
        offMinimum: true,
      }),
      context,
    );
    expect(hold.amount).toBe(2_227_500);
    expect(hold.rule).toBe(CapHoldRule.nonBirdMinimum);
  });

  it('Two-way player: no cap hold', () => {
    const hold = calculateCapHold(player({ isTwoWay: true }), context);
    expect(hold.amount).toBe(0);
    expect(hold.rule).toBeNull();
  });
});

describe('cap holds — the rest of the rules (V6 pages 3–4)', () => {
  it('Bird at or above the league average takes 150%', () => {
    const hold = calculateCapHold(
      player({ previousSalary: 12_000_000, yearsOfService: 10 }),
      context,
    );
    expect(hold.amount).toBe(18_000_000);
  });

  it('Bird off a rookie scale at or above the average takes 250%', () => {
    const hold = calculateCapHold(
      player({ previousSalary: 12_000_000, offRookieScale: true }),
      context,
    );
    expect(hold.amount).toBe(30_000_000);
  });

  it('Non-Bird takes 120%', () => {
    const hold = calculateCapHold(
      player({ birdYears: 0, previousSalary: 5_000_000 }),
      context,
    );
    expect(hold.amount).toBe(6_000_000);
    expect(hold.rule).toBe(CapHoldRule.nonBird);
  });

  it('Non-Bird off a minimum with one year of service gets the one-year minimum', () => {
    const hold = calculateCapHold(
      player({ birdYears: 1, yearsOfService: 1, offMinimum: true }),
      context,
    );
    expect(hold.amount).toBe(1_987_500); // 1.325% of $150M
  });

  it('A Bird player off a minimum contract still uses the formula', () => {
    const hold = calculateCapHold(
      player({
        birdYears: 3,
        yearsOfService: 6,
        previousSalary: 2_800_000,
        offMinimum: true,
      }),
      context,
    );
    expect(hold.rule).toBe(CapHoldRule.bird);
    expect(hold.amount).toBe(5_320_000);
  });

  it('A restricted free agent takes his qualifying offer when it is higher', () => {
    const hold = calculateCapHold(
      player({
        birdYears: 2,
        previousSalary: 4_000_000,
        qualifyingOffer: 6_000_000,
      }),
      context,
    );
    expect(hold.amount).toBe(6_000_000);
    expect(hold.rule).toBe(CapHoldRule.qualifyingOffer);
  });

  it('never goes under the two-year minimum with 2+ years of service', () => {
    const hold = calculateCapHold(
      player({ birdYears: 0, yearsOfService: 5, previousSalary: 1_000_000 }),
      context,
    );
    expect(hold.amount).toBe(2_227_500);
    expect(hold.limit).toBe(CapHoldLimit.minimum);
  });

  it('never goes under his own minimum with 0 years of service', () => {
    const hold = calculateCapHold(
      player({ birdYears: 0, yearsOfService: 0, previousSalary: 500_000 }),
      context,
    );
    expect(hold.amount).toBe(1_234_500); // 0.823% of $150M
  });

  it('is capped at 25% of the cap with 0–6 years and 35% with 10+', () => {
    expect(
      calculateCapHold(
        player({ yearsOfService: 6, previousSalary: 30_000_000 }),
        context,
      ).amount,
    ).toBe(37_500_000);
    expect(
      calculateCapHold(
        player({ yearsOfService: 12, previousSalary: 40_000_000 }),
        context,
      ).amount,
    ).toBe(52_500_000);
  });

  it('with no previous salary on file, falls back to the minimum', () => {
    const hold = calculateCapHold(
      player({ previousSalary: null, yearsOfService: 3 }),
      context,
    );
    expect(hold.rule).toBe(CapHoldRule.unknown);
    expect(hold.amount).toBe(2_227_500);
  });

  it('a bare QO is the greater of 125% and the minimum plus $200,000', () => {
    expect(veteranQualifyingOffer(4_000_000, 2_227_500, 125, 200_000)).toBe(
      5_000_000,
    );
    expect(veteranQualifyingOffer(1_000_000, 2_227_500, 125, 200_000)).toBe(
      2_427_500,
    );
  });
});
