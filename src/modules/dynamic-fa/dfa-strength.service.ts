import { Injectable } from '@nestjs/common';
import { DfaTier, LeaguePlayerStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AvoraRankingsService } from '../rankings/avora-rankings.service';
import { StandingsService } from '../scoring/standings.service';
import { AGREED_STATUSES, etDay } from './dfa-context.service';
import { teamStrengths, type Tier } from './engine/scoring';

export type StrengthRow = {
  teamId: number;
  strength: number;
  place: number;
  tier: Tier;
};

/**
 * Team strength (spec §6): 50% last season's standings + 50% roster
 * strength (V6: average Avora score of the top 10, agreed deals included).
 * Refreshed once a day at 3:00 AM ET; a player uses that day's numbers. With
 * no standings (a startup league's first season, an import league without
 * the Previous Record column) it is 100% roster.
 */
@Injectable()
export class DfaStrengthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly avora: AvoraRankingsService,
    private readonly standings: StandingsService,
  ) {}

  /** Today's rows, computed on first use. */
  async forToday(
    leagueId: number,
    seasonStartYear: number,
    now = new Date(),
  ): Promise<Map<number, StrengthRow>> {
    const day = etDay(now);
    let rows = await this.prisma.dfaTeamStrength.findMany({
      where: { leagueId, computedOn: day },
    });
    if (rows.length === 0) {
      await this.refresh(leagueId, seasonStartYear, now);
      rows = await this.prisma.dfaTeamStrength.findMany({
        where: { leagueId, computedOn: day },
      });
    }
    return new Map(
      rows.map((r) => [
        r.teamId,
        {
          teamId: r.teamId,
          strength: r.strength,
          place: r.place,
          tier: r.tier as Tier,
        },
      ]),
    );
  }

  async refresh(leagueId: number, seasonStartYear: number, now = new Date()) {
    const day = etDay(now);
    const [teams, scoreMap, rostered, agreed] = await Promise.all([
      this.prisma.team.findMany({ where: { leagueId }, select: { id: true } }),
      this.avora.contractScores(),
      this.prisma.leaguePlayer.findMany({
        where: {
          leagueId,
          status: LeaguePlayerStatus.rostered,
          teamId: { not: null },
        },
        select: { teamId: true, playerId: true },
      }),
      this.prisma.dfaOffer.findMany({
        where: {
          leagueId,
          status: { in: AGREED_STATUSES },
          kind: { not: 'extension' },
        },
        select: { teamId: true, leaguePlayer: { select: { playerId: true } } },
      }),
    ]);
    if (teams.length === 0) return [];
    const scores = scoreMap ?? new Map<number, number>();
    // A player with no score counts as the lowest score anyone has.
    const unscoredAs = scores.size > 0 ? Math.min(...scores.values()) : 0;

    // Last season's records, if every team has one.
    let records: Map<number, { w: number; l: number; t: number }> | null = null;
    try {
      const table = await this.standings.table(leagueId, seasonStartYear - 1);
      const map = new Map(table.map((r) => [r.id, { w: r.w, l: r.l, t: r.t }]));
      const complete = teams.every((t) => {
        const r = map.get(t.id);
        return r && r.w + r.l + r.t > 0;
      });
      records = complete ? map : null;
    } catch {
      records = null;
    }

    const byTeam = new Map<number, (number | null)[]>(
      teams.map((t) => [t.id, []]),
    );
    for (const p of rostered)
      byTeam.get(p.teamId!)?.push(scores.get(p.playerId) ?? null);
    for (const a of agreed)
      byTeam.get(a.teamId)?.push(scores.get(a.leaguePlayer.playerId) ?? null);

    const result = teamStrengths(
      teams.map((t) => {
        const r = records?.get(t.id) ?? null;
        return {
          teamId: t.id,
          wins: r ? r.w : null,
          losses: r ? r.l : null,
          ties: r ? r.t : null,
          playerScores: byTeam.get(t.id) ?? [],
        };
      }),
      { unscoredAs, useStandings: records !== null },
    );

    await this.prisma.$transaction([
      this.prisma.dfaTeamStrength.deleteMany({
        where: { leagueId, computedOn: day },
      }),
      this.prisma.dfaTeamStrength.createMany({
        data: result.map((r) => ({
          leagueId,
          teamId: r.teamId,
          computedOn: day,
          standingsScore: r.standingsScore,
          rosterScore: r.rosterScore,
          rosterAvgScore: r.rosterAvgScore,
          strength: r.strength,
          place: r.place,
          tier: r.tier as DfaTier,
        })),
      }),
      // Only a few days are kept; a player reads that day's numbers.
      this.prisma.dfaTeamStrength.deleteMany({
        where: {
          leagueId,
          computedOn: { lt: new Date(day.getTime() - 14 * 86_400_000) },
        },
      }),
    ]);
    return result;
  }
}
