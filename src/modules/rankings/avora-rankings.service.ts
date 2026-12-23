import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import {
  ContractRankSource,
  Prisma,
  SeasonBlendPreset,
  SyncJob,
  SyncStatus,
} from '@prisma/client';
import { AppError } from '../../common/errors/appError';
import { PrismaService } from '../../prisma/prisma.service';
import { BalldontlieClient } from '../nba/balldontlie.client';
import {
  CATEGORIES,
  Category,
  CategoryWeightSet,
  readWeights,
  SeasonLine,
  STARTING_WEIGHTS,
} from './engine/categories';
import { PlayerScore, scoreSeason } from './engine/score';
import { seasonHonors } from './engine/honors';
import {
  contractRankFor,
  CutoffOptions,
  lockedValues,
  PriorLocked,
} from './engine/contract';
import {
  BLEND_PRESETS,
  blendScores,
  blendSeasons,
  BlendPreset,
} from './engine/blend';
import {
  DEFAULT_PAY_CURVE,
  PayAnchor,
  payCurveProblems,
  payCurvePct,
  placeAnchors,
  minimumAnchorScore,
  MINIMUM_ANCHOR_PER_TEAM,
  readPayCurve,
} from './engine/pay-curve';
import { gScoreWeights, GameLine, weeklyTotals } from './engine/weights';
import type { PayCurveValue } from '../dynamic-fa/engine/ask';

const seasonText = (season: number) =>
  `${season}-${String((season + 1) % 100).padStart(2, '0')}`;

/** The calendar date in New York: the night a run describes. */
export function easternDate(now: Date): Date {
  const day = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  return new Date(`${day}T00:00:00Z`);
}

const isoDay = (date: Date) => date.toISOString().slice(0, 10);

type ZColumns = {
  zPts: number | null;
  zReb: number | null;
  zAst: number | null;
  zStl: number | null;
  zBlk: number | null;
  zFg3m: number | null;
  zTo: number | null;
  zFgPct: number | null;
  zFtPct: number | null;
};

const NULL_Z: ZColumns = {
  zPts: null,
  zReb: null,
  zAst: null,
  zStl: null,
  zBlk: null,
  zFg3m: null,
  zTo: null,
  zFgPct: null,
  zFtPct: null,
};

const round = (value: number, places = 4) =>
  Math.round(value * 10 ** places) / 10 ** places;

function zColumns(z: Record<Category, number>): ZColumns {
  return {
    zPts: round(z.pts),
    zReb: round(z.reb),
    zAst: round(z.ast),
    zStl: round(z.stl),
    zBlk: round(z.blk),
    zFg3m: round(z.fg3m),
    zTo: round(z.to),
    zFgPct: round(z.fgPct),
    zFtPct: round(z.ftPct),
  };
}

/**
 * V7 item 5: the category columns as they count toward the score, capped
 * score × the season's weight, so a row adds up to its score.
 */
function zFromRow(
  row: ZColumns,
  weights: CategoryWeightSet,
): Record<Category, number | null> {
  const w = (value: number | null, category: Category) =>
    value === null ? null : round(value * weights[category], 4);
  return {
    pts: w(row.zPts, 'pts'),
    reb: w(row.zReb, 'reb'),
    ast: w(row.zAst, 'ast'),
    stl: w(row.zStl, 'stl'),
    blk: w(row.zBlk, 'blk'),
    fg3m: w(row.zFg3m, 'fg3m'),
    to: w(row.zTo, 'to'),
    fgPct: w(row.zFgPct, 'fgPct'),
    ftPct: w(row.zFtPct, 'ftPct'),
  };
}

export type RankingSettingsView = {
  poolSize: number;
  poolPasses: number;
  categoryCap: number;
  gameCutoff: number;
  noPriorGameCutoff: number;
  payCurve: PayAnchor[];
  enabledBlendPresets: SeasonBlendPreset[];
  updatedAt: Date | null;
};

/**
 * V6 Phase 1: Avora's own rankings (PDF pages 1-7, 42-43).
 *
 * One global run a night scores every NBA player who has played this season
 * from balldontlie's season averages, ranks them, and works out each one's
 * Contract Rank. The season lock saves each player's locked values when the
 * regular season ends; the launch backfill does the same for the two seasons
 * before, so every league has three seasons of history from day one.
 */
@Injectable()
export class AvoraRankingsService {
  private readonly logger = new Logger(AvoraRankingsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly bdl: BalldontlieClient,
  ) {}

  // ------------------------------------------------------------------
  // Settings
  // ------------------------------------------------------------------

  async settings(): Promise<RankingSettingsView> {
    const row = await this.prisma.rankingSettings.findUnique({
      where: { id: 1 },
    });
    return {
      poolSize: row?.poolSize ?? 300,
      poolPasses: row?.poolPasses ?? 3,
      categoryCap: row?.categoryCap ?? 3,
      gameCutoff: row?.gameCutoff ?? 15,
      noPriorGameCutoff: row?.noPriorGameCutoff ?? 10,
      payCurve: readPayCurve(row?.payCurve ?? DEFAULT_PAY_CURVE),
      enabledBlendPresets: row?.enabledBlendPresets?.length
        ? row.enabledBlendPresets
        : [SeasonBlendPreset.nbaStyle],
      updatedAt: row?.updatedAt ?? null,
    };
  }

