import { HttpStatus } from '@nestjs/common';
import { DraftKind, DraftStatus, Prisma } from '@prisma/client';
import { AppError } from '../../common/errors/appError';
import { PrismaService } from '../../prisma/prisma.service';
import { parseSeasonLabel } from '../../utils/season';

type Db = PrismaService | Prisma.TransactionClient;

/**
 * Dynamic FA §16 "Contract data (global vs league)". A startup league copies
 * the global contracts when it is created; from then on its contracts are its
 * own: later global syncs never change them. Until the startup draft begins
 * the commissioner can "Refresh contracts" to re-copy the latest; once the
 * draft begins they are locked.
 */
export async function copyGlobalContracts(
  db: Db,
  leagueId: number,
  seasonStartYear: number,
) {
  const global = await db.playerContractReference.findMany({
    where: { seasonStartYear: { gte: seasonStartYear } },
    select: {
      playerId: true,
      seasonStartYear: true,
      salary: true,
      optionType: true,
      guaranteeType: true,
      guaranteedAmount: true,
      endSeasonStartYear: true,
    },
  });
  await db.leagueContractReference.deleteMany({ where: { leagueId } });
  if (global.length) {
    await db.leagueContractReference.createMany({
      data: global.map((g) => ({ leagueId, ...g })),
      skipDuplicates: true,
    });
  }
  return global.length;
}

/** The league's copy; a league created before copies existed takes one now. */
export async function leagueContracts(
  prisma: PrismaService,
  leagueId: number,
  seasonStartYear: number,
  playerIds?: number[],
) {
  const has = await prisma.leagueContractReference.findFirst({
    where: { leagueId },
    select: { id: true },
  });
  if (!has) await copyGlobalContracts(prisma, leagueId, seasonStartYear);
  return prisma.leagueContractReference.findMany({
    where: {
      leagueId,
      seasonStartYear: { gte: seasonStartYear },
      ...(playerIds ? { playerId: { in: playerIds } } : {}),
    },
    orderBy: { seasonStartYear: 'asc' },
  });
}

export async function refreshLeagueContracts(
  prisma: PrismaService,
  leagueId: number,
) {
  const draft = await prisma.leagueDraft.findFirst({
    where: { leagueId, kind: DraftKind.startup },
    orderBy: { seasonStartYear: 'desc' },
    select: { status: true, startedAt: true, seasonStartYear: true },
  });
  if (draft && (draft.status !== DraftStatus.scheduled || draft.startedAt)) {
    throw new AppError(
      HttpStatus.BAD_REQUEST,
      'The startup draft has begun, so this league’s contracts are locked.',
    );
  }
  const league = await prisma.league.findFirst({
    where: { id: leagueId, isDeleted: false },
    select: { season: true, settings: { select: { setupMode: true } } },
  });
  if (!league) throw new AppError(HttpStatus.NOT_FOUND, 'League not found');
  const start =
    draft?.seasonStartYear ??
    parseSeasonLabel(league.season) ??
    new Date().getUTCFullYear();
  const copied = await copyGlobalContracts(prisma, leagueId, start);
  return { copied, refreshedAt: new Date() };
}
