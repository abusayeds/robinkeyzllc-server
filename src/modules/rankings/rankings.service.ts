import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AppError } from '../../common/errors/appError';
import { PrismaService } from '../../prisma/prisma.service';
import { seasonLabel } from '../../utils/season';
import { PlayerService } from '../player/player.service';
import { RankSource } from './rank-source';
import {
  BLOCKING,
  buildPreview,
  dropPctProblems,
  importLabel,
  RANKING_TEMPLATE_HEADER,
  RankBand,
  rankTableProblems,
  readRankingFile,
  RowMatch,
  RowPick,
} from './rankings.rules';
import { readTuning, tuningProblems } from '../dynamic-fa/engine/tuning';

/** How many "missing since the last import" names the preview lists. */
const MISSING_LIST_LIMIT = 200;

@Injectable()
export class RankingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly players: PlayerService,
    private readonly source: RankSource,
  ) {}

  // ------------------------------------------------------------------
  // Reading ranks: the only door free agency uses.
  // ------------------------------------------------------------------

  /** Every rank in force for a league year, or null when nobody is ranked. */
  ranksFor(seasonStartYear: number) {
    return this.source.ranksFor(seasonStartYear);
  }

  /** One player's rank for a league year; null means unranked. */
  async rankOf(playerId: number, seasonStartYear: number) {
    const set = await this.source.ranksFor(seasonStartYear);
    return set?.ranks.get(playerId) ?? null;
  }

  /** Ranks for several players at once, for lists. Missing = unranked. */
  async ranksOf(playerIds: number[], seasonStartYear: number) {
    const set = await this.source.ranksFor(seasonStartYear);
    return new Map(playerIds.map((id) => [id, set?.ranks.get(id) ?? null]));
  }

  // ------------------------------------------------------------------
  // The Super Admin import.
  // ------------------------------------------------------------------

  template() {
    return `${RANKING_TEMPLATE_HEADER}\n`;
  }

  /**
   * Checks a file and, unless `dryRun`, imports it.
   *
   * The Super Admin sends the same file again with `picks` for the rows the
   * preview flagged: a player for each name that matched nobody or more than
   * one, or null to leave the row out. Nothing is written while a flagged row
   * is unresolved.
   */
  async importFile(input: {
    text: string;
    filename: string | null;
    picks: RowPick[];
    dryRun: boolean;
    userId: number;
  }) {
    const file = readRankingFile(input.text);
    if (file.fileIssues.length > 0) {
      throw new AppError(HttpStatus.BAD_REQUEST, file.fileIssues.join(' '));
    }

    const readable = file.rows.filter((row) => !row.issue);
    const found = await this.players.matchNames(readable.map((r) => r.player));
    const byLine = new Map<number, RowMatch>();
    readable.forEach((row, index) => {
      const match = found[index];
      byLine.set(row.lineNumber, {
        status: match.status,
        playerId: match.playerId,
      });
    });
    const candidatesByLine = new Map(
      readable.map((row, index) => [row.lineNumber, found[index].candidates]),
    );
    const matches = file.rows.map(
      (row) =>
        byLine.get(row.lineNumber) ?? {
          status: 'notFound' as const,
          playerId: null,
        },
    );

    // A pick must name a real player.
    const pickedIds = [
      ...new Set(
        input.picks
          .map((p) => p.playerId)
          .filter((id): id is number => id !== null),
      ),
    ];
    if (pickedIds.length > 0) {
      const exists = await this.prisma.player.findMany({
        where: { id: { in: pickedIds } },
        select: { id: true },
      });
      const known = new Set(exists.map((p) => p.id));
      const unknown = pickedIds.filter((id) => !known.has(id));
      if (unknown.length > 0) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          `No player has id ${unknown.join(', ')}.`,
        );
      }
    }

    const rows = buildPreview(file.rows, matches, input.picks);

    const placedIds = [
      ...new Set(
        rows.map((r) => r.playerId).filter((id): id is number => id !== null),
      ),
    ];
    const names = await this.prisma.player.findMany({
      where: { id: { in: placedIds } },
      select: { id: true, name: true },
    });
    const nameById = new Map(names.map((p) => [p.id, p.name]));

    // Players ranked in the last import and absent from this one: worth a
    // look before confirming (a renamed player, or a truncated file).
    const previous = await this.prisma.rankingImport.findFirst({
      orderBy: [{ importedAt: 'desc' }, { id: 'desc' }],
      select: { id: true, seasonStartYear: true, type: true, importedAt: true },
    });
    let missing: { playerId: number; name: string; rank: number }[] = [];
    let missingCount = 0;
    if (previous) {
      const inThisFile = new Set(
        rows
          .filter((r) => r.status === 'ok' || r.status === 'picked')
          .map((r) => r.playerId),
      );
      const before = await this.prisma.playerRanking.findMany({
        where: { importId: previous.id },
        select: {
          playerId: true,
          rank: true,
          player: { select: { name: true } },
        },
        orderBy: { rank: 'asc' },
      });
      const gone = before.filter((r) => !inThisFile.has(r.playerId));
      missingCount = gone.length;
      missing = gone.slice(0, MISSING_LIST_LIMIT).map((r) => ({
        playerId: r.playerId,
        name: r.player.name,
        rank: r.rank,
      }));
    }

    const blocking = rows.filter((r) => BLOCKING.has(r.status));
    const toWrite = rows.filter(
      (r) =>
        (r.status === 'ok' || r.status === 'picked') &&
        r.playerId !== null &&
        r.rank !== null,
    );

    const summary = {
      seasonStartYear: file.seasonStartYear!,
      season: seasonLabel(file.seasonStartYear!),
      type: file.type!,
      label: importLabel({
        seasonStartYear: file.seasonStartYear!,
        type: file.type!,
      }),
      total: rows.length,
      ready: toWrite.length,
      needsAttention: blocking.length,
      skipped: rows.filter((r) => r.status === 'skipped').length,
      duplicateRanks: rows.filter((r) => r.duplicateRank).length,
      missingSinceLast: missingCount,
      ignoredColumns: file.ignoredColumns,
      previous: previous
        ? {
            id: previous.id,
            label: importLabel(previous),
            importedAt: previous.importedAt,
          }
        : null,
    };

    const preview = {
      dryRun: input.dryRun,
      summary,
      rows: rows.map((row) => ({
        ...row,
        matchedName:
          row.playerId !== null ? (nameById.get(row.playerId) ?? null) : null,
        candidates:
          row.status === 'needsReview' || row.status === 'notFound'
            ? (candidatesByLine.get(row.lineNumber) ?? [])
            : [],
      })),
      missing,
      importId: null as number | null,
    };

    if (input.dryRun) return preview;

    if (blocking.length > 0) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        `${blocking.length} row${blocking.length === 1 ? ' needs' : 's need'} a player picked or left out before importing.`,
      );
    }
    if (toWrite.length === 0) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'Nothing to import: every row was left out.',
      );
    }

    const created = await this.prisma.$transaction(async (tx) => {
      const batch = await tx.rankingImport.create({
        data: {
          seasonStartYear: file.seasonStartYear!,
          type: file.type!,
          filename: input.filename,
          rowCount: toWrite.length,
          skippedCount: summary.skipped,
          importedById: input.userId,
        },
        select: { id: true },
      });
      await tx.playerRanking.createMany({
        data: toWrite.map((row) => ({
          importId: batch.id,
          playerId: row.playerId!,
          rank: row.rank!,
          sourceName: row.player,
        })),
      });
      return batch;
    });

    // Remember each picked spelling, so the next import matches it by itself.
    // Outside the transaction: an alias that clashes with an older one is
    // not a reason to lose the import.
    for (const row of rows) {
      if (row.status !== 'picked' || row.playerId === null) continue;
      try {
        await this.players.rememberAlias(
          row.playerId,
          row.player,
          input.userId,
        );
      } catch {
        // Already pointing elsewhere: the pick still counted for this import.
      }
    }

    return { ...preview, importId: created.id };
  }

  /** Every import, newest first, marking the one in force for each season. */
  async history() {
    const imports = await this.prisma.rankingImport.findMany({
      orderBy: [{ importedAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        seasonStartYear: true,
        type: true,
        filename: true,
        rowCount: true,
        skippedCount: true,
        importedAt: true,
        importedBy: { select: { id: true, name: true } },
      },
    });
    const newest = imports[0]?.id ?? null;
    return imports.map((row) => ({
      ...row,
      season: seasonLabel(row.seasonStartYear),
      label: importLabel(row),
      isLatest: row.id === newest,
    }));
  }

  /** One import's ranks, best first. */
  async importDetail(importId: number) {
    const batch = await this.prisma.rankingImport.findUnique({
      where: { id: importId },
      select: {
        id: true,
        seasonStartYear: true,
        type: true,
        filename: true,
        rowCount: true,
        skippedCount: true,
        importedAt: true,
        importedBy: { select: { id: true, name: true } },
        ranks: {
          orderBy: [{ rank: 'asc' }, { id: 'asc' }],
          select: {
            rank: true,
            sourceName: true,
            player: { select: { id: true, name: true, position: true } },
          },
        },
      },
    });
    if (!batch)
      throw new AppError(HttpStatus.NOT_FOUND, 'Ranking import not found.');
    return {
      ...batch,
      season: seasonLabel(batch.seasonStartYear),
      label: importLabel(batch),
    };
  }

  // ------------------------------------------------------------------
  // The player agent's tunable numbers.
  // ------------------------------------------------------------------

  async agentSettings() {
    const row = await this.prisma.playerAgentSettings.findUnique({
      where: { id: 1 },
      select: {
        dailyDropPct: true,
        rfaDailyDropPct: true,
        defaultRankTable: true,
        tuning: true,
        updatedAt: true,
        updatedBy: { select: { id: true, name: true } },
      },
    });
    if (!row) {
      throw new AppError(
        HttpStatus.INTERNAL_SERVER_ERROR,
        'Player agent settings are missing. Run the database migrations.',
      );
    }
    return {
      ...row,
      defaultRankTable: row.defaultRankTable as unknown as RankBand[],
      tuning: readTuning(row.tuning),
    };
  }

  async updateAgentSettings(
    patch: {
      dailyDropPct?: number;
      rfaDailyDropPct?: number;
      defaultRankTable?: RankBand[];
      tuning?: unknown;
    },
    userId: number,
  ) {
    const current = await this.agentSettings();
    const next = {
      dailyDropPct: patch.dailyDropPct ?? current.dailyDropPct,
      rfaDailyDropPct: patch.rfaDailyDropPct ?? current.rfaDailyDropPct,
      defaultRankTable: patch.defaultRankTable ?? current.defaultRankTable,
      tuning:
        patch.tuning === undefined
          ? current.tuning
          : readTuning({ ...current.tuning, ...(patch.tuning as object) }),
    };
    const problems = [
      ...dropPctProblems(next.dailyDropPct, next.rfaDailyDropPct),
      ...rankTableProblems(next.defaultRankTable),
      ...tuningProblems(next.tuning),
    ];
    if (problems.length > 0) {
      throw new AppError(HttpStatus.BAD_REQUEST, problems.join(' '));
    }
    await this.prisma.playerAgentSettings.update({
      where: { id: 1 },
      data: {
        dailyDropPct: next.dailyDropPct,
        rfaDailyDropPct: next.rfaDailyDropPct,
        defaultRankTable:
          next.defaultRankTable as unknown as Prisma.InputJsonValue,
        tuning: next.tuning as unknown as Prisma.InputJsonValue,
        updatedById: userId,
      },
    });
    return this.agentSettings();
  }
}