  async updateSettings(
    input: Partial<Omit<RankingSettingsView, 'updatedAt'>>,
    userId: number,
  ) {
    const current = await this.settings();
    const next = { ...current, ...input };

    const problems: string[] = [];
    if (!(next.poolSize >= 30 && next.poolSize <= 1000))
      problems.push('Pool size must be between 30 and 1,000.');
    if (!(next.poolPasses >= 1 && next.poolPasses <= 10))
      problems.push('Pool passes must be between 1 and 10.');
    if (!(next.categoryCap > 0 && next.categoryCap <= 10))
      problems.push('The category cap must be above 0 and at most 10.');
    if (!(next.gameCutoff >= 1 && next.gameCutoff <= 82))
      problems.push('The games cutoff must be between 1 and 82.');
    if (
      !(
        next.noPriorGameCutoff >= 1 && next.noPriorGameCutoff <= next.gameCutoff
      )
    )
      problems.push(
        'The no-prior-season cutoff must be at least 1 and no more than the games cutoff.',
      );
    problems.push(...payCurveProblems(next.payCurve));
    if (problems.length > 0) {
      throw new AppError(HttpStatus.BAD_REQUEST, problems.join(' '));
    }

    const presets = [
      ...new Set([SeasonBlendPreset.nbaStyle, ...next.enabledBlendPresets]),
    ];
    const data = {
      poolSize: Math.floor(next.poolSize),
      poolPasses: Math.floor(next.poolPasses),
      categoryCap: next.categoryCap,
      gameCutoff: Math.floor(next.gameCutoff),
      noPriorGameCutoff: Math.floor(next.noPriorGameCutoff),
      payCurve: [...next.payCurve].sort(
        (a, b) => a.perTeam - b.perTeam,
      ) as unknown as Prisma.InputJsonValue,
      enabledBlendPresets: presets,
      updatedById: userId,
    };
    await this.prisma.rankingSettings.upsert({
      where: { id: 1 },
      create: { id: 1, ...data },
      update: data,
    });
    return this.settings();
  }

  private cutoffs(settings: RankingSettingsView): CutoffOptions {
    return {
      gameCutoff: settings.gameCutoff,
      noPriorGameCutoff: settings.noPriorGameCutoff,
    };
  }

  /** The weights a season is scored with: computed ones, else the starting set. */
  async weightsFor(season: number) {
    const row = await this.prisma.categoryWeights.findUnique({
      where: { season },
    });
    return {
      weights: row ? readWeights(row.weights) : { ...STARTING_WEIGHTS },
      source: row?.source ?? 'starting',
      fromSeason: row?.fromSeason ?? null,
    };
  }

  // ------------------------------------------------------------------
  // Seasons
  // ------------------------------------------------------------------

  /** The NBA season the newest stored game belongs to. */
  async currentSeason(): Promise<number | null> {
    const latest = await this.prisma.nbaGame.findFirst({
      orderBy: { date: 'desc' },
      select: { season: true },
    });
    return latest?.season ?? null;
  }

  async isLocked(season: number) {
    const row = await this.prisma.playerSeasonScore.findFirst({
      where: { season, origin: 'lock' },
      select: { id: true },
    });
    return row !== null;
  }

  private async hasSeason(season: number) {
    const row = await this.prisma.playerSeasonScore.findFirst({
      where: { season },
      select: { id: true },
    });
    return row !== null;
  }

  /** Every player who played a season, from the feed's season averages. */
  private async feedLines(season: number): Promise<SeasonLine[]> {
    const lines: SeasonLine[] = [];
    for await (const { rows } of this.bdl.seasonAverages(season)) {
      for (const row of rows) {
        const s = row.stats;
        if (!row.player?.id || !s?.gp) continue;
        lines.push({
          bdlPlayerId: row.player.id,
          gp: s.gp,
          pts: s.pts ?? 0,
          reb: s.reb ?? 0,
          ast: s.ast ?? 0,
          stl: s.stl ?? 0,
          blk: s.blk ?? 0,
          fg3m: s.fg3m ?? 0,
          to: s.tov ?? 0,
          fgm: s.fgm ?? 0,
          fga: s.fga ?? 0,
          ftm: s.ftm ?? 0,
          fta: s.fta ?? 0,
        });
      }
    }
    return lines;
  }

  private async playerIdsByBdl(bdlIds: number[]) {
    const players = await this.prisma.player.findMany({
      where: { bdlPlayerId: { in: bdlIds } },
      select: { id: true, bdlPlayerId: true },
    });
    return new Map(players.map((p) => [p.bdlPlayerId as number, p.id]));
  }

