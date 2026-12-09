import { Injectable } from '@nestjs/common';
import {
  DfaOfferKind,
  DfaProfileStatus,
  NewsItemSource,
  NewsItemType,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { NewsPublisher } from '../news/news.publisher';
import {
  DAY,
  DfaContextService,
  etDay,
  LeagueClock,
  LIVE_STATUSES,
} from './dfa-context.service';
import { DfaMarketService } from './dfa-market.service';
import { draw, newSeed } from './engine/random';

export const INSIDERS = {
  julian: 'Julian Cross', // almost always right
  courtside: 'Courtside Daily', // right about half the time
} as const;
const JULIAN_ACCURACY = 95;
const COURTSIDE_ACCURACY = 50;

type LeakKind = 'motivation' | 'interest' | 'talks' | 'nearDecision';

/**
 * §14 news leaks. Fictional insiders only; never a fake done deal; never
 * amounts during negotiations; fake leaks name only teams that could afford
 * him. Volume: a handful a day during the moratorium and first week (one or
 * two per player at most), fewer in the rolling market, rare in-season.
 * Every draw is stored on the leak row, so nothing is ever re-rolled.
 */
@Injectable()
export class DfaLeaksService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ctx: DfaContextService,
    private readonly market: DfaMarketService,
    private readonly news: NewsPublisher,
  ) {}

  /** Leaks allowed today, league-wide, for this stage of the market. */
  dailyBudget(clock: LeagueClock, now: Date) {
    if (clock.phase === 'moratorium') return 6;
    if (clock.phase === 'open') {
      return now.getTime() - clock.openAt.getTime() < 7 * DAY ? 6 : 2;
    }
    if (clock.phase === 'inSeason') return 1;
    return 0;
  }

  /** Which insider, and whether the item is real (overall mix = tuning). */
  pickSource(seed: string, realPct: number) {
    // Julian's share so that the overall mix comes out at realPct.
    const julianShare = Math.min(
      1,
      Math.max(
        0,
        (realPct - COURTSIDE_ACCURACY) / (JULIAN_ACCURACY - COURTSIDE_ACCURACY),
      ),
    );
    const julian = draw(seed, 'insider') < julianShare;
    const accuracy = julian ? JULIAN_ACCURACY : COURTSIDE_ACCURACY;
    const isReal = draw(seed, 'real') * 100 < accuracy;
    return { insider: julian ? INSIDERS.julian : INSIDERS.courtside, isReal };
  }

  async run(clock: LeagueClock, now = new Date()) {
    if (clock.paused) return 0;
    const budget = this.dailyBudget(clock, now);
    if (budget === 0) return 0;
    const today = etDay(now);
    const usedToday = await this.prisma.dfaLeak.count({
      where: { leagueId: clock.leagueId, createdAt: { gte: today } },
    });
    if (usedToday >= budget) return 0;
    // Spread through the day: at most one leak per run (hourly), and in-season
    // only a quarter of the runs try at all.
    const seed = newSeed();
    if (clock.phase === 'inSeason' && draw(seed, 'tryInSeason') > 0.25)
      return 0;
    if (draw(seed, 'tryNow') > 0.4) return 0;

    const market = await this.ctx.market(clock.leagueId, clock.seasonStartYear);
    const profiles = await this.prisma.dfaProfile.findMany({
      where: {
        marketId: market.id,
        status: DfaProfileStatus.onMarket,
        minimumTrack: false,
      },
      include: {
        leaguePlayer: { select: { player: { select: { name: true } } } },
        offers: {
          where: {
            status: { in: LIVE_STATUSES },
            kind: DfaOfferKind.freeAgency,
          },
          select: { teamId: true },
        },
      },
    });
    if (profiles.length === 0) return 0;
    const leakCounts = await this.prisma.dfaLeak.groupBy({
      by: ['leaguePlayerId'],
      where: {
        leagueId: clock.leagueId,
        leaguePlayerId: { in: profiles.map((p) => p.leaguePlayerId) },
      },
      _count: { _all: true },
    });
    const countOf = new Map(
      leakCounts.map((r) => [r.leaguePlayerId, r._count._all]),
    );
    const eligible = profiles.filter(
      (p) => (countOf.get(p.leaguePlayerId) ?? 0) < 2,
    );
    if (eligible.length === 0) return 0;

    // Bigger names leak more: weight by market value.
    const total = eligible.reduce((s, p) => s + p.marketValue, 0) || 1;
    let roll = draw(seed, 'player') * total;
    const p = eligible.find((x) => (roll -= x.marketValue) <= 0) ?? eligible[0];
    const name = p.leaguePlayer.player.name;
    const { tuning } = await this.market.agentSettings();
    const teamsInTalks = [...new Set(p.offers.map((o) => o.teamId))];

    const kinds: LeakKind[] = ['interest', 'talks'];
    const alreadyMotivation = await this.prisma.dfaLeak.count({
      where: { leaguePlayerId: p.leaguePlayerId, kind: 'motivation' },
    });
    if (!alreadyMotivation) kinds.push('motivation');
    const kind = kinds[Math.floor(draw(seed, 'kind') * kinds.length)];

    if (kind === 'motivation') {
      // Always real.
      const text = {
        moneyFirst: `${INSIDERS.julian}: ${name} is expected to chase the best offer on the table.`,
        wantsToWin: `${INSIDERS.julian}: ${name} is reportedly prioritizing a chance to win.`,
        loyal: `${INSIDERS.julian}: ${name} is said to value his ties to his current team.`,
        titleChaser: `${INSIDERS.julian}: ${name} wants a ring above everything else, per sources.`,
      }[p.motivation];
      return this.post(
        clock,
        p.leaguePlayerId,
        'motivation',
        true,
        INSIDERS.julian,
        text,
      );
    }

    const source = this.pickSource(seed, tuning.leakRealPct);
    if (kind === 'interest') {
      const real = teamsInTalks.length >= 2;
      // A real item needs real interest; a fake one needs its absence.
      if (real !== source.isReal) return 0;
      return this.post(
        clock,
        p.leaguePlayerId,
        'interest',
        source.isReal,
        source.insider,
        `${source.insider}: ${name} is drawing interest from multiple teams.`,
      );
    }

    // Talks: a team in talks (real) or a team that could afford him (fake).
    let teamId: number | null = null;
    if (source.isReal) {
      if (teamsInTalks.length === 0) return 0;
      teamId =
        teamsInTalks[Math.floor(draw(seed, 'team') * teamsInTalks.length)];
    } else {
      const affordable = await this.affordableTeams(
        clock,
        p.rangeLow,
        p.homeTeamId,
        teamsInTalks,
      );
      if (affordable.length === 0) return 0;
      teamId = affordable[Math.floor(draw(seed, 'team') * affordable.length)];
    }
    const team = await this.prisma.team.findUnique({
      where: { id: teamId },
      select: { name: true },
    });
    if (!team) return 0;
    return this.post(
      clock,
      p.leaguePlayerId,
      'talks',
      source.isReal,
      source.insider,
      `${source.insider}: ${name} and the ${team.name} are in active discussions.`,
    );
  }

  /** "Expected to decide soon" (always real), at most once per player. */
  async nearDecision(clock: LeagueClock, leaguePlayerId: number, name: string) {
    const count = await this.prisma.dfaLeak.count({
      where: { leaguePlayerId, leagueId: clock.leagueId },
    });
    if (count >= 2) return 0;
    const seed = newSeed();
    if (draw(seed, 'near') > 0.5) return 0;
    return this.post(
      clock,
      leaguePlayerId,
      'nearDecision',
      true,
      INSIDERS.julian,
      `${INSIDERS.julian}: ${name} is expected to decide soon.`,
    );
  }

  /** Teams whose cap room plus mid-level covers the bottom of his range, or his own team. */
  async affordableTeams(
    clock: LeagueClock,
    rangeLow: number,
    homeTeamId: number | null,
    exclude: number[],
  ) {
    const teams = await this.prisma.team.findMany({
      where: { leagueId: clock.leagueId },
      select: { id: true },
    });
    const out: number[] = [];
    for (const t of teams) {
      if (exclude.includes(t.id)) continue;
      if (t.id === homeTeamId) {
        out.push(t.id);
        continue;
      }
      const pos = await this.ctx.teamPosition(
        clock.leagueId,
        t.id,
        clock.seasonStartYear,
      );
      const mle =
        pos.exceptions.nonTaxpayerMle ??
        pos.exceptions.roomMle ??
        pos.exceptions.taxpayerMle ??
        0;
      if (Math.max(pos.capRoom, mle) >= rangeLow) out.push(t.id);
    }
    return out;
  }

  async post(
    clock: LeagueClock,
    leaguePlayerId: number | null,
    kind: string,
    isReal: boolean,
    insider: string,
    text: string,
  ) {
    const leak = await this.prisma.dfaLeak.create({
      data: {
        leagueId: clock.leagueId,
        leaguePlayerId,
        kind,
        isReal,
        insider,
        text,
      },
    });
    await this.prisma.$transaction(async (tx) => {
      await this.news.publishSentence(tx, {
        leagueId: clock.leagueId,
        type: NewsItemType.leak,
        sourceType: NewsItemSource.dfaLeak,
        sourceId: leak.id,
        sentence: text,
      });
    });
    const item = await this.prisma.leagueNewsItem.findUnique({
      where: {
        leagueId_sourceType_sourceId: {
          leagueId: clock.leagueId,
          sourceType: NewsItemSource.dfaLeak,
          sourceId: leak.id,
        },
      },
      select: { id: true },
    });
    if (item)
      await this.prisma.dfaLeak.update({
        where: { id: leak.id },
        data: { newsId: item.id },
      });
    return 1;
  }

  /** §3 / §14 market temperature post (always real). */
  async temperaturePost(
    clock: LeagueClock,
    temperature: 'hot' | 'normal' | 'cold',
    teamsWithSpace: number,
    marketId: number,
  ) {
    const text =
      temperature === 'cold'
        ? `${INSIDERS.julian}: Cold market: only ${teamsWithSpace} team${teamsWithSpace === 1 ? '' : 's'} have significant cap space.`
        : temperature === 'hot'
          ? `${INSIDERS.julian}: Hot market: ${teamsWithSpace} teams have significant cap space, and free agents know it.`
          : `${INSIDERS.julian}: A balanced market: ${teamsWithSpace} teams have significant cap space.`;
    await this.prisma.$transaction(async (tx) => {
      await this.news.publishSentence(tx, {
        leagueId: clock.leagueId,
        type: NewsItemType.market,
        sourceType: NewsItemSource.dfaMarket,
        sourceId: marketId * 10 + (clock.phase === 'inSeason' ? 2 : 1),
        sentence: text,
      });
    });
    return text;
  }
}
