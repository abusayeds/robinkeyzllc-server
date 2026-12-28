import type { Prisma, PrismaClient } from '@prisma/client';

type Db = PrismaClient | Prisma.TransactionClient;

/**
 * V8 item 4: when a league season began and ended, read from its rollovers.
 *
 * A season starts when the rollover into it started and ends when the
 * rollover out of it started. Null means open: the league's first season has
 * no start, and the current season has no end.
 */
export type SeasonWindow = {
  seasonStartYear: number;
  from: Date | null;
  to: Date | null;
};

export async function seasonWindow(
  db: Db,
  leagueId: number,
  seasonStartYear: number,
): Promise<SeasonWindow> {
  const rows = await db.leagueRollover.findMany({
    where: {
      leagueId,
      OR: [
        { toSeasonStartYear: seasonStartYear },
        { fromSeasonStartYear: seasonStartYear },
      ],
    },
    select: {
      fromSeasonStartYear: true,
      toSeasonStartYear: true,
      startedAt: true,
    },
  });
  return {
    seasonStartYear,
    from:
      rows.find((row) => row.toSeasonStartYear === seasonStartYear)
        ?.startedAt ?? null,
    to:
      rows.find((row) => row.fromSeasonStartYear === seasonStartYear)
        ?.startedAt ?? null,
  };
}

/** A Prisma date filter for the window, or undefined when it is open. */
export function windowFilter(window: SeasonWindow | null | undefined) {
  if (!window || (!window.from && !window.to)) return undefined;
  return {
    ...(window.from ? { gte: window.from } : {}),
    ...(window.to ? { lt: window.to } : {}),
  };
}

export function inWindow(at: Date, window: SeasonWindow) {
  if (window.from && at < window.from) return false;
  if (window.to && at >= window.to) return false;
  return true;
}
