import type { EffectiveCap } from './cap.service';
import {
  pillFromSalary,
  repeaterCharge,
  repeaterRestrictions,
  taxStanding,
  taxWindow,
  type TaxPill,
} from './tax-history.rules';

const cap = {
  isSet: true,
  salaryCap: 154_647_000,
  luxuryTax: 200_428_000,
  firstApron: 209_015_000,
  secondApron: 221_496_000,
} as EffectiveCap;

// The client's V5 Repeat Taxpayer rules and the two mockups.
describe('Repeat Taxpayer (V5)', () => {
  it('reads the current season and the three before it (V6)', () => {
    // 2026-27 shows 23-24 through 26-27.
    expect(taxWindow(2026)).toEqual([2023, 2024, 2025, 2026]);
  });

  // V6 (PDF page 24) — the client's example for 2026-27.
  it('is one from the league-year start when over in all 3 previous seasons', () => {
    // 26-27's pill is empty until the trade deadline.
    expect(
      taxStanding(['overTax', 'overTax', 'overTax', null]).isRepeater,
    ).toBe(true);
  });

  it('becomes one at the deadline when over in 2 of 3 and over that day', () => {
    const before = taxStanding(['under', 'overTax', 'overTax', null]);
    expect(before).toEqual({
      overCount: 2,
      isRepeater: false,
      oneSeasonAway: true,
    });
    expect(
      taxStanding(['under', 'overTax', 'overTax', 'overTax']).isRepeater,
    ).toBe(true);
    // Under by the deadline: 26-27 counts as Under and it is not one.
    expect(
      taxStanding(['under', 'overTax', 'overTax', 'under']).isRepeater,
    ).toBe(false);
  });

  it('is a Repeat Taxpayer at 3 of 4 (Boston in the mockup)', () => {
    const pills: TaxPill[] = ['overTax', 'overTax', 'under', 'overTax'];
    expect(taxStanding(pills)).toEqual({
      overCount: 3,
      isRepeater: true,
      oneSeasonAway: false,
    });
  });

  it('counts Over 2nd Apron as over the tax (Denver)', () => {
    const pills: TaxPill[] = [
      'overSecondApron',
      'overTax',
      'overSecondApron',
      'overSecondApron',
    ];
    expect(taxStanding(pills).isRepeater).toBe(true);
  });

  it('warns a team one season away (Toronto)', () => {
    const pills: TaxPill[] = ['under', 'overTax', 'under', 'overTax'];
    expect(taxStanding(pills)).toEqual({
      overCount: 2,
      isRepeater: false,
      oneSeasonAway: true,
    });
  });

  it('does not warn when the oldest over season is about to drop off', () => {
    // Next year's window would be under, under, over, (this season): only 2.
    const pills: TaxPill[] = ['overTax', 'under', 'under', 'overTax'];
    expect(taxStanding(pills).oneSeasonAway).toBe(false);
  });

  it('treats a missing pill as not over (a startup league)', () => {
    expect(taxStanding([null, null, null, null])).toEqual({
      overCount: 0,
      isRepeater: false,
      oneSeasonAway: false,
    });
  });

  it('follows the example: two Under seasons end repeater status', () => {
    // A repeater gets under at the 26-27 and 27-28 deadlines, so from 28-29
    // its window holds 2 Under seasons and it is no longer a repeater.
    const pills: TaxPill[] = ['overTax', 'overTax', 'under', 'under'];
    expect(taxStanding(pills).isRepeater).toBe(false);
  });

  it('places a payroll exactly at a line under it (Rule 3.3)', () => {
    expect(pillFromSalary(cap.luxuryTax, cap)).toBe('under');
    expect(pillFromSalary(cap.luxuryTax + 1, cap)).toBe('overTax');
    expect(pillFromSalary(cap.secondApron + 1, cap)).toBe('overSecondApron');
  });

  it('charges 50% of the amount over the second apron, no ceiling', () => {
    const prior: TaxPill[] = [
      'overSecondApron',
      'under',
      'overSecondApron',
      'overTax',
    ];
    // "A team $6M over takes $3M."
    expect(repeaterCharge(cap.secondApron + 6_000_000, cap, prior)).toBe(
      3_000_000,
    );
  });

  it('charges nothing with fewer than 2 prior second-apron seasons', () => {
    const prior: TaxPill[] = ['overSecondApron', 'overTax', 'overTax', 'under'];
    expect(repeaterCharge(cap.secondApron + 6_000_000, cap, prior)).toBe(0);
  });

  it('charges nothing when under the second apron on Tax Day', () => {
    const prior: TaxPill[] = Array<TaxPill>(4).fill('overSecondApron');
    expect(repeaterCharge(cap.secondApron, cap, prior)).toBe(0);
  });

  it('lifts restrictions as soon as the team is under the tax line', () => {
    expect(repeaterRestrictions(true, cap.luxuryTax, cap).active).toBe(false);
    const over = repeaterRestrictions(true, cap.luxuryTax + 3_852_402, cap);
    expect(over.active).toBe(true);
    expect(over.overBy).toBe(3_852_402);
    expect(repeaterRestrictions(false, cap.secondApron + 1, cap).active).toBe(
      false,
    );
  });
});
