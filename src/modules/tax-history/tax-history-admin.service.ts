import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import {
  DeadMoneyKind,
  PickFreezeReason,
  TaxSeasonSource,
  TaxSeasonStatus,
} from '@prisma/client';
import { AppError } from '../../common/errors/appError';
import { PrismaService } from '../../prisma/prisma.service';
import { parseSeasonLabel } from '../../utils/season';
import { CapService } from '../cap/cap.service';
import {
  pillFromSalary,
  repeaterCharge,
  taxStanding,
  taxWindow,
  type TaxPill,
} from '../cap/tax-history.rules';
import {
  freezeFor,
  pickToFreeze,
  secondApronClock,
} from '../draft/pick-freeze.rules';
import { PILL_TO_STATUS, TaxHistoryService } from '../cap/tax-history.service';
import { deadlinePassed, findTradeDeadline } from '../league/trade-deadline';
import { NewsPublisher } from '../news/news.publisher';
import type { TaxHistoryPillDto } from './dto/save-tax-history.dto';

/** How a pill reads in the activity log, the way the editor labels it. */
const PILL_LABEL: Record<TaxSeasonStatus, string> = {
  under: 'Under',
  overTax: 'Over tax',
  overSecondApron: 'Over 2nd apron',
};

const shortSeason = (start: number) =>
  `${String(start % 100).padStart(2, '0')}-${String((start + 1) % 100).padStart(2, '0')}`;

/**
 * V5 — writes the Repeat Taxpayer history.
 *
 * Two writers. Avora records every team on Tax Day (the league's trade
 * deadline) and keeps doing so every season. A commissioner, or the Super
 * Admin, edits the pills: freely until the import deadline, and after it as
 * an override that is posted to the league activity log for every owner.
 */
@Injectable()
export class TaxHistoryAdminService {
  private readonly logger = new Logger(TaxHistoryAdminService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cap: CapService,
    private readonly history: TaxHistoryService,
    private readonly news: NewsPublisher,
  ) {}

  /** The league year a league is in. */
  private async seasonOf(leagueId: number) {
    const league = await this.prisma.league.findFirst({
      where: { id: leagueId, isDeleted: false },
      select: { season: true, settings: { select: { importDeadline: true } } },
    });
    if (!league) {
      throw new AppError(HttpStatus.NOT_FOUND, 'League not found');
    }
    return {
      season: league.season,
      seasonStartYear:
        parseSeasonLabel(league.season) ?? new Date().getUTCFullYear(),
      importDeadline: league.settings?.importDeadline ?? null,
    };
  }

