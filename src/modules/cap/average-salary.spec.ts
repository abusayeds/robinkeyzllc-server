import {
  averageSalaryFrom,
  projectEstimatedAverage,
  toNearestThousand,
} from './average-salary';

// The client's own worked examples from the V5 testing notes, page 7.
describe('Average Player Salary (V5)', () => {
  it("matches the NBA's 2026-27 example", () => {
    // 30 teams × 13.2 = 396; $5,745,960,000 ÷ 396 = $14,510,000;
    // × 104.5% = $15,162,950 → $15,163,000.
    const figures = averageSalaryFrom(5_745_960_000, 30, true);
    expect(figures.average).toBe(14_510_000);
    expect(figures.estimatedAverage).toBe(15_163_000);

    // What that sets for 2026-27.
    expect(Math.round(figures.estimatedAverage * 1.4)).toBe(21_228_200);
    expect(Math.round(figures.average * 1.05)).toBe(15_235_500);
  });

  it('matches the 20-team Avora league example', () => {
    // 20 × 13.2 = 264; $3,400,000,000 ÷ 264 = $12,878,788;
    // × 104.5% = $13,458,000 (rounded).
    const figures = averageSalaryFrom(3_400_000_000, 20, true);
    expect(figures.estimatedAverage).toBe(13_458_000);
    expect(Math.round(figures.estimatedAverage * 1.4)).toBe(18_841_200);
  });

  it("adds nothing in a league's first season", () => {
    const figures = averageSalaryFrom(3_400_000_000, 20, false);
    expect(figures.estimatedAverage).toBe(figures.average);
    expect(figures.average).toBe(toNearestThousand(3_400_000_000 / 264));
  });

  it('divides by teams × 13.2, never by players', () => {
    // 450 players at $5.745B would give ~$12.77M; the rule gives $14.51M.
    expect(averageSalaryFrom(5_745_960_000, 30, false).average).toBe(
      14_510_000,
    );
  });

  it('is zero for a league with no teams or no salaries', () => {
    expect(averageSalaryFrom(0, 20, true)).toEqual({
      average: 0,
      estimatedAverage: 0,
    });
    expect(averageSalaryFrom(1_000_000, 0, true)).toEqual({
      average: 0,
      estimatedAverage: 0,
    });
  });

  it('projects later seasons at 104.5% a year', () => {
    expect(projectEstimatedAverage(15_163_000, 0)).toBe(15_163_000);
    expect(projectEstimatedAverage(15_163_000, 1)).toBe(
      toNearestThousand(15_163_000 * 1.045),
    );
  });
});
