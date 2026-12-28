import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { WeekPhase } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { BalldontlieClient } from './balldontlie.client';
import { NbaSyncService } from './nba-sync.service';
import { SettleService } from '../scoring/settle.service';

/**
 * 10am UTC — about 5am Eastern, by which time a west-coast game that tipped
 * off at 10pm Eastern is long finished and balldontlie has its final lines.
 */
const NIGHTLY = '0 10 * * *';

/**
 * Every half hour. A card read during a slate should not be a day behind,
 * and the guard inside the job keeps a quiet half hour cheap.
 */
const REFRESH = '*/30 * * * *';

/** How many nights back to re-pull, to catch a line balldontlie revised. */
const BACKFILL_NIGHTS = 2;

const isoDate = (date: Date) => date.toISOString().slice(0, 10);

/** Midnight UTC on that day, which is how a game date is stored. */
const dateOnly = (day: string) => new Date(`${day}T00:00:00Z`);

const daysAgo = (days: number) => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() - days);
  return date;
};

@Injectable()
export class NbaNightlyService {
  private readonly logger = new Logger(NbaNightlyService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly bdl: BalldontlieClient,
    private readonly syncService: NbaSyncService,
    private readonly settleService: SettleService,
  ) {}

  /**
   * Last night's games and lines, then any league week that has finished.
   *
   * In-process rather than on a queue: it is one job a day, every step of it
   * is safe to repeat, and a missed night is fixed by asking for that date
   * again. A broker would add a thing to keep running for no gain.
   */
  /**
   * Every half hour while games are on.
   *
   * A nightly pull leaves a card a day behind, which is wrong for anyone
   * reading it during a slate. This asks for today's lines and, only when
   * something has actually changed, re-reads the season averages — the
   * averages endpoint is the expensive one, so it is not asked on a quiet
   * half hour.
   */
  @Cron(REFRESH, { name: 'nba-refresh' })
  async refresh() {
    if (!this.bdl.isConfigured) return;

    try {
      const today = isoDate(new Date());
      const before = await this.prisma.playerGameStat.count({
        where: { gameDate: dateOnly(today) },
      });

      await this.syncService.syncGames(today, today);
      await this.syncService.syncStats(today);

      const after = await this.prisma.playerGameStat.count({
        where: { gameDate: dateOnly(today) },
      });

      if (after === before) return;

      const season = await this.seasonForToday();
      if (season !== null) {
        await this.syncService.syncSeasonAverages(season);
      }
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Unknown refresh failure';
      // Swallowed for the same reason the nightly job swallows: an unhandled
      // rejection inside a cron takes the process with it.
      this.logger.error(`Half-hourly refresh failed: ${message}`);
    }
  }

  /** The NBA season today's games belong to, as balldontlie numbers them. */
  private async seasonForToday(): Promise<number | null> {
    const latest = await this.prisma.nbaGame.findFirst({
      orderBy: { date: 'desc' },
      select: { season: true },
    });
    return latest?.season ?? null;
  }

  @Cron(NIGHTLY, { name: 'nba-nightly' })
  async run() {
    if (!this.bdl.isConfigured) {
      // Said once a night at debug rather than warn: a deployment without a
      // key is a normal state before the client's subscription is wired, and
      // a nightly warning would train everyone to ignore warnings.
      this.logger.debug('No balldontlie key configured; nightly sync skipped.');
      return;
    }

    try {
      await this.syncRecentNights();

      // Unconditionally, unlike the half-hourly refresh: that one only
      // re-reads the averages when a line changed today, so a season whose
      // figures were never pulled at all would stay empty through every quiet
      // night. A card falling back to the stored lines is the bug the client
      // reported, and this is what keeps it from coming back.
      const season = await this.seasonForToday();
      if (season !== null) {
        await this.syncService.syncSeasonAverages(season);
        // V6: years of service from the draft year, counting up each season.
        await this.syncService.deriveYearsOfService(season);
      }

      // Before settling: an injury does not affect a result, but the
      // board should be current by the time anyone reads the news.
      await this.syncService.syncInjuries();
      await this.settleFinishedWeeks();
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Unknown nightly failure';
      // Swallowed on purpose: an unhandled rejection inside a cron takes the
      // process with it, and every step has already written its own SyncRun
      // row saying what happened.
      this.logger.error(`Nightly sync failed: ${message}`);
    }

    // V8 item 9: contracts last, on their own, so a slow or failing contract
    // pull never holds up the games, stats or the week's results.
    try {
      await this.syncService.syncContracts();
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Unknown contract failure';
      this.logger.error(`Contract sync failed: ${message}`);
    }
  }