  /**
   * Saves one team's pills from the Salary Management editor.
   *
   * Only the four seasons the editor shows can be written (the current season
   * and the three before it); an older one no longer counts. The current
   * season's pill is normally Tax Day's, and an edit to it is a correction.
   */
  async save(
    leagueId: number,
    teamId: number,
    pills: TaxHistoryPillDto[],
    userId: number,
  ) {
    const { seasonStartYear, importDeadline } = await this.seasonOf(leagueId);
    const window = taxWindow(seasonStartYear);

    const team = await this.prisma.team.findFirst({
      where: { id: teamId, leagueId },
      select: { id: true, name: true, abbr: true, logo: true },
    });
    if (!team) {
      throw new AppError(HttpStatus.NOT_FOUND, 'Team not found');
    }

    const seen = new Set<number>();
    for (const pill of pills) {
      if (!window.includes(pill.seasonStartYear)) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          `Only ${shortSeason(window[0])} through ${shortSeason(window[window.length - 1])} can be edited.`,
        );
      }
      if (seen.has(pill.seasonStartYear)) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          `${shortSeason(pill.seasonStartYear)} is listed twice.`,
        );
      }
      seen.add(pill.seasonStartYear);
    }

    const existing = await this.prisma.teamTaxSeason.findMany({
      where: { teamId, seasonStartYear: { in: window } },
      select: { seasonStartYear: true, status: true },
    });
    const before = new Map(
      existing.map((row) => [row.seasonStartYear, row.status]),
    );

    const changes = pills.filter(
      (pill) => (before.get(pill.seasonStartYear) ?? null) !== pill.status,
    );
    const isOverride = importDeadline !== null && importDeadline < new Date();

    await this.prisma.$transaction(async (tx) => {
      for (const pill of changes) {
        if (pill.status === null) {
          await tx.teamTaxSeason.deleteMany({
            where: { teamId, seasonStartYear: pill.seasonStartYear },
          });
          continue;
        }
        await tx.teamTaxSeason.upsert({
          where: {
            teamId_seasonStartYear: {
              teamId,
              seasonStartYear: pill.seasonStartYear,
            },
          },
          create: {
            leagueId,
            teamId,
            seasonStartYear: pill.seasonStartYear,
            status: pill.status,
            source: TaxSeasonSource.commissioner,
            updatedById: userId,
          },
          update: {
            status: pill.status,
            source: TaxSeasonSource.commissioner,
            // A commissioner's pill has no payroll behind it.
            teamSalary: null,
            updatedById: userId,
          },
        });
      }

      // After the import deadline every change is an override, recorded and
      // posted so all owners can see it.
      if (isOverride && changes.length > 0) {
        let firstId: number | null = null;
        for (const pill of changes) {
          const row = await tx.taxHistoryOverride.create({
            data: {
              leagueId,
              teamId,
              seasonStartYear: pill.seasonStartYear,
              fromStatus: before.get(pill.seasonStartYear) ?? null,
              toStatus: pill.status,
              changedById: userId,
            },
            select: { id: true },
          });
          firstId ??= row.id;
        }

        const summary = changes
          .sort((a, b) => a.seasonStartYear - b.seasonStartYear)
          .map((pill) => {
            const from = before.get(pill.seasonStartYear);
            return `${shortSeason(pill.seasonStartYear)}: ${from ? PILL_LABEL[from] : 'Not set'} → ${pill.status ? PILL_LABEL[pill.status] : 'Not set'}`;
          })
          .join(' · ');

        await this.news.publishTaxHistoryOverride(tx, {
          leagueId,
          overrideId: firstId as number,
          team: {
            teamId: team.id,
            name: team.name,
            abbr: team.abbr,
            logo: team.logo,
          },
          summary: `Repeat Taxpayer history override — ${summary}`,
        });
      }
    });

    const history = await this.history.forTeam(
      leagueId,
      teamId,
      seasonStartYear,
    );
    return {
      ...history,
      changed: changes.length,
      loggedAsOverride: isOverride && changes.length > 0,
    };
  }

  /**
   * Tax Day: where every team stands at the trade deadline.
   *
   * Records Under, Over Tax or Over 2nd Apron from each team's salary at that
   * moment, and charges the Second-Apron repeater dead cap on the following
   * season. Writes only the teams with no pill for the season yet, so running
   * it again changes nothing, and a commissioner's correction is never
   * overwritten.
   */
  async recordTaxDay(leagueId: number, seasonStartYear: number) {
    const cap = await this.cap.forLeague(leagueId, seasonStartYear);
    if (!cap.isSet) return { recorded: 0, charged: 0 };

    const teams = await this.prisma.team.findMany({
      where: { leagueId },
      select: { id: true },
    });
    const already = new Set(
      (
        await this.prisma.teamTaxSeason.findMany({
          where: { leagueId, seasonStartYear },
          select: { teamId: true },
        })
      ).map((row) => row.teamId),
    );
    const pending = teams.filter((team) => !already.has(team.id));
    if (pending.length === 0) return { recorded: 0, charged: 0 };

    const [years, dead, history] = await Promise.all([
      this.prisma.contractYear.findMany({
        where: { seasonStartYear, contract: { leagueId, isActive: true } },
        select: { capHit: true, contract: { select: { teamId: true } } },
      }),
      this.prisma.deadMoney.groupBy({
        by: ['teamId'],
        where: { leagueId, seasonStartYear },
        _sum: { amount: true },
      }),
      // The four seasons before this one, for the repeater charge (V6: the
      // league year's own window now includes this season).
      this.history.forLeague(leagueId, seasonStartYear - 1),
    ]);

    // Tax Day reads the luxury tax and the aprons, so this is contracts and
    // dead money only. V6 — cap holds count toward cap room, never the tax.
    const salary = new Map<number, number>();
    const add = (teamId: number, amount: number) =>
      salary.set(teamId, (salary.get(teamId) ?? 0) + amount);
    for (const year of years) add(year.contract.teamId, year.capHit);
    for (const row of dead) add(row.teamId, row._sum.amount ?? 0);

    let charged = 0;
    await this.prisma.$transaction(async (tx) => {
      for (const team of pending) {
        const teamSalary = salary.get(team.id) ?? 0;
        const pill: TaxPill = pillFromSalary(teamSalary, cap);

        await tx.teamTaxSeason.create({
          data: {
            leagueId,
            teamId: team.id,
            seasonStartYear,
            status: PILL_TO_STATUS[pill],
            source: TaxSeasonSource.taxDay,
            teamSalary,
          },
        });

        const previous = history.get(team.id)?.pills.map((p) => p.status);
        const amount = repeaterCharge(teamSalary, cap, previous ?? []);
        if (amount <= 0) continue;

        // Charged on the following season, and it stays for that season
        // even if the team later gets under the apron.
        const next = seasonStartYear + 1;
        const existing = await tx.deadMoney.findFirst({
          where: {
            leagueId,
            teamId: team.id,
            seasonStartYear: next,
            kind: DeadMoneyKind.repeaterCharge,
          },
          select: { id: true },
        });
        if (existing) continue;
        await tx.deadMoney.create({
          data: {
            leagueId,
            teamId: team.id,
            playerId: null,
            seasonStartYear: next,
            amount,
            kind: DeadMoneyKind.repeaterCharge,
          },
        });
        charged += 1;
      }
    });

    return { recorded: pending.length, charged };
  }

  /**
   * V6 5.5 — frozen first-round picks, checked at Tax Day from the recorded
   * pills (see pick-freeze.rules). Runs after the season's pills are written
   * and is safe to run again: a team already frozen for this season gets no
   * second pick, and the unfreeze clocks read only recorded Tax Days.
   */
  async applyPickFreezes(leagueId: number, seasonStartYear: number) {
    const [teams, rows, frozen, open] = await Promise.all([
      this.prisma.team.findMany({ where: { leagueId }, select: { id: true } }),
      this.prisma.teamTaxSeason.findMany({
        where: { leagueId, seasonStartYear: { lte: seasonStartYear } },
        select: { teamId: true, seasonStartYear: true, status: true },
      }),
      this.prisma.draftPick.findMany({
        where: { leagueId, frozenInSeason: { not: null }, usedAt: null },
        select: {
          id: true,
          currentTeamId: true,
          frozenInSeason: true,
          frozenReason: true,
          movedToEndOfRound: true,
        },
      }),
      this.prisma.draftPick.findMany({
        where: { leagueId, round: 1, usedAt: null, frozenInSeason: null },
        select: {
          id: true,
          currentTeamId: true,
          round: true,
          seasonStartYear: true,
          frozenInSeason: true,
          usedAt: true,
        },
      }),
    ]);

    const pills = new Map<number, Map<number, TaxPill>>();
    for (const row of rows) {
      const seasons = pills.get(row.teamId) ?? new Map<number, TaxPill>();
      seasons.set(row.seasonStartYear, row.status as TaxPill);
      pills.set(row.teamId, seasons);
    }

    const result = { frozen: 0, unfrozen: 0, movedToEnd: 0 };
    await this.prisma.$transaction(async (tx) => {
      for (const team of teams) {
        const pillOf = (season: number) =>
          pills.get(team.id)?.get(season) ?? null;
        const standing = taxStanding(taxWindow(seasonStartYear).map(pillOf));
        const owned = open.filter((pick) => pick.currentTeamId === team.id);

        for (const pick of frozen) {
          if (pick.currentTeamId !== team.id) continue;
          const reason = pick.frozenReason ?? PickFreezeReason.secondApron;
          let unfreeze = false;
          if (reason === PickFreezeReason.repeatTaxpayer) {
            // Every Repeat Taxpayer freeze lifts at once at the deadline
            // where the team stops being one.
            unfreeze = !standing.isRepeater;
          } else if (!pick.movedToEndOfRound) {
            const clock = secondApronClock(pick.frozenInSeason!, pillOf);
            if (clock.moveToEnd) {
              await tx.draftPick.update({
                where: { id: pick.id },
                data: { movedToEndOfRound: true },
              });
              result.movedToEnd += 1;
            } else {
              unfreeze = clock.unfreeze;
            }
          }
          if (unfreeze) {
            await tx.draftPick.update({
              where: { id: pick.id },
              data: {
                frozenInSeason: null,
                frozenReason: null,
                movedToEndOfRound: false,
              },
            });
            result.unfrozen += 1;
          }
        }

        // One pick a season: a team frozen for this season already is done,
        // and one that triggers both freezes counts it as second-apron.
        const done = frozen.some(
          (pick) =>
            pick.currentTeamId === team.id &&
            pick.frozenInSeason === seasonStartYear,
        );
        const reason = done
          ? null
          : freezeFor(pillOf(seasonStartYear), standing.isRepeater);
        const target = reason ? pickToFreeze(owned) : null;
        if (reason && target) {
          await tx.draftPick.update({
            where: { id: target.id },
            data: {
              frozenInSeason: seasonStartYear,
              frozenReason: PickFreezeReason[reason],
            },
          });
          result.frozen += 1;
        }
      }
    });
    return result;
  }

  /** Tax Day for a league's current season, if its deadline has passed. */
  async recordIfDeadlinePassed(leagueId: number) {
    const { season, seasonStartYear } = await this.seasonOf(leagueId);
    const deadline = await findTradeDeadline(this.prisma, leagueId, season);
    if (!deadline || !deadlinePassed(deadline)) {
      return { recorded: 0, charged: 0, frozen: 0, unfrozen: 0, movedToEnd: 0 };
    }
    const taxDay = await this.recordTaxDay(leagueId, seasonStartYear);
    const picks = await this.applyPickFreezes(leagueId, seasonStartYear);
    return { ...taxDay, ...picks };
  }

  /**
   * Checks every league each hour, so Tax Day is recorded within the hour of
   * the trade deadline without anyone pressing anything. Leagues already
   * recorded do nothing.
   */
  @Cron(CronExpression.EVERY_HOUR, { name: 'tax-day' })
  async recordDueTaxDays() {
    const leagues = await this.prisma.league.findMany({
      where: { isDeleted: false },
      select: { id: true },
    });
    for (const league of leagues) {
      try {
        const result = await this.recordIfDeadlinePassed(league.id);
        if (result.recorded > 0) {
          this.logger.log(
            `Tax Day recorded for league ${league.id}: ${result.recorded} teams, ${result.charged} repeater charges`,
          );
        }
        if (result.frozen + result.unfrozen + result.movedToEnd > 0) {
          this.logger.log(
            `Frozen picks for league ${league.id}: ${result.frozen} frozen, ${result.unfrozen} unfrozen, ${result.movedToEnd} moved to end of round`,
          );
        }
      } catch (error) {
        // One league's bad data must not stop the rest being recorded.
        this.logger.error(
          `Tax Day failed for league ${league.id}`,
          error instanceof Error ? error.stack : String(error),
        );
      }
    }
  }
}
