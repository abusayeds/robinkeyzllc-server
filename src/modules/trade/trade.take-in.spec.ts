import { HardCapTrigger, TradeTakeIn } from '@prisma/client';
import type { EffectiveCap } from '../cap/cap.service';
import {
  checkTrade,
  forMatching,
  takeInChoices,
  type TradeContext,
  type TradeSide,
} from './trade.rules';

// V6 5.2 (PDF page 13) — trading into a salary exception.
const cap = {
  isSet: true,
  salaryCap: 150_000_000,
  luxuryTax: 180_000_000,
  firstApron: 190_000_000,
  secondApron: 200_000_000,
  nonTaxpayerMle: 13_000_000,
  taxpayerMle: 5_000_000,
  roomException: 8_000_000,
  biAnnualException: 5_000_000,
  tradeAllowance: 250_000,
  tradeExceptionAllowance: 250_000,
  bandCushion: 8_000_000,
  taxpayerMatchPct: 110,
  taxpayerMatchAddOn: 100_000,
  aggregationWaitMonths: 2,
} as EffectiveCap;

const context: TradeContext = {
  cap,
  salaryMatching: true,
  apronRules: true,
  deadlinePassed: false,
  deadlineLabel: null,
  rosterMinimum: 0,
};

const player = (id: number, name: string, salary: number) => ({
  leaguePlayerId: id,
  name,
  salary,
  tradeAcquiredAt: null,
  isTwoWay: false,
});

/** A team over the cap taking in a $10M player for a $1M one. */
function receiver(
  takeIn?: Partial<NonNullable<TradeSide['takeIns']>[number]>,
): TradeSide {
  return {
    teamId: 1,
    teamName: 'Cap Testers',
    teamAbbr: 'CAP',
    shortName: 'Testers',
    outgoing: 1_000_000,
    incoming: 10_000_000,
    outgoingPlayers: [player(10, 'Out Guy', 1_000_000)],
    incomingPlayers: [player(20, 'In Guy', 10_000_000)],
    assetsOut: 1,
    assetsIn: 1,
    rosterCount: 12,
    maxRosterSize: 15,
    twoWayCount: 0,
    maxTwoWay: 3,
    committed: 160_000_000,
    isRepeatTaxpayer: false,
    hardCap: null,
    exceptions: [],
    takeIns: takeIn
      ? [
          {
            leaguePlayerId: 20,
            name: 'In Guy',
            salary: 10_000_000,
            kind: TradeTakeIn.nonTaxpayerMle,
            dpeId: null,
            salaries: [10_000_000, 10_500_000],
            ...takeIn,
          },
        ]
      : [],
    exceptionUsage: {
      used: { nonTaxpayerMle: 0, taxpayerMle: 0, roomMle: 0, biAnnual: 0 },
      usedCapRoom: false,
    },
    dpes: [],
  };
}

const sender: TradeSide = {
  ...receiver(),
  teamId: 2,
  teamName: 'Other Team',
  teamAbbr: 'OTH',
  shortName: 'Team',
  outgoing: 10_000_000,
  incoming: 1_000_000,
  outgoingPlayers: [player(20, 'In Guy', 10_000_000)],
  incomingPlayers: [player(10, 'Out Guy', 1_000_000)],
  committed: 120_000_000,
};

const forTeam = (side: TradeSide) =>
  checkTrade([side, sender], context).filter((c) => c.teamId === 1);