  /** Last season's locked Contract Rank and score, by balldontlie id. */
  private async priorLocked(season: number) {
    const rows = await this.prisma.playerSeasonScore.findMany({
      where: { season: season - 1, contractRank: { not: null } },
      select: {
        bdlPlayerId: true,
        contractRank: true,
        contractScore: true,
        carriedFromSeason: true,
      },
    });
    const map = new Map<number, PriorLocked>();
    for (const row of rows) {
      if (row.contractRank === null || row.contractScore === null) continue;
      map.set(row.bdlPlayerId, {
        season: row.carriedFromSeason ?? season - 1,
        rank: row.contractRank,
        score: row.contractScore,
      });
    }
    return map;
  }

  private async score(season: number) {
    const settings = await this.settings();
    const { weights } = await this.weightsFor(season);
    const lines = await this.feedLines(season);
    const scores = scoreSeason(lines, weights, {
      poolSize: settings.poolSize,
      passes: settings.poolPasses,
      cap: settings.categoryCap,
    });
    return { settings, weights, scores };
  }

  // ------------------------------------------------------------------
  // Jobs
  // ------------------------------------------------------------------

  /**
   * The nightly job (3 AM ET): backfill if it never ran, lock a season whose
   * regular season has ended, otherwise score tonight.
   */
  async nightly(now = new Date()) {
    const season = await this.currentSeason();
    if (season === null) return { skipped: 'No NBA games synced yet.' };

    await this.ensureBackfill(season);
    try {
      await this.ensureHonors();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Honors catch-up failed: ${message}`);
    }

    // A season left unlocked when the next one began.
    const previous = season - 1;
    if (
      !(await this.isLocked(previous)) &&
      (await this.prisma.playerScoreNightly.findFirst({
        where: { season: previous },
        select: { id: true },
      }))
    ) {
      await this.lockSeason(previous);
    }

    if (await this.isLocked(season)) {
      return { skipped: `The ${season} season is locked (offseason).` };
    }

    const result = await this.runNightly(season, now);

    // The regular season is over once a playoff game appears.
    const playoffs = await this.prisma.nbaGame.findFirst({
      where: { season, postseason: true },
      select: { id: true },
    });
    if (playoffs) await this.lockSeason(season);

    return result;
  }

  /** Scores one season tonight and saves the night's rows. */
  async runNightly(season: number, now = new Date()) {
    return this.track(SyncJob.rankings, async (tally) => {
      const runDate = easternDate(now);
      const { settings, scores } = await this.score(season);
      const prior = await this.priorLocked(season);

      const bdlIds = [
        ...new Set([...scores.map((s) => s.bdlPlayerId), ...prior.keys()]),
      ];
      const playerIds = await this.playerIdsByBdl(bdlIds);
      const scored = new Map(scores.map((s) => [s.bdlPlayerId, s]));

      const rows: Prisma.PlayerScoreNightlyCreateManyInput[] = bdlIds.map(
        (bdlPlayerId) => {
          const own = scored.get(bdlPlayerId) ?? null;
          const contract = contractRankFor(
            {
              gp: own?.gp ?? 0,
              rank: own?.rank ?? null,
              score: own?.score ?? null,
            },
            prior.get(bdlPlayerId) ?? null,
            this.cutoffs(settings),
          );
          return {
            runDate,
            season,
            bdlPlayerId,
            playerId: playerIds.get(bdlPlayerId) ?? null,
            gamesPlayed: own?.gp ?? 0,
            ...(own ? zColumns(own.z) : NULL_Z),
            score: own ? round(own.score) : null,
            liveRank: own?.rank ?? null,
            contractRank: contract.rank,
            contractScore:
              contract.score === null ? null : round(contract.score),
            contractSource: contract.source as ContractRankSource,
          };
        },
      );

      await this.prisma.$transaction([
        this.prisma.playerScoreNightly.deleteMany({ where: { runDate } }),
        this.prisma.playerScoreNightly.createMany({ data: rows }),
      ]);
      tally.created = rows.length;
      tally.skipped = rows.filter((r) => r.playerId === null).length;

      return {
        season,
        runDate: isoDay(runDate),
        scored: scores.length,
        saved: rows.length,
        withoutPlayerRow: tally.skipped,
      };
    });
  }

  /**
   * The season lock: each player's Contract Rank and the score behind it,
   * from the final averages. Then the yearly weights for the next season.
   */
  async lockSeason(season: number, origin: 'lock' | 'backfill' = 'lock') {
    const job =
      origin === 'lock' ? SyncJob.rankingLock : SyncJob.rankingBackfill;
    const result = await this.track(job, async (tally) => {
      const { settings, scores } = await this.score(season);
      const prior = await this.priorLocked(season);
      const bdlIds = [
        ...new Set([...scores.map((s) => s.bdlPlayerId), ...prior.keys()]),
      ];
      const playerIds = await this.playerIdsByBdl(bdlIds);
      const scored = new Map<number, PlayerScore>(
        scores.map((s) => [s.bdlPlayerId, s]),
      );

      const rows: Prisma.PlayerSeasonScoreCreateManyInput[] = bdlIds.map(
        (bdlPlayerId) => {
          const own = scored.get(bdlPlayerId) ?? null;
          const locked = lockedValues(
            {
              gp: own?.gp ?? 0,
              rank: own?.rank ?? null,
              score: own?.score ?? null,
            },
            prior.get(bdlPlayerId) ?? null,
            this.cutoffs(settings),
          );
          return {
            season,
            bdlPlayerId,
            playerId: playerIds.get(bdlPlayerId) ?? null,
            gamesPlayed: own?.gp ?? 0,
            score: own ? round(own.score) : null,
            liveRank: own?.rank ?? null,
            ...(own ? zColumns(own.z) : NULL_Z),
            contractRank: locked.contractRank,
            contractScore:
              locked.contractScore === null
                ? null
                : round(locked.contractScore),
            contractSource: locked.contractSource as ContractRankSource,
            carriedFromSeason: locked.carriedFromSeason,
            origin,
          };
        },
      );

      // V6 Phase 3: the season's honors, from the same scores.
      const honors = this.honorRows(season, scores, settings, playerIds);

      await this.prisma.$transaction([
        this.prisma.playerSeasonScore.deleteMany({ where: { season } }),
        this.prisma.playerSeasonScore.createMany({ data: rows }),
        this.prisma.playerHonor.deleteMany({ where: { season } }),
        this.prisma.playerHonor.createMany({ data: honors }),
      ]);
      tally.created = rows.length;
      return { season, origin, saved: rows.length, honors: honors.length };
    });

    if (origin === 'lock') {
      try {
        await this.computeWeights(season);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn(`Yearly weights for ${season} failed: ${message}`);
      }
    }
    return result;
  }

  /** MVFP, All-Fantasy and All-Category rows for one season (PDF page 8). */
  private honorRows(
    season: number,
    scores: PlayerScore[],
    settings: RankingSettingsView,
    playerIds: Map<number, number>,
  ): Prisma.PlayerHonorCreateManyInput[] {
    return seasonHonors(
      scores.map((s) => ({
        bdlPlayerId: s.bdlPlayerId,
        gp: s.gp,
        rank: s.rank,
        raw: s.raw,
      })),
      settings.gameCutoff,
    ).map((h) => ({
      season,
      bdlPlayerId: h.bdlPlayerId,
      playerId: playerIds.get(h.bdlPlayerId) ?? null,
      honor: h.honor,
      category: h.category,
      rank: h.rank,
      value: h.value,
    }));
  }

  /**
   * Honors for every locked season that has none: the seasons locked or
   * backfilled before honors existed. Scores the season again from the
   * feed with its own weights; the locked rows are left as they are.
   */
  async ensureHonors() {
    const [locked, honored] = await Promise.all([
      this.prisma.playerSeasonScore.findMany({
        distinct: ['season'],
        select: { season: true },
      }),
      this.prisma.playerHonor.findMany({
        distinct: ['season'],
        select: { season: true },
      }),
    ]);
    const have = new Set(honored.map((h) => h.season));
    const done: { season: number; honors: number }[] = [];
    for (const { season } of locked) {
      if (have.has(season)) continue;
      const { settings, scores } = await this.score(season);
      const playerIds = await this.playerIdsByBdl(
        scores.map((s) => s.bdlPlayerId),
      );
      const honors = this.honorRows(season, scores, settings, playerIds);
      await this.prisma.$transaction([
        this.prisma.playerHonor.deleteMany({ where: { season } }),
        this.prisma.playerHonor.createMany({ data: honors }),
      ]);
      done.push({ season, honors: honors.length });
    }
    return done;
  }

  /** One-time launch backfill: the two seasons before the current one. */
  async ensureBackfill(currentSeason: number) {
    const done: number[] = [];
    for (const season of [currentSeason - 2, currentSeason - 1]) {
      if (await this.hasSeason(season)) continue;
      await this.lockSeason(season, 'backfill');
      done.push(season);
    }
    return done;
  }

  /** Re-runs the backfill for the two seasons before the current one. */
  async rerunBackfill() {
    const season = await this.currentSeason();
    if (season === null) {
      throw new AppError(
        HttpStatus.FAILED_DEPENDENCY,
        'No NBA games have been synced yet, so there is no current season.',
      );
    }
    const out: unknown[] = [];
    for (const s of [season - 2, season - 1]) {
      if (await this.isLocked(s)) continue;
      out.push(await this.lockSeason(s, 'backfill'));
    }
    return out;
  }

  /**
   * Yearly weights from a locked season's game logs, saved for the next
   * season. Uses the lines this deployment has stored; too few keeps the
   * starting weights.
   */
  async computeWeights(season: number) {
    return this.track(SyncJob.rankingWeights, async (tally) => {
      const settings = await this.settings();
      const pool = await this.prisma.playerSeasonScore.findMany({
        where: { season, score: { not: null }, playerId: { not: null } },
        orderBy: { score: 'desc' },
        take: settings.poolSize,
        select: { playerId: true, bdlPlayerId: true },
      });
      const bdlById = new Map(
        pool.map((p) => [p.playerId as number, p.bdlPlayerId]),
      );

      const stats = await this.prisma.playerGameStat.findMany({
        where: {
          season,
          playerId: { in: [...bdlById.keys()] },
          game: { postseason: false },
        },
        select: {
          playerId: true,
          gameDate: true,
          pts: true,
          reb: true,
          ast: true,
          stl: true,
          blk: true,
          fg3m: true,
          turnover: true,
          fgm: true,
          fga: true,
          ftm: true,
          fta: true,
        },
      });
      const lines: GameLine[] = stats.map((s) => ({
        bdlPlayerId: bdlById.get(s.playerId) as number,
        date: s.gameDate,
        pts: s.pts,
        reb: s.reb,
        ast: s.ast,
        stl: s.stl,
        blk: s.blk,
        fg3m: s.fg3m,
        to: s.turnover,
        fgm: s.fgm,
        fga: s.fga,
        ftm: s.ftm,
        fta: s.fta,
      }));
      const byPlayer = weeklyTotals(lines);
      const weeks = new Map(
        [...byPlayer.entries()].map(([id, map]) => [id, [...map.values()]]),
      );
      const weights = gScoreWeights(weeks);
      tally.updated = lines.length;
      if (!weights) {
        return { season, saved: false, reason: 'Too few game logs.' };
      }
      await this.prisma.categoryWeights.upsert({
        where: { season: season + 1 },
        create: {
          season: season + 1,
          weights,
          source: 'computed',
          fromSeason: season,
        },
        update: { weights, source: 'computed', fromSeason: season },
      });
      return { season: season + 1, saved: true, weights };
    });
  }

  /** Writes a SyncRun row around a job, like the NBA syncs do. */
  private async track<T>(
    job: SyncJob,
    work: (tally: {
      created: number;
      updated: number;
      skipped: number;
    }) => Promise<T>,
  ): Promise<T> {
    if (!this.bdl.isConfigured) {
      throw new AppError(
        HttpStatus.FAILED_DEPENDENCY,
        'No balldontlie API key is configured, so there is nothing to rank from.',
      );
    }
    const started = await this.prisma.syncRun.create({
      data: { job, status: SyncStatus.running },
      select: { id: true },
    });
    const tally = { created: 0, updated: 0, skipped: 0 };
    try {
      const result = await work(tally);
      await this.prisma.syncRun.update({
        where: { id: started.id },
        data: {
          status: SyncStatus.succeeded,
          finishedAt: new Date(),
          ...tally,
        },
      });
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`${job} failed: ${message}`);
      await this.prisma.syncRun.update({
        where: { id: started.id },
        data: {
          status: SyncStatus.failed,
          finishedAt: new Date(),
          error: message.slice(0, 2000),
          ...tally,
        },
      });
      throw error;
    }
  }

  // ------------------------------------------------------------------
  // Reading
  // ------------------------------------------------------------------

  /** The newest nightly run, or null before the first one. */
  async latestRun() {
    const row = await this.prisma.playerScoreNightly.findFirst({
      orderBy: { runDate: 'desc' },
      select: { runDate: true, season: true },
    });
    return row;
  }

  /** The newest locked (or backfilled) season. */
  async latestLockedSeason() {
    const row = await this.prisma.playerSeasonScore.findFirst({
      orderBy: { season: 'desc' },
      select: { season: true },
    });
    return row?.season ?? null;
  }

  /**
   * What owners see (PDF page 43): Live Rank during the regular season, the
   * last locked rank in the offseason.
   */
  async mode(): Promise<
    | { mode: 'live'; season: number; runDate: Date }
    | { mode: 'locked'; season: number }
    | null
  > {
    const run = await this.latestRun();
    if (run && !(await this.isLocked(run.season))) {
      return { mode: 'live', season: run.season, runDate: run.runDate };
    }
    const locked = await this.latestLockedSeason();
    return locked === null ? null : { mode: 'locked', season: locked };
  }

  /** Contract Ranks by player id, for free agency (via RankSource). */
  async contractRanks() {
    const mode = await this.mode();
    if (!mode) return null;
    const rows =
      mode.mode === 'live'
        ? await this.prisma.playerScoreNightly.findMany({
            where: { runDate: mode.runDate, playerId: { not: null } },
            select: { playerId: true, contractRank: true },
          })
        : await this.prisma.playerSeasonScore.findMany({
            where: { season: mode.season, playerId: { not: null } },
            select: { playerId: true, contractRank: true },
          });
    const ranks = new Map<number, number>();
    for (const row of rows) {
      if (row.playerId !== null && row.contractRank !== null) {
        ranks.set(row.playerId, row.contractRank);
      }
    }
    const ref =
      mode.mode === 'live'
        ? `avora:${isoDay(mode.runDate)}`
        : `avora-locked:${mode.season}`;
    const label =
      mode.mode === 'live'
        ? `Avora rankings, ${isoDay(mode.runDate)}`
        : `Avora rankings, ${mode.season}-${String((mode.season + 1) % 100).padStart(2, '0')} locked`;
    return { sourceRef: ref, label, ranks };
  }

  /**
   * V6: Avora contract scores by player id (the score behind each Contract
   * Rank), for team strength. Null when nothing has been ranked yet.
   */
  async contractScores(): Promise<Map<number, number> | null> {
    const mode = await this.mode();
    if (!mode) return null;
    const rows =
      mode.mode === 'live'
        ? await this.prisma.playerScoreNightly.findMany({
            where: { runDate: mode.runDate, playerId: { not: null } },
            select: { playerId: true, contractScore: true },
          })
        : await this.prisma.playerSeasonScore.findMany({
            where: { season: mode.season, playerId: { not: null } },
            select: { playerId: true, contractScore: true },
          });
    const out = new Map<number, number>();
    for (const r of rows) {
      if (r.playerId !== null && r.contractScore !== null) {
        out.set(r.playerId, r.contractScore);
      }
    }
    return out;
  }

  /**
   * The one rank shown on player cards (PDF page 43): Live Rank during the
   * regular season, the last locked rank in the offseason. By player id.
   */
  async shownRanks(): Promise<Map<number, number>> {
    const mode = await this.mode();
    const out = new Map<number, number>();
    if (!mode) return out;
    if (mode.mode === 'live') {
      const rows = await this.prisma.playerScoreNightly.findMany({
        where: { runDate: mode.runDate, playerId: { not: null } },
        select: { playerId: true, liveRank: true },
      });
      for (const r of rows)
        if (r.playerId !== null && r.liveRank !== null)
          out.set(r.playerId, r.liveRank);
    } else {
      const rows = await this.prisma.playerSeasonScore.findMany({
        where: { season: mode.season, playerId: { not: null } },
        select: { playerId: true, contractRank: true },
      });
      for (const r of rows)
        if (r.playerId !== null && r.contractRank !== null)
          out.set(r.playerId, r.contractRank);
    }
    return out;
  }

  /** The ranking table for owners. */
  async list(input: { search?: string; limit?: number; offset?: number }) {
    const mode = await this.mode();
    const settings = await this.settings();
    if (!mode) {
      return {
        mode: null,
        season: null,
        runDate: null,
        weights: STARTING_WEIGHTS,
        gameCutoff: settings.gameCutoff,
        total: 0,
        rows: [],
      };
    }
    const limit = Math.min(500, Math.max(1, input.limit ?? 100));
    const offset = Math.max(0, input.offset ?? 0);
    const search = input.search?.trim();
    const playerWhere = search
      ? { player: { name: { contains: search, mode: 'insensitive' as const } } }
      : {};

    const select = {
      bdlPlayerId: true,
      playerId: true,
      gamesPlayed: true,
      score: true,
      liveRank: true,
      contractRank: true,
      contractScore: true,
      contractSource: true,
      zPts: true,
      zReb: true,
      zAst: true,
      zStl: true,
      zBlk: true,
      zFg3m: true,
      zTo: true,
      zFgPct: true,
      zFtPct: true,
      player: {
        select: {
          id: true,
          name: true,
          position: true,
          headshot: true,
          nbaTeam: { select: { abbreviation: true } },
        },
      },
    } as const;

    const where =
      mode.mode === 'live'
        ? { runDate: mode.runDate, playerId: { not: null }, ...playerWhere }
        : { season: mode.season, playerId: { not: null }, ...playerWhere };
    // Ranked players first, by rank; then the rest.
    const orderBy = [
      { liveRank: { sort: 'asc' as const, nulls: 'last' as const } },
      { contractRank: { sort: 'asc' as const, nulls: 'last' as const } },
    ];

    const [total, rows] =
      mode.mode === 'live'
        ? await Promise.all([
            this.prisma.playerScoreNightly.count({ where }),
            this.prisma.playerScoreNightly.findMany({
              where,
              orderBy,
              take: limit,
              skip: offset,
              select,
            }),
          ])
        : await Promise.all([
            this.prisma.playerSeasonScore.count({ where }),
            this.prisma.playerSeasonScore.findMany({
              where,
              orderBy,
              take: limit,
              skip: offset,
              select,
            }),
          ]);

    const { weights } = await this.weightsFor(mode.season);
    return {
      mode: mode.mode,
      season: mode.season,
      runDate: mode.mode === 'live' ? isoDay(mode.runDate) : null,
      weights,
      gameCutoff: settings.gameCutoff,
      total,
      rows: rows.map((row) => ({
        playerId: row.playerId,
        name: row.player?.name ?? `Player ${row.bdlPlayerId}`,
        position: row.player?.position ?? null,
        team: row.player?.nbaTeam?.abbreviation ?? null,
        headshot: row.player?.headshot ?? null,
        gamesPlayed: row.gamesPlayed,
        // One rank shown (PDF page 43): Live Rank in season, the locked rank
        // in the offseason.
        rank: mode.mode === 'live' ? row.liveRank : row.contractRank,
        score: row.score,
        liveRank: row.liveRank,
        contractRank: row.contractRank,
        contractScore: row.contractScore,
        contractSource: row.contractSource,
        categories: zFromRow(row, weights),
      })),
    };
  }

  /**
   * Which season scores go into his blend (PDF page 6). "This season" is the
   * live season once it counts for him; before that, and in the offseason,
   * his locked seasons.
   */
  private async blendInputFor(
    run: { runDate: Date; season: number } | null,
    live: { score: number | null; contractSource: ContractRankSource } | null,
    seasons: {
      season: number;
      score: number | null;
      contractSource: ContractRankSource;
      carriedFromSeason: number | null;
    }[],
  ) {
    const current = await this.currentSeason();
    const liveCounts =
      live !== null &&
      run !== null &&
      run.season === current &&
      !(await this.isLocked(run.season)) &&
      live.contractSource === ContractRankSource.live;

    // A season's own score counts when it was his own (not carried) and the
    // lock gave him a Contract Rank from it.
    const locked = seasons
      .filter(
        (s) =>
          s.score !== null &&
          s.contractSource === ContractRankSource.live &&
          s.carriedFromSeason === null,
      )
      .map((s) => ({ season: s.season, score: s.score as number }));

    const blendInput =
      current === null
        ? []
        : blendSeasons({
            currentSeason:
              liveCounts || !(await this.isLocked(current))
                ? current
                : current + 1,
            liveCounts,
            liveScore: live?.score ?? null,
            locked,
          });
    return { blendInput, liveCounts };
  }

  /** Pay-curve anchor scores, cached briefly: one pricing pass asks often. */
  private curveCache: { key: string; at: number; scores: number[] } | null =
    null;

  private async curveScores(): Promise<number[]> {
    const mode = await this.mode();
    if (!mode) return [];
    const key =
      mode.mode === 'live'
        ? `live:${isoDay(mode.runDate)}`
        : `locked:${mode.season}`;
    if (
      this.curveCache &&
      this.curveCache.key === key &&
      Date.now() - this.curveCache.at < 60_000
    ) {
      return this.curveCache.scores;
    }
    const rows =
      mode.mode === 'live'
        ? await this.prisma.playerScoreNightly.findMany({
            where: { runDate: mode.runDate, score: { not: null } },
            select: { score: true },
          })
        : await this.prisma.playerSeasonScore.findMany({
            where: { season: mode.season, score: { not: null } },
            select: { score: true },
          });
    const scores = rows.map((r) => r.score as number);
    this.curveCache = { key, at: Date.now(), scores };
    return scores;
  }

  /**
   * V6 Phase 2: his contract value as a share of the cap (PDF pages 6-9):
   * the blended score placed on the pay curve for a league of `teamCount`
   * teams. Null share = unranked (asks his minimum).
   *
   * V7 item 1: `minimumPctOfCap` is his own minimum as a share of the cap.
   * Below the last anchor the share slides to it at 13 players per team.
   */
  async contractValue(
    playerId: number,
    preset: BlendPreset,
    teamCount: number,
    minimumPctOfCap?: number,
  ): Promise<PayCurveValue> {
    const player = await this.prisma.player.findUnique({
      where: { id: playerId },
      select: { bdlPlayerId: true },
    });
    const unranked = (askUsesPreviousSeason: boolean): PayCurveValue => ({
      pctOfCap: null,
      blendedScore: null,
      basis: 'Unranked: asks his minimum',
      askUsesPreviousSeason,
    });
    if (!player || player.bdlPlayerId === null) return unranked(false);

    const run = await this.latestRun();
    const live = run
      ? await this.prisma.playerScoreNightly.findUnique({
          where: {
            runDate_bdlPlayerId: {
              runDate: run.runDate,
              bdlPlayerId: player.bdlPlayerId,
            },
          },
          select: { score: true, contractSource: true },
        })
      : null;
    const seasons = await this.prisma.playerSeasonScore.findMany({
      where: { bdlPlayerId: player.bdlPlayerId },
      select: {
        season: true,
        score: true,
        contractSource: true,
        carriedFromSeason: true,
      },
    });
    const { blendInput, liveCounts } = await this.blendInputFor(
      run,
      live,
      seasons,
    );
    const mode = await this.mode();
    const askUsesPreviousSeason = mode?.mode === 'live' && !liveCounts;
    const blend = blendScores(blendInput, preset);
    if (!blend) return unranked(askUsesPreviousSeason);

    const settings = await this.settings();
    const scores = await this.curveScores();
    const placed = placeAnchors(settings.payCurve, scores, teamCount);
    const minimumAnchor =
      minimumPctOfCap !== undefined
        ? minimumAnchorScore(scores, teamCount)
        : null;
    const pct = payCurvePct(
      blend.score,
      placed,
      minimumAnchor
        ? { score: minimumAnchor.score, pct: minimumPctOfCap as number }
        : null,
    );
    const parts = blend.parts
      .map((p) => `${seasonText(p.season)} ${p.pct}%`)
      .join(' · ');
    return {
      pctOfCap: Math.round(pct * 100) / 100,
      blendedScore: round(blend.score, 3),
      basis: `Blended score ${blend.score.toFixed(2)} (${parts}) → ${pct.toFixed(1)}% of the cap`,
      askUsesPreviousSeason,
    };
  }

  /** One player's ranking history and season blend. */
  async player(playerId: number, preset: BlendPreset = 'nbaStyle') {
    const player = await this.prisma.player.findUnique({
      where: { id: playerId },
      select: { id: true, name: true, bdlPlayerId: true },
    });
    if (!player) throw new AppError(HttpStatus.NOT_FOUND, 'Player not found.');

    const run = await this.latestRun();
    const live =
      run && player.bdlPlayerId !== null
        ? await this.prisma.playerScoreNightly.findUnique({
            where: {
              runDate_bdlPlayerId: {
                runDate: run.runDate,
                bdlPlayerId: player.bdlPlayerId,
              },
            },
          })
        : null;
    const seasons =
      player.bdlPlayerId === null
        ? []
        : await this.prisma.playerSeasonScore.findMany({
            where: { bdlPlayerId: player.bdlPlayerId },
            orderBy: { season: 'desc' },
          });

    const { blendInput, liveCounts } = await this.blendInputFor(
      run,
      live,
      seasons,
    );

    // V7 item 5: each season's category scores carry that season's weights.
    const weightCache = new Map<number, CategoryWeightSet>();
    for (const season of new Set([
      ...(live ? [live.season] : []),
      ...seasons.map((s) => s.season),
    ])) {
      weightCache.set(season, (await this.weightsFor(season)).weights);
    }
    const weightsOf = (season: number) =>
      weightCache.get(season) ?? { ...STARTING_WEIGHTS };

    // The one rank the card shows: Live Rank in season, the locked rank in
    // the offseason, with the matching nine category scores.
    const mode = await this.mode();
    const lockedRow =
      mode?.mode === 'locked'
        ? seasons.find((s) => s.season === mode.season)
        : undefined;
    const shown =
      mode?.mode === 'live' && live
        ? {
            mode: 'live' as const,
            season: live.season,
            rank: live.liveRank,
            score: live.score,
            gamesPlayed: live.gamesPlayed,
            categories: zFromRow(live, weightsOf(live.season)),
          }
        : lockedRow
          ? {
              mode: 'locked' as const,
              season: lockedRow.season,
              rank: lockedRow.contractRank,
              score: lockedRow.score,
              gamesPlayed: lockedRow.gamesPlayed,
              categories: zFromRow(lockedRow, weightsOf(lockedRow.season)),
            }
          : null;

    return {
      playerId: player.id,
      name: player.name,
      shown,
      live: live
        ? {
            season: live.season,
            runDate: isoDay(live.runDate),
            gamesPlayed: live.gamesPlayed,
            score: live.score,
            liveRank: live.liveRank,
            contractRank: live.contractRank,
            contractScore: live.contractScore,
            contractSource: live.contractSource,
            categories: zFromRow(live, weightsOf(live.season)),
          }
        : null,
      seasons: seasons.map((s) => ({
        season: s.season,
        origin: s.origin,
        gamesPlayed: s.gamesPlayed,
        score: s.score,
        liveRank: s.liveRank,
        contractRank: s.contractRank,
        contractScore: s.contractScore,
        contractSource: s.contractSource,
        carriedFromSeason: s.carriedFromSeason,
        categories: zFromRow(s, weightsOf(s.season)),
      })),
      // "Ask based on previous season" while the ask leaves out this season.
      // Only in season: in the offseason the locked season is "this season".
      askUsesPreviousSeason: mode?.mode === 'live' && !liveCounts,
      blend: {
        preset,
        label: BLEND_PRESETS[preset].label,
        ...(blendScores(blendInput, preset) ?? { score: null, parts: [] }),
      },
    };
  }

  /**
   * The pay curve for a league size: anchor positions, their scores and the
   * share of cap. Anchor scores come from live scores in season and the
   * last locked season in the offseason (PDF page 6).
   */
  async payCurve(teamCount: number, salaryCap?: number) {
    const settings = await this.settings();
    const mode = await this.mode();
    let scores: number[] = [];
    if (mode?.mode === 'live') {
      const rows = await this.prisma.playerScoreNightly.findMany({
        where: { runDate: mode.runDate, score: { not: null } },
        select: { score: true },
      });
      scores = rows.map((r) => r.score as number);
    } else if (mode?.mode === 'locked') {
      const rows = await this.prisma.playerSeasonScore.findMany({
        where: { season: mode.season, score: { not: null } },
        select: { score: true },
      });
      scores = rows.map((r) => r.score as number);
    }
    const placed = placeAnchors(settings.payCurve, scores, teamCount);
    const minimum = minimumAnchorScore(scores, teamCount);
    return {
      mode: mode?.mode ?? null,
      season: mode?.season ?? null,
      teamCount,
      salaryCap: salaryCap ?? null,
      anchors: placed.map((a) => ({
        perTeam: a.perTeam,
        position: a.position,
        score: round(a.score, 3),
        pct: a.pct,
        amount: salaryCap ? Math.round((salaryCap * a.pct) / 100) : null,
      })),
      // V7 item 1: the fixed anchor where every player reaches his minimum.
      minimumAnchor: {
        perTeam: MINIMUM_ANCHOR_PER_TEAM,
        position: minimum?.position ?? null,
        score: minimum ? round(minimum.score, 3) : null,
      },
    };
  }

  /** The categories in display order, with their weights for a season. */
  async categories(season: number) {
    const { weights, source, fromSeason } = await this.weightsFor(season);
    return {
      season,
      source,
      fromSeason,
      weights: CATEGORIES.map((key) => ({
        key,
        weight: weights[key],
      })),
    };
  }
}
