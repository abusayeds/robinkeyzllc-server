import { DpeStatus } from '@prisma/client';
import {
  dpeAmount,
  dpeRequestState,
  dpeSigningProblem,
  isOut,
  repeatRequestProblem,
} from './dpe.rules';

const day = (s: string) => new Date(`${s}T00:00:00.000Z`);

describe('Disabled Player Exception rules', () => {
  it('is 50% of his salary when that is below the Non-Taxpayer MLE', () => {
    expect(dpeAmount(20_000_000, 14_104_000)).toBe(10_000_000);
  });

  it('is capped at the Non-Taxpayer MLE', () => {
    expect(dpeAmount(40_000_000, 14_104_000)).toBe(14_104_000);
  });

  it('reads "Out" and "Out For Season" as out, not Day-To-Day', () => {
    expect(isOut('Out')).toBe(true);
    expect(isOut('Out For Season')).toBe(true);
    expect(isOut('Day-To-Day')).toBe(false);
    expect(isOut(null)).toBe(false);
  });

  const base = {
    onStandardContract: true,
    isTwoWay: false,
    injuryStatus: 'Out',
    requests: [],
    windowOpen: true,
    deadlineLabel: 'Jan 15',
  };

  it('shows for an injured player on a standard contract', () => {
    expect(dpeRequestState(base).state).toBe('shown');
  });

  it('is hidden for two-way players', () => {
    expect(dpeRequestState({ ...base, isTwoWay: true }).state).toBe('hidden');
  });

  it('is hidden for a healthy player', () => {
    expect(dpeRequestState({ ...base, injuryStatus: null }).state).toBe(
      'hidden',
    );
  });

  it('is greyed out after the deadline', () => {
    expect(dpeRequestState({ ...base, windowOpen: false })).toEqual({
      state: 'disabled',
      reason: 'Applications closed on Jan 15',
    });
  });

  it('is greyed out while a request is pending', () => {
    expect(
      dpeRequestState({
        ...base,
        requests: [
          { status: DpeStatus.pending, injuryDate: day('2026-12-01') },
        ],
      }),
    ).toEqual({ state: 'disabled', reason: 'Request pending' });
  });

  it('is hidden once granted', () => {
    expect(
      dpeRequestState({
        ...base,
        requests: [
          { status: DpeStatus.approved, injuryDate: day('2026-12-01') },
        ],
      }).state,
    ).toBe('hidden');
  });

  it('allows a new request after a denial only for a later injury', () => {
    const denied = [
      { status: DpeStatus.denied, injuryDate: day('2026-12-01') },
    ];
    expect(repeatRequestProblem(day('2026-12-01'), denied)).toMatch(
      /new injury/,
    );
    expect(repeatRequestProblem(day('2026-11-20'), denied)).toMatch(
      /new injury/,
    );
    expect(repeatRequestProblem(day('2027-01-02'), denied)).toBeNull();
  });

  it('signs one year only, within the amount, before it expires, once', () => {
    const dpe = {
      amount: 5_000_000,
      expiresAt: day('2027-03-10'),
      usedAt: null,
    };
    const now = day('2027-02-01');
    expect(
      dpeSigningProblem(dpe, { years: 1, firstYearSalary: 5_000_000 }, now),
    ).toBeNull();
    expect(
      dpeSigningProblem(dpe, { years: 2, firstYearSalary: 1_000_000 }, now),
    ).toMatch(/one-year/);
    expect(
      dpeSigningProblem(dpe, { years: 1, firstYearSalary: 5_000_001 }, now),
    ).toMatch(/more than/);
    expect(
      dpeSigningProblem(
        dpe,
        { years: 1, firstYearSalary: 1 },
        day('2027-03-11'),
      ),
    ).toMatch(/expired/);
    expect(
      dpeSigningProblem(
        { ...dpe, usedAt: now },
        { years: 1, firstYearSalary: 1 },
        now,
      ),
    ).toMatch(/used/);
  });
});
