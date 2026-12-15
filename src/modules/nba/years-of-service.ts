import type { PrismaClient, Prisma } from '@prisma/client';

/**
 * V6 (page 16, item 8): years of service worked out automatically.
 *
 * From the year he was drafted: a player drafted in June 2019 has 7 years of
 * service when the 2026-27 season starts. For an undrafted player, from his
 * first NBA season with a game played; that one is marked estimated, because
 * the stored history may not reach back to his first season. A commissioner
 * can override either, and an override is never written over.
 *
 * `currentSeason` is the season as balldontlie numbers it (2026 = 2026-27).
 */
export function autoYearsOfService(input: {
  draftYear: number | null;
  firstSeason: number | null;
  currentSeason: number;
}): { years: number; estimated: boolean } | null {
  if (input.draftYear !== null && input.draftYear > 0) {
    return {
      years: Math.max(0, input.currentSeason - input.draftYear),
      estimated: false,
    };
  }
  if (input.firstSeason !== null) {
    return {
      years: Math.max(0, input.currentSeason - input.firstSeason),
      estimated: true,
    };
  }
  return null;
}

type Db = PrismaClient | Prisma.TransactionClient;

/** The season the newest stored NBA game belongs to. */
export async function currentNbaSeason(db: Db): Promise<number | null> {
  const latest = await db.nbaGame.findFirst({
    orderBy: { date: 'desc' },
    select: { season: true },
  });
  return latest?.season ?? null;
}

/**
 * Writes the automatic figure for every player without an override (or only
 * the ones listed). Returns how many rows changed.
 */
export async function recalculateYearsOfService(
  db: Db,
  currentSeason: number,
  playerIds?: number[],
): Promise<number> {
  const players = await db.player.findMany({
    where: {
      yearsOfServiceOverride: false,
      ...(playerIds ? { id: { in: playerIds } } : {}),
    },
    select: {
      id: true,
      draftYear: true,
      yearsOfService: true,
      yearsOfServiceEstimated: true,
    },
  });
  if (!players.length) return 0;
  const firsts = await db.playerSeasonAverage.groupBy({
    by: ['playerId'],
    where: {
      gamesPlayed: { gt: 0 },
      playerId: { in: players.map((p) => p.id) },
    },
    _min: { season: true },
  });
  const firstById = new Map(firsts.map((f) => [f.playerId, f._min.season]));
  let changed = 0;
  for (const p of players) {
    const auto = autoYearsOfService({
      draftYear: p.draftYear,
      firstSeason: firstById.get(p.id) ?? null,
      currentSeason,
    });
    if (!auto) continue;
    if (
      auto.years === p.yearsOfService &&
      auto.estimated === p.yearsOfServiceEstimated
    )
      continue;
    await db.player.update({
      where: { id: p.id },
      data: {
        yearsOfService: auto.years,
        yearsOfServiceEstimated: auto.estimated,
      },
    });
    changed += 1;
  }
  return changed;
}
