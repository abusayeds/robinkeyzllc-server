import { Prisma, TradeAssetKind } from '@prisma/client';

/**
 * V6 5.3 — a traded player exception is named after the player who created
 * it, as the NBA does ("Jae Crowder TPE"), instead of the league's trade
 * number. When more than one player went out, the highest-paid one names it
 * and the others are listed in its details.
 */
export const tpeLabel = (playerName: string) => `${playerName} TPE`;

export type TpeName = {
  label: string;
  /** The player it is named after; null for one entered by hand. */
  namedAfter: string | null;
  /** The other players the team sent out in that trade. */
  alsoFrom: string[];
  /** The trade it came from, so tapping it can open that trade. */
  sourceTradeId: number | null;
};

/** The players a team sent out, highest-paid first. */
export function namesFromOutgoing(
  players: { name: string; salary: number }[],
): { namedAfter: string; alsoFrom: string[] } | null {
  const sorted = [...players].sort((a, b) => b.salary - a.salary);
  if (sorted.length === 0) return null;
  return {
    namedAfter: sorted[0].name,
    alsoFrom: sorted.slice(1).map((one) => one.name),
  };
}

type TpeRow = {
  id: number;
  teamId: number;
  label: string;
  sourceTradeId: number | null;
};

/**
 * The name each exception is shown under. Worked out from the trade it came
 * from (the salaries frozen on that trade's assets), so one created before
 * this naming existed reads the same as a new one without its row being
 * rewritten. One entered by hand keeps the label the commissioner gave it.
 */
export async function tpeNames(
  db: { tradeAsset: Prisma.TradeAssetDelegate },
  rows: TpeRow[],
): Promise<Map<number, TpeName>> {
  const tradeIds = [
    ...new Set(
      rows
        .map((row) => row.sourceTradeId)
        .filter((id): id is number => id !== null),
    ),
  ];
  const assets =
    tradeIds.length === 0
      ? []
      : await db.tradeAsset.findMany({
          where: { tradeId: { in: tradeIds }, kind: TradeAssetKind.player },
          select: {
            tradeId: true,
            fromTeamId: true,
            salary: true,
            leaguePlayer: { select: { player: { select: { name: true } } } },
          },
        });

  const names = new Map<number, TpeName>();
  for (const row of rows) {
    const sent = assets
      .filter(
        (asset) =>
          asset.tradeId === row.sourceTradeId &&
          asset.fromTeamId === row.teamId &&
          asset.leaguePlayer,
      )
      .map((asset) => ({
        name: asset.leaguePlayer!.player.name,
        salary: asset.salary,
      }));
    const named = row.sourceTradeId !== null ? namesFromOutgoing(sent) : null;
    names.set(row.id, {
      label: named ? tpeLabel(named.namedAfter) : row.label,
      namedAfter: named?.namedAfter ?? null,
      alsoFrom: named?.alsoFrom ?? [],
      sourceTradeId: row.sourceTradeId,
    });
  }
  return names;
}

/** The rows with their names applied. */
export async function withTpeNames<T extends TpeRow>(
  db: { tradeAsset: Prisma.TradeAssetDelegate },
  rows: T[],
): Promise<(T & TpeName)[]> {
  const names = await tpeNames(db, rows);
  return rows.map((row) => ({ ...row, ...names.get(row.id)! }));
}
