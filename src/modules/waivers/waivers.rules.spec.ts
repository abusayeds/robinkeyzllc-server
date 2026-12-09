import { SignedVia, WaiverPriorityMode } from '@prisma/client';
import {
  ceilingBought,
  checkClaim,
  claimIsLegal,
  priorityOrder,
  type ClaimInput,
  type ClaimTeam,
} from './waivers.rules';

const M = 1_000_000;

const team = (over: Partial<ClaimTeam> = {}): ClaimTeam => ({
  capIsSet: true,
  salaryCap: 150 * M,
  committed: 130 * M,
  capHolds: 0,
  firstApron: 195 * M,
  secondApron: 207 * M,
  minimumSalary: 1.2 * M,
  rosterCount: 13,
  maxRosterSize: 15,
  twoWayCount: 1,
  maxTwoWay: 3,
  exceptions: [
    {
      key: 'nonTaxpayerMle',
      label: 'Non-Taxpayer MLE',
      amount: 14 * M,
      available: true,
    },
    {
      key: 'taxpayerMle',
      label: 'Taxpayer MLE',
      amount: 5 * M,
      available: false,
    },
    {
      key: 'biAnnual',
      label: 'Bi-Annual Exception',
      amount: 5 * M,
      available: true,
    },
    {
      key: 'roomException',
      label: 'Room Exception',
      amount: 8 * M,
      available: false,
    },
  ],
  hardCap: null,
  dpeProblem: null,
  ...over,
});

const claim = (over: Partial<ClaimInput> = {}): ClaimInput => ({
  route: SignedVia.capSpace,
  salary: 10 * M,
  yearsLeft: 2,
  isTwoWay: false,
  ownTeam: false,
  ...over,
});

const failed = (checks: ReturnType<typeof checkClaim>) =>
  checks.filter((c) => !c.pass).map((c) => c.label);

describe('waiver priority (Rule 2.8)', () => {
  const standings = [1, 2, 3, 4]; // best first

  it('reverse standings puts the worst record first', () => {
    expect(
      priorityOrder(WaiverPriorityMode.reverseStandings, [], standings),
    ).toEqual([4, 3, 2, 1]);
  });

  it('custom order is used as set, with unlisted teams after it by reverse standings', () => {
    expect(priorityOrder(WaiverPriorityMode.custom, [2, 1], standings)).toEqual(
      [2, 1, 4, 3],
    );
  });

  it('custom order ignores unknown and repeated team ids', () => {
    expect(
      priorityOrder(WaiverPriorityMode.custom, [9, 3, 3], standings),
    ).toEqual([3, 4, 2, 1]);
  });

  it('custom mode with no order falls back to reverse standings', () => {
    expect(priorityOrder(WaiverPriorityMode.custom, [], standings)).toEqual([
      4, 3, 2, 1,
    ]);
  });
});

describe('claim checks (Rule 10.13)', () => {
  it('a team with enough cap room can claim', () => {
    const checks = checkClaim(claim(), team());
    expect(claimIsLegal(checks)).toBe(true);
  });

  it('cap room short of his salary fails', () => {
    const checks = checkClaim(claim({ salary: 25 * M }), team());
    expect(failed(checks)).toEqual(['Fits under the cap']);
  });

  it('a minimum salary can be claimed over the cap', () => {
    const checks = checkClaim(
      claim({ salary: 1.1 * M }),
      team({ committed: 170 * M }),
    );
    expect(claimIsLegal(checks)).toBe(true);
  });

  it('the waiving team cannot claim its own player', () => {
    expect(failed(checkClaim(claim({ ownTeam: true }), team()))).toContain(
      'Not the team that waived him',
    );
  });

  it('a full roster cannot claim', () => {
    expect(failed(checkClaim(claim(), team({ rosterCount: 15 })))).toContain(
      'Roster spot available',
    );
  });

  it('an exception claim must be available and cover his salary', () => {
    const over = team({ committed: 170 * M });
    expect(
      claimIsLegal(
        checkClaim(claim({ route: SignedVia.nonTaxpayerMle }), over),
      ),
    ).toBe(true);
    expect(
      failed(
        checkClaim(
          claim({ route: SignedVia.nonTaxpayerMle, salary: 15 * M }),
          over,
        ),
      ),
    ).toEqual(['Salary fits the Non-Taxpayer MLE']);
    expect(
      failed(
        checkClaim(
          claim({ route: SignedVia.taxpayerMle, salary: 4 * M }),
          over,
        ),
      ),
    ).toEqual(['Taxpayer MLE is available']);
  });

  it('claiming with the Non-Taxpayer MLE hard-caps at the First Apron (Rule 4.2)', () => {
    expect(ceilingBought(SignedVia.nonTaxpayerMle, team())?.amount).toBe(
      195 * M,
    );
    expect(ceilingBought(SignedVia.biAnnualException, team())?.amount).toBe(
      195 * M,
    );
    expect(ceilingBought(SignedVia.taxpayerMle, team())?.amount).toBe(207 * M);
    expect(ceilingBought(SignedVia.capSpace, team())).toBeNull();

    const nearApron = team({ committed: 190 * M });
    expect(
      failed(checkClaim(claim({ route: SignedVia.nonTaxpayerMle }), nearApron)),
    ).toEqual(['Stays under the First Apron hard cap']);
  });

  it('an existing hard cap blocks a claim that crosses it (Rule 4.3)', () => {
    const capped = team({
      committed: 140 * M,
      hardCap: { amount: 145 * M, label: 'First Apron hard cap' },
    });
    expect(failed(checkClaim(claim({ salary: 1.1 * M }), capped))).toEqual([]);
    expect(failed(checkClaim(claim({ salary: 9 * M }), capped))).toEqual([
      'Stays under the First Apron hard cap',
    ]);
  });

  it('a Disabled Player Exception only claims a final-year player (Rule 9.10)', () => {
    expect(
      claimIsLegal(
        checkClaim(
          claim({ route: SignedVia.disabledPlayerException, yearsLeft: 1 }),
          team(),
        ),
      ),
    ).toBe(true);
    expect(
      failed(
        checkClaim(
          claim({ route: SignedVia.disabledPlayerException, yearsLeft: 2 }),
          team(),
        ),
      ),
    ).toEqual(['Final year of his contract']);
    expect(
      failed(
        checkClaim(
          claim({ route: SignedVia.disabledPlayerException, yearsLeft: 1 }),
          team({ dpeProblem: 'No exception' }),
        ),
      ),
    ).toEqual(['Disabled Player Exception covers him']);
  });

  it('a two-way player needs only a two-way slot', () => {
    expect(
      claimIsLegal(
        checkClaim(
          claim({ isTwoWay: true, salary: 0 }),
          team({ rosterCount: 15 }),
        ),
      ),
    ).toBe(true);
    expect(
      failed(
        checkClaim(
          claim({ isTwoWay: true, salary: 0 }),
          team({ twoWayCount: 3 }),
        ),
      ),
    ).toEqual(['Two-way slot available']);
  });
});
