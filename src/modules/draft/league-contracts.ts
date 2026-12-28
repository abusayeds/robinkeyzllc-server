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
      contractType: true,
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

/**
 * The league's copy, read as it stands. V7 item 24: reading never copies —
 * the league syncs when the commissioner presses Refresh contracts, or
 * automatically when the startup draft starts.
 */
export async function leagueContracts(
  prisma: Db,
  leagueId: number,
  seasonStartYear: number,
  playerIds?: number[],
) {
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
  const refreshedAt = new Date();
  const copied = await prisma.$transaction(
    async (tx) => {
      const count = await copyGlobalContracts(tx, leagueId, start);
      await tx.leagueDraft.updateMany({
        where: { leagueId, kind: DraftKind.startup },
        data: { contractsSyncedAt: refreshedAt },
      });
      return count;
    },
    { timeout: 30_000 },
  );
  return { copied, refreshedAt };
}

/**
 * V7 item 24 — a startup draft starting with contracts never synced copies
 * them first, so every player has his salary from the first pick.
 */
export async function syncContractsAtDraftStart(
  db: Db,
  draft: {
    id: number;
    leagueId: number;
    kind: DraftKind;
    seasonStartYear: number;
    contractsSyncedAt: Date | null;
  },
) {
  if (draft.kind !== DraftKind.startup || draft.contractsSyncedAt) return null;
  const copied = await copyGlobalContracts(
    db,
    draft.leagueId,
    draft.seasonStartYear,
  );
  await db.leagueDraft.update({
    where: { id: draft.id },
    data: { contractsSyncedAt: new Date() },
  });
  return copied;
}
