import { Injectable, Logger } from '@nestjs/common';
import {
  ContractType,
  DfaMotivation,
  DfaProfileStatus,
  DfaTemperature,
  LeaguePlayerStatus,
  Prisma,
  QualifyingOfferStatus,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { RankingsService } from '../rankings/rankings.service';
import {
  isFranchiseIcon,
  motivationOdds,
  rollHiddenValues,
  rollMotivation,
} from './engine/agent';
import {
  askingRange,
  computeAsk,
  marketTemperature,
  MarketContract,
  wantsPlayerOption,
  yearsWanted,
} from './engine/ask';
import { newSeed } from './engine/random';
import { ageOn, maxSalary } from './engine/salary';
import { dropOneDay } from '../rankings/rankings.rules';
import { DfaContextService, LeagueClock } from './dfa-context.service';

export type PlayerFacts = {
  leaguePlayerId: number;
  playerId: number;
  name: string;
  status: LeaguePlayerStatus;
  teamId: number | null;
  birdRightsTeamId: number | null;
  birdYears: number;
  birthdate: Date | null;
  yearsOfService: number;
  supermaxEligible: boolean;
  /** His last contract's final-year salary. */
  previousSalary: number | null;
  /** His last contract's team, and whether a QO stands. */
  lastContract: {
    id: number;
    teamId: number;
    contractType: ContractType;
    endSeasonStartYear: number;
    qualifyingOfferStatus: QualifyingOfferStatus | null;
    rfaOnExpiry: boolean;
    qualifyingOfferAmount: number | null;
  } | null;
  /** Was he on a fantasy roster before (§16 first-season rule)? */
  hasLeagueHistory: boolean;
};

@Injectable()
export class DfaMarketService {
  private readonly logger = new Logger(DfaMarketService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly ctx: DfaContextService,
    private readonly rankings: RankingsService,
  ) {}

  async agentSettings() {
    const row = await this.rankings.agentSettings();
    return row;
  }

  // -------------------------------------------------------------------------
  // Facts about players
  // -------------------------------------------------------------------------

  async facts(leaguePlayerIds: number[]): Promise<Map<number, PlayerFacts>> {
    const rows = await this.prisma.leaguePlayer.findMany({
      where: { id: { in: leaguePlayerIds } },
      select: {
        id: true,
        playerId: true,
        status: true,
        teamId: true,
        birdRightsTeamId: true,
        birdYears: true,
        supermaxEligible: true,
        player: {
          select: { name: true, birthdate: true, yearsOfService: true },
        },
        contracts: {
          orderBy: [{ endSeasonStartYear: 'desc' }, { id: 'desc' }],
          take: 1,
          select: {
            id: true,
            teamId: true,
            contractType: true,
            endSeasonStartYear: true,
            qualifyingOfferStatus: true,
            rfaOnExpiry: true,
            qualifyingOfferAmount: true,
            years: {
              orderBy: { seasonStartYear: 'desc' },
              take: 1,
              select: { salary: true },
            },
          },
        },
      },
    });
    return new Map(
      rows.map((r) => {
        const last = r.contracts[0] ?? null;
        return [
          r.id,
          {
            leaguePlayerId: r.id,
            playerId: r.playerId,
            name: r.player.name,
            status: r.status,
            teamId: r.teamId,
            birdRightsTeamId: r.birdRightsTeamId,
            birdYears: r.birdYears,
            birthdate: r.player.birthdate,
            yearsOfService: r.player.yearsOfService ?? 0,
            supermaxEligible: r.supermaxEligible,
            previousSalary: last?.years[0]?.salary ?? null,
            lastContract: last
              ? {
                  id: last.id,
                  teamId: last.teamId,
                  contractType: last.contractType,
                  endSeasonStartYear: last.endSeasonStartYear,
                  qualifyingOfferStatus: last.qualifyingOfferStatus,
                  rfaOnExpiry: last.rfaOnExpiry,
                  qualifyingOfferAmount: last.qualifyingOfferAmount,
                }
              : null,
            // On a fantasy roster before: a contract here, or rights held.
            hasLeagueHistory:
              !!last ||
              r.birdRightsTeamId !== null ||
              r.status === LeaguePlayerStatus.rightsHeld ||
              r.status === LeaguePlayerStatus.rostered,
          },
        ];
      }),
    );
  }

  /** The home team: his current team, or the team holding his rights. */
  homeOf(f: PlayerFacts): number | null {
    if (f.status === LeaguePlayerStatus.rostered) return f.teamId;
    if (f.status === LeaguePlayerStatus.rightsHeld) {
      return f.birdRightsTeamId ?? f.teamId;
    }
    return null;
  }

  isRestricted(f: PlayerFacts): boolean {
    if (f.status !== LeaguePlayerStatus.rightsHeld || !f.lastContract)
      return false;
    if (f.lastContract.contractType === ContractType.twoWay) return false;
    return (
      f.lastContract.qualifyingOfferStatus === QualifyingOfferStatus.extended ||
      (f.lastContract.qualifyingOfferStatus === null &&
        f.lastContract.rfaOnExpiry)
    );
  }

  // -------------------------------------------------------------------------
  // The market snapshot (§3): every league contract for the upcoming season,
  // except rookie scale, second-round, two-way, minimum, dead cap and
  // just-expired, as % of the league's cap, with each player's rank.
  // -------------------------------------------------------------------------

  async marketSnapshot(
    leagueId: number,
    seasonStartYear: number,
    salaryCap: number,
    ranks: ReadonlyMap<number, number>,
  ): Promise<MarketContract[]> {
    const years = await this.prisma.contractYear.findMany({
      where: {
        seasonStartYear,
        contract: {
          leagueId,
          isActive: true,
          contractType: {
            notIn: [
              ContractType.rookieScale,
              ContractType.twoWay,
              ContractType.veteranMinimum,
            ],
          },
          OR: [{ draftRound: null }, { draftRound: { not: 2 } }],
        },
      },
      select: {
        salary: true,
        contract: {
          select: { leaguePlayer: { select: { playerId: true } } },
        },
      },
    });
    if (salaryCap <= 0) return [];
    const minimumFloor = await this.ctx.minimumSalary(salaryCap, 0);
    const out: MarketContract[] = [];
    for (const y of years) {
      const rank = ranks.get(y.contract.leaguePlayer.playerId);
      // Minimum contracts are left out even when not typed as such.
      if (rank === undefined || y.salary <= minimumFloor) continue;
      out.push({ rank, pctOfCap: (y.salary / salaryCap) * 100 });
    }
    return out;
  }

  // -------------------------------------------------------------------------
  // Motivation: rolled once, carried everywhere (§4).
  // -------------------------------------------------------------------------

  async traitFor(
    f: PlayerFacts,
    age: number,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ) {
    const existing = await db.dfaAgentTrait.findUnique({
      where: { leaguePlayerId: f.leaguePlayerId },
    });
    if (existing) return existing;
    const seed = newSeed();
    const home = this.homeOf(f);
    const { tuning } = await this.agentSettings();
    const odds = motivationOdds(
      age,
      home ? f.birdYears : 0,
      !!home && f.birdYears >= 3,
      tuning.odds,
    );
    const motivation = rollMotivation(seed, odds) as DfaMotivation;
    return db.dfaAgentTrait.upsert({
      where: { leaguePlayerId: f.leaguePlayerId },
      create: {
        leaguePlayerId: f.leaguePlayerId,
        seed,
        motivation,
        odds: odds as unknown as Prisma.InputJsonValue,
      },
      update: {},
    });
  }

  // -------------------------------------------------------------------------
  // Pricing one player
  // -------------------------------------------------------------------------

  async price(input: {
    leagueId: number;
    seasonStartYear: number;
    f: PlayerFacts;
    now: Date;
    temperaturePct: number;
    temperature: DfaTemperature | null;
    forExtension?: boolean;
    currentSalary?: number | null;
    rankSeason?: number;
  }) {
    const cap = await this.ctx.capFor(input.leagueId, input.seasonStartYear);
    const settings = await this.agentSettings();
    const rankSet = await this.rankings.ranksFor(
      input.rankSeason ?? input.seasonStartYear,
    );
    const ranks = rankSet?.ranks ?? new Map<number, number>();
    const rank = ranks.get(input.f.playerId) ?? null;
    const isTop15 = rank !== null && rank <= 15;
    const age = input.f.birthdate ? ageOn(input.f.birthdate, input.now) : 27;
    const minimum = await this.ctx.minimumSalary(
      cap.salaryCap,
      input.f.yearsOfService,
    );
    const max = maxSalary({
      salaryCap: cap.salaryCap,
      yearsOfService: input.f.yearsOfService,
      previousFinalYearSalary: input.f.previousSalary,
      isTop15,
      supermaxEligible: false,
      ownTeam: false,
      signAndTrade: false,
      rookieExtension: false,
    });
    const market = await this.marketSnapshot(
      input.leagueId,
      input.seasonStartYear,
      cap.salaryCap,
      ranks,
    );
    const ask = computeAsk({
      rank,
      age,
      salaryCap: cap.salaryCap,
      market,
      defaultTable: settings.defaultRankTable,
      maxSalary: max.amount,
      minimumSalary: minimum,
      temperaturePct: input.forExtension ? 0 : input.temperaturePct,
      temperature: input.forExtension ? null : input.temperature,
      forExtension: input.forExtension,
      currentSalary: input.currentSalary,
      ageBands: settings.tuning.age,
    });
    return {
      ask,
      rank,
      isTop15,
      age,
      minimum,
      max: max.amount,
      rankSourceRef: rankSet?.sourceRef ?? null,
      cap,
    };
  }

  // -------------------------------------------------------------------------
  // Profiles
  // -------------------------------------------------------------------------

  /**
   * The player's profile on this market, made the first time he is on it.
   * Hidden values are drawn once here and never again.
   */
  async ensureProfile(
    leagueId: number,
    leaguePlayerId: number,
    clock: LeagueClock,
    now = new Date(),
  ) {
    const market = await this.ctx.market(leagueId, clock.seasonStartYear);
    const existing = await this.prisma.dfaProfile.findUnique({
      where: {
        marketId_leaguePlayerId: { marketId: market.id, leaguePlayerId },
      },
    });
    if (existing) return existing;

    const f = (await this.facts([leaguePlayerId])).get(leaguePlayerId);
    if (!f) throw new Error(`League player ${leaguePlayerId} not found`);

    // §16: in a first season, a free agent who wasn't on a fantasy roster has
    // no home team, no Bird rights, and can't roll Loyal.
    const home = f.hasLeagueHistory ? this.homeOf(f) : null;
    const yearsWithTeam = home ? f.birdYears : 0;
    const homeHasBird = !!home && f.birdYears >= 3;

    const applyTemperature = !!market.moratoriumAt;
    const priced = await this.price({
      leagueId,
      seasonStartYear: clock.seasonStartYear,
      f,
      now,
      temperaturePct: applyTemperature ? market.temperaturePct : 0,
      temperature: applyTemperature ? market.temperature : null,
    });
    const trait = await this.traitFor(
      { ...f, birdYears: yearsWithTeam, teamId: home, birdRightsTeamId: home },
      priced.age,
    );
    const { tuning } = await this.agentSettings();
    const hidden = rollHiddenValues(trait.seed, tuning.hidden);
    const wanted = yearsWanted({
      age: priced.age,
      ownTeamWithBird: homeHasBird,
      oldPlayerDraw: hidden.oldPlayerDraw,
    });
    const range = askingRange(
      priced.ask.ask,
      hidden.rangePosition,
      tuning.rangeWidthPct,
    );
    const floor = Math.max(
      priced.minimum,
      Math.round((priced.ask.ask * hidden.floorPct) / 100),
    );
    const restricted = this.isRestricted(f);

    const profile = await this.prisma.dfaProfile.upsert({
      where: {
        marketId_leaguePlayerId: { marketId: market.id, leaguePlayerId },
      },
      create: {
        leagueId,
        marketId: market.id,
        leaguePlayerId,
        rankSourceRef: priced.rankSourceRef,
        rank: priced.rank,
        age: priced.age,
        yearsOfService: f.yearsOfService,
        isTop15: priced.isTop15,
        minimumTrack: priced.ask.minimumTrack,
        isRestricted: restricted,
        homeTeamId: home,
        yearsWithTeam,
        homeHasBird,
        seed: trait.seed,
        motivation: trait.motivation,
        floorPct: hidden.floorPct,
        patienceDays: hidden.patienceDays,
        rangePosition: hidden.rangePosition,
        tieBreak: hidden.tieBreak,
        franchiseIcon: isFranchiseIcon(
          trait.motivation,
          priced.age,
          yearsWithTeam,
        ),
        yearsWanted: wanted,
        wantsOption: wantsPlayerOption(priced.isTop15, priced.age),
        marketValue: priced.ask.market.amount,
        marketBasis: priced.ask.market as unknown as Prisma.InputJsonValue,
        agePct: priced.ask.agePct,
        temperaturePct: priced.ask.temperaturePct,
        baseAsk: priced.ask.ask,
        ask: priced.ask.ask,
        floor,
        rangeLow: range.low,
        rangeHigh: range.high,
        maxSalary: priced.max,
        minSalary: priced.minimum,
        // Patience counts from when free agency opens; a later entrant's
        // counts from when he enters.
        patienceEndsAt: new Date(
          Math.max(clock.openAt.getTime(), now.getTime()) +
            hidden.patienceDays * 86_400_000,
        ),
      },
      update: {},
    });
    return profile;
  }

  /**
   * Re-prices a profile still on the market with a new temperature (the
   * moratorium; again at the start of the season). After the moratorium an
   * ask only ever goes down.
   */
  async reprice(profileId: number, temperaturePct: number, onlyDown: boolean) {
    const p = await this.prisma.dfaProfile.findUniqueOrThrow({
      where: { id: profileId },
    });
    if (p.status !== DfaProfileStatus.onMarket || p.isTop15 || p.minimumTrack) {
      return p;
    }
    const raw =
      Math.round(
        (p.marketValue * (1 + p.agePct / 100) * (1 + temperaturePct / 100)) /
          100_000,
      ) * 100_000;
    let ask = Math.min(p.maxSalary, Math.max(p.minSalary, raw));
    if (onlyDown) ask = Math.min(ask, p.ask);
    const range = askingRange(
      ask,
      p.rangePosition,
      (await this.agentSettings()).tuning.rangeWidthPct,
    );
    const floor = Math.max(p.minSalary, Math.round((ask * p.floorPct) / 100));
    return this.prisma.dfaProfile.update({
      where: { id: p.id },
      data: {
        temperaturePct,
        baseAsk: ask,
        ask,
        floor,
        rangeLow: range.low,
        rangeHigh: range.high,
        minimumTrack: ask <= p.minSalary,
      },
    });
  }

  /** §3 interest bump (moratorium only): +5% at 3 teams, +10% at 5+. */
  async applyBump(profileId: number, bumpPct: number) {
    const p = await this.prisma.dfaProfile.findUniqueOrThrow({
      where: { id: profileId },
    });
    if (bumpPct <= p.bumpPct || p.isTop15) return p;
    const ask = Math.min(
      p.maxSalary,
      Math.round((p.baseAsk * (1 + bumpPct / 100)) / 100_000) * 100_000,
    );
    const range = askingRange(
      ask,
      p.rangePosition,
      (await this.agentSettings()).tuning.rangeWidthPct,
    );
    return this.prisma.dfaProfile.update({
      where: { id: p.id },
      data: {
        bumpPct,
        ask,
        floor: Math.max(p.minSalary, Math.round((ask * p.floorPct) / 100)),
        rangeLow: range.low,
        rangeHigh: range.high,
      },
    });
  }

  /**
   * One daily drop (3:00 AM ET) once patience has run out unsigned: ask and
   * floor fall by a share of the previous day's amount, never below the
   * minimum. Restricted free agents fall slower. No notification (§14).
   */
  async dropOnce(profileId: number, now: Date) {
    const p = await this.prisma.dfaProfile.findUniqueOrThrow({
      where: { id: profileId },
    });
    const settings = await this.agentSettings();
    const pct = p.isRestricted
      ? settings.rfaDailyDropPct
      : settings.dailyDropPct;
    const ask = dropOneDay(p.ask, pct, p.minSalary);
    const floor = dropOneDay(p.floor, pct, p.minSalary);
    const range = askingRange(
      ask,
      p.rangePosition,
      (await this.agentSettings()).tuning.rangeWidthPct,
    );
    return this.prisma.dfaProfile.update({
      where: { id: p.id },
      data: {
        ask,
        floor,
        rangeLow: range.low,
        rangeHigh: range.high,
        lastDropAt: now,
        dropsApplied: { increment: 1 },
        minimumTrack: ask <= p.minSalary ? true : p.minimumTrack,
      },
    });
  }

  // -------------------------------------------------------------------------
  // Market temperature (§3)
  // -------------------------------------------------------------------------

  async computeTemperature(leagueId: number, seasonStartYear: number) {
    const teams = await this.prisma.team.findMany({
      where: { leagueId },
      select: { id: true },
    });
    let buyingPower = 0;
    for (const t of teams) {
      const pos = await this.ctx.teamPosition(leagueId, t.id, seasonStartYear);
      const mle =
        pos.exceptions.nonTaxpayerMle ??
        pos.exceptions.roomMle ??
        pos.exceptions.taxpayerMle ??
        0;
      buyingPower += pos.capRoom + mle;
    }
    const market = await this.ctx.market(leagueId, seasonStartYear);
    const agg = await this.prisma.dfaProfile.aggregate({
      where: { marketId: market.id, status: DfaProfileStatus.onMarket },
      _sum: { marketValue: true },
    });
    const total = agg._sum.marketValue ?? 0;
    const { tuning } = await this.agentSettings();
    const t = marketTemperature(buyingPower, total, tuning.temperature);
    return { ...t, buyingPower, totalMarketValue: total };
  }

  /** All free agents (and players whose rights are held) not yet profiled. */
  async freeAgentIds(leagueId: number) {
    const rows = await this.prisma.leaguePlayer.findMany({
      where: {
        leagueId,
        status: {
          in: [LeaguePlayerStatus.freeAgent, LeaguePlayerStatus.rightsHeld],
        },
      },
      select: { id: true },
    });
    return rows.map((r) => r.id);
  }

  async profileMissing(leagueId: number, marketId: number) {
    const ids = await this.freeAgentIds(leagueId);
    const have = await this.prisma.dfaProfile.findMany({
      where: { marketId, leaguePlayerId: { in: ids } },
      select: { leaguePlayerId: true },
    });
    const set = new Set(have.map((h) => h.leaguePlayerId));
    return ids.filter((id) => !set.has(id));
  }

  log(message: string) {
    this.logger.log(message);
  }
}
