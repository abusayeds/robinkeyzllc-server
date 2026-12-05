import { Injectable } from '@nestjs/common';
import { TaxSeasonSource, TaxSeasonStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  taxStanding,
  taxWindow,
  type TaxPill,
  type TaxStanding,
} from './tax-history.rules';

export type TaxHistoryPill = {
  seasonStartYear: number;
  /** Null when nothing was recorded or entered for that season. */
  status: TaxPill | null;
  source: TaxSeasonSource | null;
};

export type TeamTaxHistory = TaxStanding & {
  teamId: number;
  /** The previous four seasons, oldest first. */
  pills: TaxHistoryPill[];
};

/**
 * V5 — reads each team's Repeat Taxpayer history.
 *
 * Lives in the global cap module beside the tiers: trades, the salary
 * overview and the owner's contracts page all need to know whether a team is
 * a Repeat Taxpayer, and they have to get the same answer. Writing the
 * history (Tax Day, the commissioner's editor) is the tax-history module's.
 */
@Injectable()
export class TaxHistoryService {
  constructor(private readonly prisma: PrismaService) {}

  /** Every team's history for a league year, by team id. */
  async forLeague(
    leagueId: number,
    seasonStartYear: number,
  ): Promise<Map<number, TeamTaxHistory>> {
    const window = taxWindow(seasonStartYear);
    const [teams, rows] = await Promise.all([
      this.prisma.team.findMany({
        where: { leagueId },
        select: { id: true },
      }),
      this.prisma.teamTaxSeason.findMany({
        where: { leagueId, seasonStartYear: { in: window } },
        select: {
          teamId: true,
          seasonStartYear: true,
          status: true,
          source: true,
        },
      }),
    ]);

    const byTeam = new Map<number, Map<number, (typeof rows)[number]>>();
    for (const row of rows) {
      const seasons =
        byTeam.get(row.teamId) ?? new Map<number, (typeof rows)[number]>();
      seasons.set(row.seasonStartYear, row);
      byTeam.set(row.teamId, seasons);
    }

    return new Map(
      teams.map((team) => {
        const seasons = byTeam.get(team.id);
        const pills: TaxHistoryPill[] = window.map((season) => {
          const row = seasons?.get(season);
          return {
            seasonStartYear: season,
            status: (row?.status as TaxPill | undefined) ?? null,
            source: row?.source ?? null,
          };
        });
        return [
          team.id,
          {
            teamId: team.id,
            pills,
            ...taxStanding(pills.map((pill) => pill.status)),
          },
        ];
      }),
    );
  }

  /** One team's history, the same way. */
  async forTeam(
    leagueId: number,
    teamId: number,
    seasonStartYear: number,
  ): Promise<TeamTaxHistory> {
    const window = taxWindow(seasonStartYear);
    const rows = await this.prisma.teamTaxSeason.findMany({
      where: { leagueId, teamId, seasonStartYear: { in: window } },
      select: { seasonStartYear: true, status: true, source: true },
    });
    const bySeason = new Map(rows.map((row) => [row.seasonStartYear, row]));
    const pills: TaxHistoryPill[] = window.map((season) => ({
      seasonStartYear: season,
      status: (bySeason.get(season)?.status as TaxPill | undefined) ?? null,
      source: bySeason.get(season)?.source ?? null,
    }));
    return {
      teamId,
      pills,
      ...taxStanding(pills.map((pill) => pill.status)),
    };
  }

  /** Which teams are Repeat Taxpayers this league year. */
  async repeaters(
    leagueId: number,
    seasonStartYear: number,
  ): Promise<Set<number>> {
    const history = await this.forLeague(leagueId, seasonStartYear);
    return new Set(
      [...history.values()]
        .filter((team) => team.isRepeater)
        .map((team) => team.teamId),
    );
  }
}

/** The database enum and the rules' pill are the same three words. */
export const PILL_TO_STATUS: Record<TaxPill, TaxSeasonStatus> = {
  under: TaxSeasonStatus.under,
  overTax: TaxSeasonStatus.overTax,
  overSecondApron: TaxSeasonStatus.overSecondApron,
};
