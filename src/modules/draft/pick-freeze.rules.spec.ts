import { taxStanding, type TaxPill } from '../cap/tax-history.rules';
import {
  freezeFor,
  pickToFreeze,
  secondApronClock,
  unfreezeText,
} from './pick-freeze.rules';

// V6 5.5 (PDF pages 26-27) — frozen first-round picks.
const history =
  (pills: Record<number, TaxPill>) =>
  (season: number): TaxPill | null =>
    pills[season] ?? null;

describe('freezeFor', () => {
  it('freezes for a season over the second apron, even a single one', () => {
    expect(freezeFor('overSecondApron', false)).toBe('secondApron');
  });

  it('freezes a Repeat Taxpayer over the tax line', () => {
    expect(freezeFor('overTax', true)).toBe('repeatTaxpayer');
    expect(freezeFor('overTax', false)).toBeNull();
    expect(freezeFor('under', true)).toBeNull();
  });

  it('counts both in one season as one second-apron freeze', () => {
    expect(freezeFor('overSecondApron', true)).toBe('secondApron');
  });
});

describe('pickToFreeze', () => {
  const pick = (id: number, year: number, extra = {}) => ({
    id,
    round: 1,
    seasonStartYear: year,
    frozenInSeason: null as number | null,
    usedAt: null as Date | null,
    ...extra,
  });

  it('takes the furthest-out first the team still owns', () => {
    expect(
      pickToFreeze([pick(1, 2027), pick(2, 2032), pick(3, 2030)])?.id,
    ).toBe(2);
  });

  it('skips one already frozen, a second-rounder and a used pick', () => {
    expect(
      pickToFreeze([
        pick(1, 2027),
        pick(2, 2032, { frozenInSeason: 2025 }),
        pick(3, 2033, { round: 2 }),
        pick(4, 2031, { usedAt: new Date() }),
        pick(5, 2030),
      ])?.id,
    ).toBe(5);
  });
});

describe('secondApronClock', () => {
  it('unfreezes after finishing under in 3 of the next 4 seasons', () => {
    const clock = secondApronClock(
      2023,
      history({ 2024: 'under', 2025: 'overTax', 2026: 'under' }),
    );
    expect(clock).toMatchObject({ under: 3, unfreeze: true, moveToEnd: false });
  });

  it('moves it to the end of the round when over in 2 of the next 4', () => {
    const clock = secondApronClock(
      2023,
      history({
        2024: 'overSecondApron',
        2025: 'under',
        2026: 'overSecondApron',
      }),
    );
    expect(clock).toMatchObject({ over: 2, unfreeze: false, moveToEnd: true });
  });

  // V8 item 13 — the commissioner dialog's wording, everywhere.
  it('describes what is left, as the commissioner dialog writes it', () => {
    const pillOf = history({ 2024: 'under' });
    expect(unfreezeText('secondApron', 2023, pillOf, false)).toBe(
      'Unfreezes if under the 2nd apron in 3 of 2024-25 to 2027-28. So far: 1 of 1 counted.',
    );
    expect(unfreezeText('repeatTaxpayer', 2025, pillOf, false)).toBe(
      'Stays frozen until the team’s Repeat Taxpayer status resets.',
    );
    expect(
      unfreezeText(
        'secondApron',
        2023,
        history({ 2024: 'overSecondApron', 2025: 'overSecondApron' }),
        false,
      ),
    ).toBe(
      'Frozen for good: over the 2nd apron in 2 of the 4 seasons after the freeze. Move to end of round.',
    );
  });
});

describe("the PDF's Boston example", () => {
  // Three seasons ago (23-24) over the second apron: a second-apron freeze.
  // Since then under the apron but over the tax as a Repeat Taxpayer, which
  // froze another pick. This season (26-27) under the tax by the deadline.
  const pills = history({
    2021: 'overTax',
    2022: 'overTax',
    2023: 'overSecondApron',
    2024: 'overTax',
    2025: 'overTax',
    2026: 'under',
  });

  it('unfreezes the second-apron pick at the 26-27 deadline', () => {
    expect(secondApronClock(2023, pills).unfreeze).toBe(true);
  });

  it('keeps the Repeat Taxpayer pick: still over in 3 of the last 4', () => {
    const window = [2023, 2024, 2025, 2026].map(pills);
    expect(taxStanding(window).isRepeater).toBe(true);
  });

  it('lifts it at the next deadline if under the tax again', () => {
    const next = history({
      2024: 'overTax',
      2025: 'overTax',
      2026: 'under',
      2027: 'under',
    });
    expect(taxStanding([2024, 2025, 2026, 2027].map(next)).isRepeater).toBe(
      false,
    );
  });
});
