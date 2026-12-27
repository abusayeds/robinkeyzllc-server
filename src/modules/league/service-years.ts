import type { Prisma, PrismaClient } from '@prisma/client';
import { parseSeasonLabel } from '../../utils/season';
import { currentNbaSeason } from '../nba/years-of-service';

type Db = PrismaClient | Prisma.TransactionClient;

/**
 * V8 item 3: years of service as one league counts them.
 *
 * A player's stored years of service are counted to the NBA's current season
 * (worked out nightly from the games). A league moves into its next league
 * year on its own calendar date, usually months before the NBA's next season
 * starts, and its players gain a year of service with that rollover. So each
 * league reads the stored figure shifted by how far its league year is ahead
 * of the NBA's season. Once the NBA's season catches up, the shift is zero
 * again, so nobody gains the year twice.
 */
export type ServiceYears = { leagueYear: number; nbaSeason: number | null };

/** The figures a league's years of service are read against. */
export async function serviceYearsFor(
  db: Db,
  leagueId: number,
): Promise<ServiceYears> {
  const [league, nbaSeason] = await Promise.all([
    db.league.findUnique({ where: { id: leagueId }, select: { season: true } }),
    currentNbaSeason(db),
  ]);
  return {
    leagueYear:
      (league ? parseSeasonLabel(league.season) : null) ??
      nbaSeason ??
      new Date().getUTCFullYear(),
    nbaSeason,
  };
}

/** The columns `leagueYearsOfService` reads. */
export const SERVICE_SELECT = {
  yearsOfService: true,
  yearsOfServiceOverride: true,
  draftYear: true,
} as const;

/** One player's years of service in this league. */
export function leagueYearsOfService(
  player: {
    yearsOfService: number | null;
    yearsOfServiceOverride?: boolean | null;
    draftYear?: number | null;
  },
  years: ServiceYears,
): number {
  const stored = player.yearsOfService ?? 0;
  if (years.nbaSeason === null) return stored;
  const shift = years.leagueYear - years.nbaSeason;
  if (shift === 0) return stored;
  // A drafted player is counted from his draft year, so a rookie drafted
  // into the new league year starts at zero rather than one.
  if (!player.yearsOfServiceOverride && player.draftYear) {
    return Math.max(0, years.leagueYear - player.draftYear);
  }
  return Math.max(0, stored + shift);
}

/**
 * The stored figure for one a commissioner typed in this league: the shift
 * taken back off, so the league shows exactly what was typed.
 */
export function storedYearsOfService(typed: number, years: ServiceYears) {
  if (years.nbaSeason === null) return typed;
  return Math.max(0, typed - (years.leagueYear - years.nbaSeason));
}