describe('Trading into a salary exception (V6 5.2)', () => {
  it('without one, the $10M player is too much salary to take back', () => {
    const checks = forTeam(receiver());
    expect(checks.some((c) => c.code === 'salaryMatch:1' && !c.pass)).toBe(
      true,
    );
  });

  it('the non-taxpayer MLE takes him in and hard-caps at the first apron', () => {
    const checks = forTeam(receiver({}));
    const line = checks.find((c) => c.code === 'takeIn:1:20');
    expect(line?.pass).toBe(true);
    expect(line?.detail).toContain('$3,000,000 stays available');
    expect(line?.detail).toContain('First Apron');
    // Left out of salary matching.
    expect(checks.find((c) => c.code === 'salaryMatch:1')?.pass).toBe(true);
    expect(
      checks.some(
        (c) =>
          c.code === `hardCap:1:${HardCapTrigger.nonTaxpayerMleTradeOrClaim}`,
      ),
    ).toBe(true);
    expect(
      checks.some(
        (c) => c.code === `hardCap:1:${HardCapTrigger.tookBackMoreSalary}`,
      ),
    ).toBe(false);
  });

  it('blocks a salary that does not fit in what is left', () => {
    const side = receiver({});
    side.exceptionUsage!.used.nonTaxpayerMle = 5_000_000;
    const line = forTeam(side).find((c) => c.code === 'takeIn:1:20');
    expect(line?.pass).toBe(false);
    expect(line?.detail).toContain('$8,000,000 left');
  });

  it('checks the years and raises the exception allows', () => {
    const bae = forTeam(
      receiver({
        kind: TradeTakeIn.biAnnual,
        salary: 4_000_000,
        salaries: [4_000_000, 4_000_000, 4_000_000],
      }),
    ).find((c) => c.code === 'takeIn:1:20');
    expect(bae?.pass).toBe(false);
    expect(bae?.detail).toContain('up to 2 years');

    const steep = forTeam(
      receiver({ salaries: [10_000_000, 11_000_000] }),
    ).find((c) => c.code === 'takeIn:1:20');
    expect(steep?.pass).toBe(false);
    expect(steep?.detail).toContain('raises of up to 5%');
  });

  it('allows only one form of mid-level per season', () => {
    const side = receiver({});
    side.exceptionUsage!.used.taxpayerMle = 1_000_000;
    const line = forTeam(side).find((c) => c.code === 'takeIn:1:20');
    expect(line?.pass).toBe(false);
    expect(line?.detail).toContain('Only one form of mid-level');
  });

  it('a DPE takes in a final-year player up to its amount, no hard cap', () => {
    const side = receiver({
      kind: TradeTakeIn.disabledPlayer,
      dpeId: 7,
      salary: 6_000_000,
      salaries: [6_000_000],
    });
    side.incoming = 6_000_000;
    side.incomingPlayers = [player(20, 'In Guy', 6_000_000)];
    side.dpes = [
      {
        id: 7,
        amount: 6_500_000,
        label: 'Disabled Player Exception (Hurt Guy)',
      },
    ];
    const line = forTeam(side).find((c) => c.code === 'takeIn:1:20');
    expect(line?.pass).toBe(true);
    expect(line?.detail).toContain('No hard cap');

    side.takeIns![0].salaries = [6_000_000, 6_000_000];
    const twoYears = forTeam(side).find((c) => c.code === 'takeIn:1:20');
    expect(twoYears?.pass).toBe(false);
    expect(twoYears?.detail).toContain('final year');
  });

  it('a team over the second apron has no mid-level to use', () => {
    const side = receiver({});
    side.committed = 195_000_000;
    const choices = takeInChoices(side, cap);
    expect(choices.find((c) => c.key === 'nonTaxpayerMle')?.available).toBe(
      false,
    );
    expect(forMatching(side).incoming).toBe(0);
  });
});

// V6 5.4 — a Repeat Taxpayer over the tax line loses the mid-levels and the
// Bi-Annual, and the choice says why.
describe('take-in choices for a Repeat Taxpayer', () => {
  it('names the Repeat Taxpayer rule, not the apron', () => {
    const side = receiver();
    side.isRepeatTaxpayer = true;
    // $185M after the trade: over the tax, under the first apron.
    side.committed = 176_000_000;
    const choices = takeInChoices(side, cap);
    const nt = choices.find((c) => c.key === 'nonTaxpayerMle');
    expect(nt?.available).toBe(false);
    expect(nt?.why).toBe(
      "A Repeat Taxpayer over the tax line can't use the Non-Taxpayer MLE.",
    );
  });
});
