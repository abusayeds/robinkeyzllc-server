import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { importLabel, pickImport } from './rankings.rules';
import { AvoraRankingsService } from './avora-rankings.service';

/**
 * The ranks in force for a league year.
 *
 * `sourceRef` identifies the exact list ("csv:12"), so a player's hidden
 * values can record which ranks priced him and a later import does not move
 * them (client answer 2).
 */
export type RankSet = {
  sourceRef: string;
  label: string;
  ranks: ReadonlyMap<number, number>;
};

/**
 * Where ranks come from, kept apart from how they are used (client answer 2):
 * today the Super Admin's CSV, later AVORA's own rankings. Free agency asks
 * `RankingsService`, which asks this; swapping the source changes nothing
 * else.
 */
export abstract class RankSource {
  abstract ranksFor(seasonStartYear: number): Promise<RankSet | null>;
}

/** Ranks from the Super Admin's imports. */
@Injectable()
export class CsvRankSource extends RankSource {
  // An import never changes once written, so its ranks are cached by id.
  private readonly cache = new Map<number, ReadonlyMap<number, number>>();

  constructor(private readonly prisma: PrismaService) {
    super();
  }

  async ranksFor(seasonStartYear: number): Promise<RankSet | null> {
    const imports = await this.prisma.rankingImport.findMany({
      where: {
        seasonStartYear: { in: [seasonStartYear, seasonStartYear - 1] },
      },
      select: { id: true, seasonStartYear: true, type: true, importedAt: true },
    });
    const chosen = pickImport(imports, seasonStartYear);
    if (!chosen) return null;

    let ranks = this.cache.get(chosen.id);
    if (!ranks) {
      const rows = await this.prisma.playerRanking.findMany({
        where: { importId: chosen.id },
        select: { playerId: true, rank: true },
      });
      ranks = new Map(rows.map((row) => [row.playerId, row.rank]));
      this.cache.set(chosen.id, ranks);
    }

    return { sourceRef: `csv:${chosen.id}`, label: importLabel(chosen), ranks };
  }
}

/**
 * V6 Phase 1: Avora's own rankings. Contract Ranks from the newest nightly
 * run in season, or the last locked season in the offseason. Until the
 * first run has happened it falls back to the Super Admin's CSV imports, so
 * nothing changes for a deployment that has not ranked yet.
 */
@Injectable()
export class AvoraRankSource extends RankSource {
  constructor(
    private readonly avora: AvoraRankingsService,
    private readonly csv: CsvRankSource,
  ) {
    super();
  }

  async ranksFor(seasonStartYear: number): Promise<RankSet | null> {
    const avora = await this.avora.contractRanks();
    if (avora && avora.ranks.size > 0) return avora;
    return this.csv.ranksFor(seasonStartYear);
  }
}
