import { Injectable } from '@nestjs/common';
import {
  AverageSalaryMethod,
  ContractType,
  DeadMoneyKind,
  LeagueSetupMode,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { parseSeasonLabel } from '../../utils/season';
import {
  NBA_TEAM_COUNT,
  ROSTER_SPOTS_PER_TEAM,
  averageSalaryFrom,
  projectEstimatedAverage,
} from './average-salary';

/** What a screen needs to show the figure and where it came from. */
export type LeagueAverageSalaryView = {
  seasonStartYear: number;
  /** Last season's average — Early Bird re-signings read this one. */
  average: number;
  /** The figure the rules use during the season. */
  estimatedAverage: number;
  /**
   * locked: set at a first season or a rollover and fixed for the year.
   * provisional: this season, not yet locked, worked out from today's books.
   * projected: a future season grown at 104.5% from the last locked one.
   */
  status: 'locked' | 'provisional' | 'projected';
  method: AverageSalaryMethod | null;
  sourceSeasonStartYear: number | null;
  /** Null for a projection, which adds nothing up. */
  totalSalaries: number | null;
  teamCount: number;
  /** teams × 13.2, the divisor. */
  divisor: number;
  /** True when the total is the NBA's starting salaries (a startup league). */
  fromNbaSalaries: boolean;
  lockedAt: Date | null;
};

/**
 * V5 — each league's Average Player Salary, worked out from its own books.
 *
 * Only the arithmetic lives in `average-salary.ts`. This adds the league's
 * salaries up, locks the result at the two moments the client named — a
 * league's first season and each rollover — and reads it back.
 */
@Injectable()
export class AverageSalaryService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Total League Salaries for one season.
   *
   * Counts every active contract on every team and all dead cap from waivers,
   * buyouts and stretches. Leaves out cap holds (a separate table, so they
   * never enter this sum), trade and signing exceptions, offers on hold, and
   * two-way contracts. The Second-Apron repeater charge is dead cap the client
   * asked to flag separately, so it is left out too.
   *
   * Summed in SQL as bigint: a league's payroll passes the 32-bit limit.
   */
  async leagueTotal(leagueId: number, seasonStartYear: number) {
    const [contracts, dead] = await Promise.all([
      this.prisma.$queryRaw<{ total: bigint | null }[]>(Prisma.sql`
        SELECT SUM(cy."capHit")::bigint AS total
        FROM "ContractYear" cy
        JOIN "Contract" c ON c.id = cy."contractId"
        WHERE c."leagueId" = ${leagueId}
          AND c."isActive" = true
          AND c."contractType" <> ${ContractType.twoWay}::"ContractType"
          AND cy."seasonStartYear" = ${seasonStartYear}
      `),
      this.prisma.$queryRaw<{ total: bigint | null }[]>(Prisma.sql`
        SELECT SUM(d."amount")::bigint AS total
        FROM "DeadMoney" d
        WHERE d."leagueId" = ${leagueId}
          AND d."seasonStartYear" = ${seasonStartYear}
          AND d."kind" <> ${DeadMoneyKind.repeaterCharge}::"DeadMoneyKind"
      `),
    ]);

    return Number(contracts[0]?.total ?? 0) + Number(dead[0]?.total ?? 0);
  }

  /**
   * The NBA's starting salaries for a season — what a startup league's first
   * season is measured on, before it has drafted anybody. Read from the
   * Super Admin's contract reference table, the same figures a startup draft
   * hands each player.
   */
  async nbaTotal(seasonStartYear: number) {
    const rows = await this.prisma.$queryRaw<{ total: bigint | null }[]>(
      Prisma.sql`
        SELECT SUM("salary")::bigint AS total
        FROM "PlayerContractReference"
        WHERE "seasonStartYear" = ${seasonStartYear}
      `,
    );
    return Number(rows[0]?.total ?? 0);
  }

  private teamCount(leagueId: number) {
    return this.prisma.team.count({ where: { leagueId } });
  }

  /**
   * Locks a league's first season from its own salaries, with no 104.5%.
   *
   * Called when an import is confirmed. A commissioner may re-import before
   * the deadline, and a re-import replaces every contract, so this replaces
   * the locked figure too rather than keeping the one from the first upload.
   */
  async lockFirstSeason(leagueId: number, seasonStartYear: number) {
    const [total, teamCount] = await Promise.all([
      this.leagueTotal(leagueId, seasonStartYear),
      this.teamCount(leagueId),
    ]);
    return this.write(leagueId, seasonStartYear, {
      method: AverageSalaryMethod.firstSeason,
      sourceSeasonStartYear: seasonStartYear,
      total,
      teamCount,
      grow: false,
      replace: true,
    });
  }

  /**
   * Locks a startup league's first season from the NBA's starting salaries,
   * spread over the NBA's thirty teams. Does nothing until the Super Admin
   * has loaded contracts for that season, and never replaces a figure that is
   * already locked.
   */
  async lockStartupSeason(leagueId: number, seasonStartYear: number) {
    const total = await this.nbaTotal(seasonStartYear);
    if (total <= 0) return null;
    return this.write(leagueId, seasonStartYear, {
      method: AverageSalaryMethod.firstSeason,
      sourceSeasonStartYear: seasonStartYear,
      total,
      teamCount: NBA_TEAM_COUNT,
      grow: false,
      replace: false,
      fromNbaSalaries: true,
    });
  }

  /**
   * At the new league year: add up the season just finished, divide, grow by
   * 104.5%, and lock the result for the new one. Never replaces a figure that
   * is already locked for that year.
   */
  async lockRollover(leagueId: number, newSeasonStartYear: number) {
    const source = newSeasonStartYear - 1;
    const [total, teamCount] = await Promise.all([
      this.leagueTotal(leagueId, source),
      this.teamCount(leagueId),
    ]);
    return this.write(leagueId, newSeasonStartYear, {
      method: AverageSalaryMethod.rollover,
      sourceSeasonStartYear: source,
      total,
      teamCount,
      grow: true,
      replace: false,
    });
  }

  private async write(
    leagueId: number,
    seasonStartYear: number,
    input: {
      method: AverageSalaryMethod;
      sourceSeasonStartYear: number;
      total: number;
      teamCount: number;
      grow: boolean;
      replace: boolean;
      fromNbaSalaries?: boolean;
    },
  ) {
    const figures = averageSalaryFrom(input.total, input.teamCount, input.grow);
    const data = {
      method: input.method,
      sourceSeasonStartYear: input.sourceSeasonStartYear,
      totalSalaries: BigInt(Math.round(input.total)),
      teamCount: input.teamCount,
      average: figures.average,
      estimatedAverage: figures.estimatedAverage,
      fromNbaSalaries: input.fromNbaSalaries ?? false,
      lockedAt: new Date(),
    };

    return this.prisma.leagueAverageSalary.upsert({
      where: { leagueId_seasonStartYear: { leagueId, seasonStartYear } },
      create: { leagueId, seasonStartYear, ...data },
      // A locked figure stays put for the league year unless the caller is
      // the one case that may replace it: a re-confirmed first-season import.
      update: input.replace ? data : {},
    });
  }

  /**
   * The league's figure for one season, for the rules and for every screen.
   *
   * A locked row wins. A future season with an earlier locked row is grown
   * from it at 104.5% a year. Otherwise the current season is worked out from
   * today's books, marked provisional — and a startup league whose NBA
   * salaries are in is locked on the spot, which is what "lock it once the
   * league is created" means for a league created before they were.
   */
  async forLeague(
    leagueId: number,
    seasonStartYear: number,
  ): Promise<LeagueAverageSalaryView> {
    const locked = await this.prisma.leagueAverageSalary.findUnique({
      where: { leagueId_seasonStartYear: { leagueId, seasonStartYear } },
    });
    if (locked) return this.view(locked);

    const earlier = await this.prisma.leagueAverageSalary.findFirst({
      where: { leagueId, seasonStartYear: { lt: seasonStartYear } },
      orderBy: { seasonStartYear: 'desc' },
    });

    const league = await this.prisma.league.findUnique({
      where: { id: leagueId },
      select: { season: true, settings: { select: { setupMode: true } } },
    });
    const currentSeason = parseSeasonLabel(league?.season ?? '');
    const teamCount = await this.teamCount(leagueId);

    if (earlier && seasonStartYear > earlier.seasonStartYear) {
      return {
        seasonStartYear,
        average: earlier.average,
        estimatedAverage: projectEstimatedAverage(
          earlier.estimatedAverage,
          seasonStartYear - earlier.seasonStartYear,
        ),
        status: 'projected',
        method: null,
        sourceSeasonStartYear: earlier.seasonStartYear,
        totalSalaries: null,
        teamCount,
        divisor: teamCount * ROSTER_SPOTS_PER_TEAM,
        fromNbaSalaries: false,
        lockedAt: null,
      };
    }

    const isStartup = league?.settings?.setupMode === LeagueSetupMode.startup;
    const leagueTotal = await this.leagueTotal(leagueId, seasonStartYear);

    // A startup league that has not drafted yet has no books of its own; the
    // NBA's starting salaries stand in, and are locked as soon as they exist.
    if (isStartup && leagueTotal === 0 && seasonStartYear === currentSeason) {
      const startup = await this.lockStartupSeason(leagueId, seasonStartYear);
      if (startup) return this.view(startup);
    }

    const figures = averageSalaryFrom(leagueTotal, teamCount, false);
    return {
      seasonStartYear,
      average: figures.average,
      estimatedAverage: figures.estimatedAverage,
      status: 'provisional',
      method: null,
      sourceSeasonStartYear: seasonStartYear,
      totalSalaries: leagueTotal,
      teamCount,
      divisor: teamCount * ROSTER_SPOTS_PER_TEAM,
      fromNbaSalaries: false,
      lockedAt: null,
    };
  }

  private view(row: {
    seasonStartYear: number;
    average: number;
    estimatedAverage: number;
    method: AverageSalaryMethod;
    sourceSeasonStartYear: number;
    totalSalaries: bigint;
    teamCount: number;
    fromNbaSalaries: boolean;
    lockedAt: Date;
  }): LeagueAverageSalaryView {
    return {
      seasonStartYear: row.seasonStartYear,
      average: row.average,
      estimatedAverage: row.estimatedAverage,
      status: 'locked',
      method: row.method,
      sourceSeasonStartYear: row.sourceSeasonStartYear,
      totalSalaries: Number(row.totalSalaries),
      teamCount: row.teamCount,
      divisor: row.teamCount * ROSTER_SPOTS_PER_TEAM,
      fromNbaSalaries: row.fromNbaSalaries,
      lockedAt: row.lockedAt,
    };
  }
}
