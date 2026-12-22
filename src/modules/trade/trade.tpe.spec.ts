import { tpeCreated, type TradeSide } from './trade.rules';
import { tpeNames } from './trade.tpe';

// V6 5.3 (PDF page 14) — traded player exceptions: names and preview.
const player = (id: number, name: string, salary: number) => ({
  leaguePlayerId: id,
  name,
  salary,
  tradeAcquiredAt: null,
  isTwoWay: false,
});

function side(out: ReturnType<typeof player>[], incoming: number): TradeSide {
  return {
    teamId: 1,
    teamName: 'Cap Testers',
    teamAbbr: 'CAP',
    shortName: 'Testers',
    outgoing: out.reduce((sum, p) => sum + p.salary, 0),
    incoming,
    outgoingPlayers: out,
    incomingPlayers: [],
    assetsOut: out.length,
    assetsIn: 1,
    rosterCount: 12,
    maxRosterSize: 15,
    twoWayCount: 0,
    maxTwoWay: 3,
    committed: 160_000_000,
    isRepeatTaxpayer: false,
    hardCap: null,
    exceptions: [],
  } as TradeSide;
}

describe('tpeCreated', () => {
  it('names it after the player who created it', () => {
    expect(tpeCreated(side([player(1, 'Jae Crowder', 10_200_000)], 0))).toEqual(
      {
        label: 'Jae Crowder TPE',
        namedAfter: 'Jae Crowder',
        alsoFrom: [],
        amount: 10_200_000,
      },
    );
  });

  it('uses the highest-paid outgoing player and lists the others', () => {
    const created = tpeCreated(
      side(
        [
          player(1, 'Bench Guy', 2_000_000),
          player(2, 'Big Salary', 20_000_000),
          player(3, 'Role Guy', 5_000_000),
        ],
        12_000_000,
      ),
    );
    expect(created?.label).toBe('Big Salary TPE');
    expect(created?.alsoFrom).toEqual(['Role Guy', 'Bench Guy']);
    // Rule 7.1 — sized from the single largest outgoing salary.
    expect(created?.amount).toBe(8_000_000);
  });

  it('creates none when the team takes back as much as it sends', () => {
    expect(
      tpeCreated(side([player(1, 'Even', 10_000_000)], 10_000_000)),
    ).toBeNull();
    expect(tpeCreated(side([], 0))).toBeNull();
  });
});

describe('tpeNames', () => {
  const db = {
    tradeAsset: {
      findMany: jest.fn().mockResolvedValue([
        {
          tradeId: 1,
          fromTeamId: 72,
          salary: 3_000_000,
          leaguePlayer: { player: { name: 'Small One' } },
        },
        {
          tradeId: 1,
          fromTeamId: 72,
          salary: 9_000_000,
          leaguePlayer: { player: { name: 'Top Earner' } },
        },
        {
          tradeId: 1,
          fromTeamId: 73,
          salary: 30_000_000,
          leaguePlayer: { player: { name: 'Other Team' } },
        },
      ]),
    },
  };

  it('renames a "Trade #1" exception after its player, without the row', async () => {
    const names = await tpeNames(db as never, [
      { id: 16, teamId: 72, label: 'Trade #1', sourceTradeId: 1 },
      { id: 14, teamId: 53, label: 'Porzingis Trade', sourceTradeId: null },
    ]);
    expect(names.get(16)).toEqual({
      label: 'Top Earner TPE',
      namedAfter: 'Top Earner',
      alsoFrom: ['Small One'],
      sourceTradeId: 1,
    });
    // One entered by hand keeps the commissioner's label.
    expect(names.get(14)).toEqual({
      label: 'Porzingis Trade',
      namedAfter: null,
      alsoFrom: [],
      sourceTradeId: null,
    });
  });
});