  /**
   * The last couple of nights, not just yesterday.
   *
   * balldontlie does revise a line after the fact, and re-pulling a date
   * replaces the rows rather than adding to them, so the cheapest way to pick
   * up a correction is to ask again.
   */
  private async syncRecentNights() {
    const from = isoDate(daysAgo(BACKFILL_NIGHTS));
    const to = isoDate(daysAgo(1));

    await this.syncService.syncGames(from, to);

    for (let back = BACKFILL_NIGHTS; back >= 1; back -= 1) {
      await this.syncService.syncStats(isoDate(daysAgo(back)));
    }

    this.logger.log(`Synced NBA games and lines for ${from} to ${to}.`);
  }

  /**
   * Settles every finished week in every league that has a schedule.
   *
   * A week is settled the day after it ends, which is what makes the stored
   * snapshot the right answer rather than an approximation: the rosters it
   * reads are still the rosters that played it.
   */
  private async settleFinishedWeeks() {
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);

    // Only leagues with a week actually waiting, so a league between seasons
    // costs nothing.
    const due = await this.prisma.scheduleWeek.findMany({
      where: { isSettled: false, endDate: { lt: today } },
      distinct: ['leagueId', 'seasonStartYear'],
      select: { leagueId: true, seasonStartYear: true },
    });

    for (const row of due) {
      try {
        const result = await this.settleService.settleDue(
          row.leagueId,
          row.seasonStartYear,
        );
        if (result.settled.length) {
          this.logger.log(
            `League ${row.leagueId}: settled week(s) ${result.settled.join(', ')}.`,
          );
        }
      } catch (error) {
        // One league's bad week must not stop the others being settled.
        const message =
          error instanceof Error ? error.message : 'Unknown settle failure';
        this.logger.error(`League ${row.leagueId} settle failed: ${message}`);
      }
    }
  }

  /**
   * What the Super Admin screen shows beside the manual buttons: whether the
   * job has anything to do and when it last did it.
   */
  async status() {
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);

    const [lastGames, lastStats, weeksDue, playoffWeeksDue, lastContracts] =
      await Promise.all([
        this.prisma.syncRun.findFirst({
          where: { job: 'games' },
          orderBy: { startedAt: 'desc' },
        }),
        this.prisma.syncRun.findFirst({
          where: { job: 'stats' },
          orderBy: { startedAt: 'desc' },
        }),
        this.prisma.scheduleWeek.count({
          where: {
            isSettled: false,
            endDate: { lt: today },
            phase: WeekPhase.regular,
          },
        }),
        this.prisma.scheduleWeek.count({
          where: {
            isSettled: false,
            endDate: { lt: today },
            phase: WeekPhase.playoffs,
          },
        }),
        this.prisma.syncRun.findFirst({
          where: { job: 'contracts' },
          orderBy: { startedAt: 'desc' },
        }),
      ]);

    return {
      schedule: NIGHTLY,
      backfillNights: BACKFILL_NIGHTS,
      keyConfigured: this.bdl.isConfigured,
      lastGamesSync: lastGames,
      lastStatsSync: lastStats,
      // V8 item 9: when contracts last synced.
      lastContractSync: lastContracts,
      weeksAwaitingSettlement: weeksDue + playoffWeeksDue,
    };
  }
}
