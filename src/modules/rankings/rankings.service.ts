import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AppError } from '../../common/errors/appError';
import { PrismaService } from '../../prisma/prisma.service';
import { PlayerService } from '../player/player.service';
import { RankSource } from './rank-source';
import { dropPctProblems, RankBand, rankTableProblems } from './rankings.rules';
import { readTuning, tuningProblems } from '../dynamic-fa/engine/tuning';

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
