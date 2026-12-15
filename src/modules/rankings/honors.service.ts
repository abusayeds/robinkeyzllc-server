import { HttpStatus, Injectable } from '@nestjs/common';
import { HonorType, Prisma } from '@prisma/client';
import { AppError } from '../../common/errors/appError';
import { PrismaService } from '../../prisma/prisma.service';
import { parseSeasonLabel, seasonLabel } from '../../utils/season';
import {
  HONOR_CATEGORIES,
  honorLabel,
  honorsEligible,
  type HonorKind,
} from './engine/honors';

/** One honor as a league sees it. */
export type LeagueHonor = {
  playerId: number;
  season: number;
  honor: HonorKind;
  category: string;
  rank: number | null;
  value: number | null;
  /** Avora's own, or entered by the commissioner for a season before Avora. */
  source: 'avora' | 'league';
};

/**
 * V6 Phase 3: honors as one league sees them (PDF page 8).
 *
 * Avora's honors are global. A commissioner can enter honors for seasons
 * before the league joined Avora; for that league, a season with any entry
 * replaces Avora's honors for that season, eligibility included. From the
 * league's first Avora season on, honors are Avora's and can't be edited.
 */
@Injectable()
export class HonorsService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * The league's first Avora season. `League.season` is set when the league
   * is created and never moves, so it is that season.
   */
  async firstSeason(leagueId: number): Promise<number> {
    const league = await this.prisma.league.findUnique({
      where: { id: leagueId },
      select: { season: true, createdAt: true },
    });
    if (!league) throw new AppError(HttpStatus.NOT_FOUND, 'League not found.');
    return (
      parseSeasonLabel(league.season) ??
      // Before a July start, a date belongs to the season that began the
      // autumn before.
      (league.createdAt.getUTCMonth() >= 6
        ? league.createdAt.getUTCFullYear()
        : league.createdAt.getUTCFullYear() - 1)
    );
  }

  /**
   * Honors for these players, as the league sees them (Avora's with no
   * league). Players with none are left out of the map.
   */
  async forPlayers(
    leagueId: number | null,
    playerIds: number[],
  ): Promise<Map<number, LeagueHonor[]>> {
    const out = new Map<number, LeagueHonor[]>();
    if (playerIds.length === 0) return out;

    const avora = await this.prisma.playerHonor.findMany({
      where: { playerId: { in: playerIds } },
      select: {
        playerId: true,
        season: true,
        honor: true,
        category: true,
        rank: true,
        value: true,
      },
    });

    // Seasons this league replaced with its own entries.
    let replaced = new Set<number>();
    let prior: LeagueHonor[] = [];
    if (leagueId !== null) {
      const [seasons, rows] = await Promise.all([
        this.prisma.leaguePriorHonor.findMany({
          where: { leagueId },
          distinct: ['season'],
          select: { season: true },
        }),
        this.prisma.leaguePriorHonor.findMany({
          where: { leagueId, playerId: { in: playerIds } },
          select: { playerId: true, season: true, honor: true, category: true },
        }),
      ]);
      replaced = new Set(seasons.map((s) => s.season));
      prior = rows.map((r) => ({
        ...r,
        honor: r.honor as HonorKind,
        rank: null,
        value: null,
        source: 'league' as const,
      }));
    }

    const add = (h: LeagueHonor) => {
      const list = out.get(h.playerId) ?? [];
      list.push(h);
      out.set(h.playerId, list);
    };
    for (const h of avora) {
      if (h.playerId === null || replaced.has(h.season)) continue;
      add({
        playerId: h.playerId,
        season: h.season,
        honor: h.honor as HonorKind,
        category: h.category,
        rank: h.rank,
        value: h.value,
        source: 'avora',
      });
    }
    for (const h of prior) add(h);
    return out;
  }

  /** Players eligible for the supermax and 30% rookie max, for a season. */
  async eligibleSet(
    leagueId: number,
    seasonStartYear: number,
    playerIds: number[],
  ): Promise<Set<number>> {
    const honors = await this.forPlayers(leagueId, playerIds);
    const out = new Set<number>();
    for (const [playerId, list] of honors) {
      if (honorsEligible(list, seasonStartYear)) out.add(playerId);
    }
    return out;
  }

  async isEligible(
    leagueId: number,
    playerId: number,
    seasonStartYear: number,
  ) {
    return (await this.eligibleSet(leagueId, seasonStartYear, [playerId])).has(
      playerId,
    );
  }

  /** The Awards tab: every honor he has, newest first, with labels. */
  async awards(playerId: number, leagueId: number | null) {
    const list =
      (await this.forPlayers(leagueId, [playerId])).get(playerId) ?? [];
    return list
      .sort(
        (a, b) =>
          b.season - a.season ||
          ORDER.indexOf(a.honor) - ORDER.indexOf(b.honor) ||
          a.category.localeCompare(b.category),
      )
      .map((h) => ({
        season: h.season,
        seasonLabel: seasonLabel(h.season),
        honor: h.honor,
        category: h.category,
        label: honorLabel(h.honor, h.category),
        rank: h.rank,
        value: h.value,
        source: h.source,
      }));
  }

  // ------------------------------------------------------------------
  // The commissioner's prior honors
  // ------------------------------------------------------------------

  async listPrior(leagueId: number) {
    const [firstSeason, rows] = await Promise.all([
      this.firstSeason(leagueId),
      this.prisma.leaguePriorHonor.findMany({
        where: { leagueId },
        orderBy: [{ season: 'desc' }, { honor: 'asc' }, { id: 'asc' }],
        select: {
          id: true,
          season: true,
          honor: true,
          category: true,
          createdAt: true,
          player: {
            select: { id: true, name: true, position: true, headshot: true },
          },
        },
      }),
    ]);
    return {
      firstSeason,
      firstSeasonLabel: seasonLabel(firstSeason),
      // Seasons a commissioner can enter: the ten before the league's first.
      seasons: Array.from({ length: 10 }, (_, i) => firstSeason - 1 - i),
      honors: rows.map((r) => ({
        id: r.id,
        season: r.season,
        seasonLabel: seasonLabel(r.season),
        honor: r.honor,
        category: r.category,
        label: honorLabel(r.honor as HonorKind, r.category),
        player: r.player,
      })),
    };
  }

  async addPrior(
    leagueId: number,
    userId: number,
    input: {
      playerId: number;
      season: number;
      honor: HonorType;
      category?: string;
    },
  ) {
    const firstSeason = await this.firstSeason(leagueId);
    if (input.season >= firstSeason) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        `Honors from ${seasonLabel(firstSeason)} on are Avora's own and can't be entered.`,
      );
    }
    const category =
      input.honor === HonorType.allCategory ? (input.category ?? '') : '';
    if (
      input.honor === HonorType.allCategory &&
      !(HONOR_CATEGORIES as string[]).includes(category)
    ) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'Pick the category for an All-Category honor.',
      );
    }
    const player = await this.prisma.player.findUnique({
      where: { id: input.playerId },
      select: { id: true },
    });
    if (!player) throw new AppError(HttpStatus.NOT_FOUND, 'Player not found.');

    // One MVFP and one spot per All-Fantasy team slot is the NBA's shape,
    // but a migrating league's records may differ, so only exact
    // duplicates are refused.
    try {
      await this.prisma.leaguePriorHonor.create({
        data: {
          leagueId,
          playerId: input.playerId,
          season: input.season,
          honor: input.honor,
          category,
          createdById: userId,
        },
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new AppError(
          HttpStatus.CONFLICT,
          'That honor is already entered for him that season.',
        );
      }
      throw error;
    }
    return this.listPrior(leagueId);
  }

  async removePrior(leagueId: number, id: number) {
    const row = await this.prisma.leaguePriorHonor.findFirst({
      where: { id, leagueId },
      select: { id: true },
    });
    if (!row) throw new AppError(HttpStatus.NOT_FOUND, 'Honor not found.');
    await this.prisma.leaguePriorHonor.delete({ where: { id } });
    return this.listPrior(leagueId);
  }
}

const ORDER: HonorKind[] = [
  'mvfp',
  'allFantasy1',
  'allFantasy2',
  'allFantasy3',
  'allCategory',
];
