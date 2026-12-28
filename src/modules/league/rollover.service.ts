import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { ContractEnd, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { parseSeasonLabel } from '../../utils/season';
import { AverageSalaryService } from '../cap/average-salary.service';
import { CapHoldService } from '../cap/cap-hold.service';
import { HardCapService } from '../cap/hard-cap.service';
import { DraftPicksService } from '../draft/draft.picks.service';
import { HistoryService } from '../history/history.service';
import { TaxHistoryAdminService } from '../tax-history/tax-history-admin.service';
import { LeagueService } from './league.service';
import { eventStart, nextLeagueYearStart, seasonLabel } from './rule-dates';

const HOUR = 3_600_000;

/**
 * V8 item 3: Contract rollover moves the whole league to the new season at
 * once, on the league's own Contract Years Roll Over date (the next season's
 * `leagueYearStart` on its calendar).
 *
 * Each step is safe to run again, and the one that is not (Bird years +1)
 * records when it ran, so a rollover cut short finishes on a later run
 * without doubling anything. The `LeagueRollover` row keeps it to once per
 * league year.
 */
@Injectable()
export class RolloverService {
  private readonly logger = new Logger(RolloverService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly leagues: LeagueService,
    private readonly hardCap: HardCapService,
    private readonly averageSalary: AverageSalaryService,
    private readonly taxHistory: TaxHistoryAdminService,
    private readonly capHolds: CapHoldService,
    private readonly draftPicks: DraftPicksService,
    private readonly history: HistoryService,
  ) {}

  /**
   * Rolls every league whose date has come. A date moved into the past rolls
   * on the next run; a league year already rolled into is never rolled again.
   * Checked every minute, so an event with a time happens at that time.
   */
  @Cron('30 * * * * *', { name: 'league-rollover' })
  async tick(now = new Date()) {
    const leagues = await this.prisma.league.findMany({
      where: { isDeleted: false },
      select: { id: true, season: true },
    });
    for (const league of leagues) {
      const from = parseSeasonLabel(league.season);
      if (from === null) continue;
      try {
        const at = eventStart(
          await nextLeagueYearStart(this.prisma, league.id, from),
        );
        if (now >= at) await this.rollOver(league.id, now);
      } catch (err) {
        this.logger.error(
          `Rollover check failed for league ${league.id}: ${(err as Error).message}`,
        );
      }
    }
  }

  /** Moves one league into its next league year. */
  async rollOver(leagueId: number, now = new Date()) {
    const league = await this.prisma.league.findUniqueOrThrow({
      where: { id: leagueId },
      select: { season: true },
    });
    const from = parseSeasonLabel(league.season);
    if (from === null) return null;
    const to = from + 1;

    const key = {
      leagueId_toSeasonStartYear: { leagueId, toSeasonStartYear: to },
    };
    let run = await this.prisma.leagueRollover.findUnique({ where: key });
    if (run?.finishedAt) return null;
    // A run that failed is tried again, at most once an hour.
    if (run?.error && now.getTime() - run.startedAt.getTime() < HOUR) {
      return null;
    }
    if (!run) {
      try {
        run = await this.prisma.leagueRollover.create({
          data: { leagueId, fromSeasonStartYear: from, toSeasonStartYear: to },
        });
      } catch (err) {
        // Another run claimed it first.
        if (
          err instanceof Prisma.PrismaClientKnownRequestError &&
          err.code === 'P2002'
        )
          return null;
        throw err;
      }
    } else {
      run = await this.prisma.leagueRollover.update({
        where: { id: run.id },
        data: { startedAt: now, error: null },
      });
    }

    try {
      // The new league year has a calendar to read its dates from.
      await this.leagues.copyCalendarForward(leagueId, league.season);

      // Tax Day for the season that ended, and the frozen first-round picks
      // it decides, if the trade deadline job did not record them. Teams
      // already recorded keep their pill.
      const taxDay = await this.taxHistory.recordTaxDay(leagueId, from);
      const freezes = await this.taxHistory.applyPickFreezes(leagueId, from);

      // V8 item 4: contracts whose last season just ended have expired.
      const expired = await this.prisma.contract.updateMany({
        where: { leagueId, endSeasonStartYear: from, endedHow: null },
        data: { endedHow: ContractEnd.expired, endedAt: now },
      });

      // V8 item 4: the season that ended goes into the league's history
      // archive, as it ended, before anything below changes it. A section
      // already saved by an earlier, interrupted run is kept as it was.
      const archived = await this.history.archiveSeason(leagueId, from);

      // Rule 4.6: every team starts the new league year with no hard cap.
      const hardCaps = await this.hardCap.clearForRollover(leagueId, to);

      // V5: last season's salaries, divided by teams × 13.2, grown by 104.5%,
      // locked for the new year. Cap holds below read it.
      await this.averageSalary.lockRollover(leagueId, to);

      // Bird years go up by one for every player on a roster through the
      // season just ended, with the team rostering him now (rights travel
      // with him in a trade). Before the cap holds below read them.
      let birdYearsAdded = 0;
      if (!run.birdYearsAt) {
        await this.prisma.$transaction(async (tx) => {
          birdYearsAdded = await tx.$executeRaw`
            UPDATE "LeaguePlayer"
            SET "birdYears" = "birdYears" + 1, "birdRightsTeamId" = "teamId"
            WHERE "leagueId" = ${leagueId}
              AND "status" = 'rostered'
              AND "teamId" IS NOT NULL`;
          await tx.leagueRollover.update({
            where: { id: run!.id },
            data: { birdYearsAt: now },
          });
        });
      }

      // The league year moves. Every page reads its current season from
      // this label, and years of service are counted against it, so it
      // changes before the cap holds are worked out.
      await this.prisma.league.update({
        where: { id: leagueId },
        data: { season: seasonLabel(to) },
      });

      // Expiring contracts: those players become free agents with their
      // rights held, and their cap holds appear.
      const holds = await this.capHolds.createForNewLeagueYear(leagueId, to);

      // Draft picks: next season's become the current ones and a new future
      // year is added, as many rounds as the league already has.
      const rounds = await this.prisma.draftPick.aggregate({
        where: { leagueId },
        _max: { round: true },
      });
      const picks = rounds._max.round
        ? await this.draftPicks.generate(leagueId, rounds._max.round)
        : null;

      await this.prisma.leagueRollover.update({
        where: { id: run.id },
        data: { finishedAt: new Date() },
      });

      const summary = {
        leagueId,
        season: seasonLabel(to),
        birdYearsAdded,
        capHoldsCreated: holds.created,
        picksCreated: picks?.created ?? 0,
        hardCapsCleared: hardCaps.cleared,
        taxDayRecorded: taxDay.recorded,
        picksFrozen: freezes.frozen,
        contractsExpired: expired.count,
        historySectionsSaved: archived,
      };
      this.logger.log(`League rolled over: ${JSON.stringify(summary)}`);
      return summary;
    } catch (err) {
      await this.prisma.leagueRollover.update({
        where: { id: run.id },
        data: { error: (err as Error).message.slice(0, 1000) },
      });
      this.logger.error(
        `Rollover of league ${leagueId} to ${seasonLabel(to)} failed: ${(err as Error).message}`,
      );
      return null;
    }
  }
}
