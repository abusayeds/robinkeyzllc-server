import { Injectable, Logger } from '@nestjs/common';
import {
  ContractType,
  DfaMotivation,
  DfaProfileStatus,
  DfaTemperature,
  LeaguePlayerStatus,
  Prisma,
  QualifyingOfferStatus,
  RosterSlotType,
  SeasonBlendPreset,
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
  contractValueZone,
  ContractValueZone,
  marketTemperature,
  roundTo100k,
  wantsPlayerOption,
  yearsWanted,
} from './engine/ask';
import { AvoraRankingsService } from '../rankings/avora-rankings.service';
import { HonorsService } from '../rankings/honors.service';
import { newSeed } from './engine/random';
import { ageOn, maxSalary } from './engine/salary';
import { dropOneDay } from '../rankings/rankings.rules';
import { DfaContextService, LeagueClock } from './dfa-context.service';
import {
  leagueYearsOfService,
  serviceYearsFor,
  ServiceYears,
} from '../league/service-years';

export type PlayerFacts = {
  leaguePlayerId: number;
  playerId: number;
  name: string;
  status: LeaguePlayerStatus;
  teamId: number | null;
  birdRightsTeamId: number | null;
  birdYears: number;
  birthdate: Date | null;
  /**
   * V6: his age as the feed reported it for his latest season. Used only
   * when no birthdate has been imported, so he no longer shows as 27.
   */
  feedAge: number | null;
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

/**
 * His age today: from the imported birthdate, else the feed's age for his
 * latest season, else 27 (the old default, now only for a player the feed
 * has never reported).
 */
export function ageOf(
  f: Pick<PlayerFacts, 'birthdate' | 'feedAge'>,
  now: Date,
): number {
  if (f.birthdate) return ageOn(f.birthdate, now);
  return f.feedAge ?? 27;
}

@Injectable()
export class DfaMarketService {
  private readonly logger = new Logger(DfaMarketService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly ctx: DfaContextService,
    private readonly rankings: RankingsService,
    private readonly avora: AvoraRankingsService,
    private readonly honors: HonorsService,
  ) {}

  /**
   * V6: the league's season blend preset, as locked on the market when the
   * own free agent window opened, else the league's setting today.
   */
  async blendPresetFor(leagueId: number, seasonStartYear: number) {
    const market = await this.prisma.dfaMarket.findUnique({
      where: { leagueId_seasonStartYear: { leagueId, seasonStartYear } },
      select: { blendPreset: true },
    });
    if (market?.blendPreset) return market.blendPreset;
    const settings = await this.prisma.leagueSettings.findUnique({
      where: { leagueId },
      select: { seasonBlendPreset: true },
    });
    return settings?.seasonBlendPreset ?? SeasonBlendPreset.nbaStyle;
  }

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
        leagueId: true,
        playerId: true,
        status: true,
        teamId: true,
        birdRightsTeamId: true,
        birdYears: true,
        supermaxEligible: true,
        player: {
          select: {
            name: true,
            birthdate: true,
            yearsOfService: true,
            yearsOfServiceOverride: true,
            draftYear: true,
            seasonAverages: {
              where: { age: { not: null } },
              orderBy: { season: 'desc' },
              take: 1,
              select: { age: true },
            },
          },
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
    // V8 item 3: years of service as each player's league counts them.
    const service = new Map<number, ServiceYears>();
    for (const leagueId of new Set(rows.map((r) => r.leagueId))) {
      service.set(leagueId, await serviceYearsFor(this.prisma, leagueId));
    }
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
            feedAge: r.player.seasonAverages[0]?.age ?? null,
            yearsOfService: leagueYearsOfService(
              r.player,
              service.get(r.leagueId)!,
            ),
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
    const rankSet = await this.rankings.ranksFor(
      input.rankSeason ?? input.seasonStartYear,
    );
    const rank = rankSet?.ranks.get(input.f.playerId) ?? null;
    // Kept for the rules that still name a top-15 player (no daily drops,
    // wants a player option). It no longer sets the ask (the pay curve
    // does) nor the supermax and Rose rule (honors do; V6, PDF page 8).
    const isTop15 = rank !== null && rank <= 15;
    const honorsEligible = await this.honors.isEligible(
      input.leagueId,
      input.f.playerId,
      input.seasonStartYear,
    );
    const age = ageOf(input.f, input.now);
    const minimum = await this.ctx.minimumSalary(
      cap.salaryCap,
      input.f.yearsOfService,
    );
    const max = maxSalary({
      salaryCap: cap.salaryCap,
      yearsOfService: input.f.yearsOfService,
      previousFinalYearSalary: input.f.previousSalary,
      honorsEligible,
      supermaxEligible: false,
      ownTeam: false,
      signAndTrade: false,
      rookieExtension: false,
    });
    // V6: pay curve on his blended score, for this league's size and preset.
    const [teamCount, preset] = await Promise.all([
      this.prisma.team.count({ where: { leagueId: input.leagueId } }),
      this.blendPresetFor(input.leagueId, input.seasonStartYear),
    ]);
    const value = await this.avora.contractValue(
      input.f.playerId,
      preset,
      Math.max(2, teamCount),
      cap.salaryCap > 0 ? (minimum / cap.salaryCap) * 100 : undefined,
    );
    const ask = computeAsk({
      value,
      salaryCap: cap.salaryCap,
      maxSalary: max.amount,
      minimumSalary: minimum,
      temperaturePct: input.temperaturePct,
      temperature: input.temperature,
      forExtension: input.forExtension,
    });
    return {
      ask,
      rank,
      isTop15,
      honorsEligible,
      age,
      minimum,
      max: max.amount,
      rankSourceRef: rankSet?.sourceRef ?? null,
      cap,
    };
  }

  /**
   * V7 item 14 — where his contract sits against his Avora value: the
   * extension ask (pay curve on his blend, this league's size and cap, capped
   * at his max and floored at his minimum, no market temperature). Salary is
   * the average of his remaining years, this season included.
   *
   * Null for a free agent (free agency shows his asking range instead) and a
   * two-way contract. Only the zone is returned.
   */
  async contractValue(
    leagueId: number,
    playerId: number,
    now = new Date(),
  ): Promise<ContractValueZone | null> {
    const lp = await this.prisma.leaguePlayer.findUnique({
      where: { leagueId_playerId: { leagueId, playerId } },
      select: {
        id: true,
        status: true,
        slotType: true,
        contracts: {
          where: { isActive: true },
          select: {
            contractType: true,
            years: { select: { seasonStartYear: true, salary: true } },
          },
        },
      },
    });
    if (!lp || lp.status !== LeaguePlayerStatus.rostered) return null;
    if (
      lp.slotType === RosterSlotType.twoWay ||
      lp.contracts.length === 0 ||
      lp.contracts.some((c) => c.contractType === ContractType.twoWay)
    ) {
      return null;
    }

    const clock = await this.ctx.clock(leagueId, now);
    const remaining = lp.contracts
      .flatMap((c) => c.years)
      .filter((y) => y.seasonStartYear >= clock.seasonStartYear);
    if (remaining.length === 0) return null;
    const average =
      remaining.reduce((sum, y) => sum + y.salary, 0) / remaining.length;

    const f = (await this.facts([lp.id])).get(lp.id);
    if (!f) return null;
    // Same timing as his extension ask: the rank season moves to this one
    // once the regular season is under way.
    const inSeason = now >= clock.inSeasonAt && now < clock.nextLeagueYearAt;
    const priced = await this.price({
      leagueId,
      seasonStartYear: clock.seasonStartYear,
      f,
      now,
      temperaturePct: 0,
      temperature: null,
      forExtension: true,
      currentSalary:
        remaining.find((y) => y.seasonStartYear === clock.seasonStartYear)
          ?.salary ?? null,
      rankSeason: inSeason ? clock.seasonStartYear : clock.seasonStartYear - 1,
    });
    return contractValueZone(average, priced.ask.ask);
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
    // V6: once the regular season has started, every new free agent (a
    // waived player, a late entrant) is on the minimum track. V8 item 1: the
    // league's own Start of Regular Season decides, read now.
    const inSeason = now >= clock.inSeasonAt && now < clock.nextLeagueYearAt;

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
        honorsEligible: priced.honorsEligible,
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
        // V6: age no longer moves the dollars.
        agePct: 0,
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
    if (inSeason && !profile.minimumTrack) {
      return this.toMinimumTrack(profile.id);
    }
    return profile;
  }

  /**
   * V6: the minimum track. He asks for his minimum for his years of service
   * on a 1–2 year Veteran Minimum, whatever his age. This replaces his old
   * ask, its range and its daily drops.
   */
  async toMinimumTrack(profileId: number) {
    const p = await this.prisma.dfaProfile.findUniqueOrThrow({
      where: { id: profileId },
    });
    if (p.status !== DfaProfileStatus.onMarket) return p;
    return this.prisma.dfaProfile.update({
      where: { id: p.id },
      data: {
        minimumTrack: true,
        baseAsk: p.minSalary,
        ask: p.minSalary,
        floor: p.minSalary,
        rangeLow: p.minSalary,
        rangeHigh: p.minSalary,
        yearsWanted: Math.min(2, p.yearsWanted),
        wantsOption: false,
        bumpPct: 0,
      },
    });
  }

  /**
   * V8 item 1: the way back from the minimum track, for a market that went
   * in-season before the league's own Start of Regular Season. Each free
   * agent is priced again as he would have been in offseason free agency:
   * his hidden values (drawn once from his seed) are the same, so his range
   * position, floor and years wanted come back as they were. Returns how
   * many profiles changed.
   */
  async leaveMinimumTrack(marketId: number, clock: LeagueClock, now: Date) {
    const market = await this.prisma.dfaMarket.findUniqueOrThrow({
      where: { id: marketId },
    });
    const profiles = await this.prisma.dfaProfile.findMany({
      where: {
        marketId,
        status: DfaProfileStatus.onMarket,
        minimumTrack: true,
      },
    });
    if (!profiles.length) return 0;
    const facts = await this.facts(profiles.map((p) => p.leaguePlayerId));
    const { tuning } = await this.agentSettings();
    const applyTemperature = !!market.moratoriumAt;
    let changed = 0;
    for (const p of profiles) {
      const f = facts.get(p.leaguePlayerId);
      if (!f) continue;
      const priced = await this.price({
        leagueId: market.leagueId,
        seasonStartYear: market.seasonStartYear,
        f,
        now,
        temperaturePct: applyTemperature ? market.temperaturePct : 0,
        temperature: applyTemperature ? market.temperature : null,
      });
      const hidden = rollHiddenValues(p.seed, tuning.hidden);
      const range = askingRange(
        priced.ask.ask,
        hidden.rangePosition,
        tuning.rangeWidthPct,
      );
      const floor = Math.max(
        priced.minimum,
        Math.round((priced.ask.ask * hidden.floorPct) / 100),
      );
      await this.prisma.dfaProfile.update({
        where: { id: p.id },
        data: {
          rank: priced.rank,
          rankSourceRef: priced.rankSourceRef,
          isTop15: priced.isTop15,
          honorsEligible: priced.honorsEligible,
          age: priced.age,
          minimumTrack: priced.ask.minimumTrack,
          minSalary: priced.minimum,
          maxSalary: priced.max,
          marketValue: priced.ask.market.amount,
          marketBasis: priced.ask.market as unknown as Prisma.InputJsonValue,
          agePct: 0,
          temperaturePct: priced.ask.temperaturePct,
          baseAsk: priced.ask.ask,
          ask: priced.ask.ask,
          floor,
          rangeLow: range.low,
          rangeHigh: range.high,
          yearsWanted: yearsWanted({
            age: priced.age,
            ownTeamWithBird: p.homeHasBird,
            oldPlayerDraw: hidden.oldPlayerDraw,
          }),
          wantsOption: wantsPlayerOption(priced.isTop15, priced.age),
          bumpPct: 0,
          dropsApplied: 0,
          // In-season 24-hour decision clocks end; patience counts from
          // when free agency opens.
          clockEndsAt: null,
          nearingAlertAt: null,
          decisionAt: null,
          patienceEndsAt: new Date(
            Math.max(clock.openAt.getTime(), now.getTime()) +
              hidden.patienceDays * 86_400_000,
          ),
        },
      });
      changed += 1;
    }
    return changed;
  }

  /**
   * V6: keeps each on-market profile in step with the player's facts. A
   * profile copies his age and years of service when it is made, so a
   * birthdate imported later or a commissioner's years-of-service edit never
   * reached free agency ("it doesn't save"). When either has changed, his
   * minimum, maximum, years wanted and option wish are worked out again, and
   * his ask moves by the change in the age adjustment only, so price drops,
   * interest bumps and temperature already applied are kept. Hidden values
   * are never redrawn. Returns how many profiles changed.
   */
  async syncFacts(
    marketId: number,
    now = new Date(),
    leaguePlayerIds?: number[],
  ) {
    const profiles = await this.prisma.dfaProfile.findMany({
      where: {
        marketId,
        status: DfaProfileStatus.onMarket,
        ...(leaguePlayerIds ? { leaguePlayerId: { in: leaguePlayerIds } } : {}),
      },
    });
    if (!profiles.length) return 0;
    const market = await this.prisma.dfaMarket.findUniqueOrThrow({
      where: { id: marketId },
    });
    const facts = await this.facts(profiles.map((p) => p.leaguePlayerId));
    let cap: Awaited<ReturnType<DfaContextService['capFor']>> | null = null;
    let settings: Awaited<
      ReturnType<DfaMarketService['agentSettings']>
    > | null = null;
    let changed = 0;
    for (const p of profiles) {
      const f = facts.get(p.leaguePlayerId);
      if (!f) continue;
      const age = ageOf(f, now);
      if (age === p.age && f.yearsOfService === p.yearsOfService) continue;
      cap ??= await this.ctx.capFor(market.leagueId, market.seasonStartYear);
      settings ??= await this.agentSettings();
      const tuning = settings.tuning;
      const minimum = await this.ctx.minimumSalary(
        cap.salaryCap,
        f.yearsOfService,
      );
      const max = maxSalary({
        salaryCap: cap.salaryCap,
        yearsOfService: f.yearsOfService,
        previousFinalYearSalary: f.previousSalary,
        honorsEligible: p.honorsEligible,
        supermaxEligible: false,
        ownTeam: false,
        signAndTrade: false,
        rookieExtension: false,
      }).amount;
      const hidden = rollHiddenValues(p.seed, tuning.hidden);
      const wanted = yearsWanted({
        age,
        ownTeamWithBird: p.homeHasBird,
        oldPlayerDraw: hidden.oldPlayerDraw,
      });
      const base = {
        age,
        yearsOfService: f.yearsOfService,
        minSalary: minimum,
        maxSalary: max,
      };
      if (p.minimumTrack) {
        await this.prisma.dfaProfile.update({
          where: { id: p.id },
          data: {
            ...base,
            baseAsk: minimum,
            ask: minimum,
            floor: minimum,
            rangeLow: minimum,
            rangeHigh: minimum,
            yearsWanted: Math.min(2, wanted),
            wantsOption: false,
          },
        });
        changed += 1;
        continue;
      }
      // V6: age sets only the years; the dollars stay, held inside his new
      // minimum and max (years of service may have moved them).
      const clamp = (v: number) => Math.min(max, Math.max(minimum, v));
      const ask = clamp(roundTo100k(p.ask));
      const baseAsk = clamp(roundTo100k(p.baseAsk));
      const range = askingRange(ask, p.rangePosition, tuning.rangeWidthPct);
      await this.prisma.dfaProfile.update({
        where: { id: p.id },
        data: {
          ...base,
          baseAsk,
          ask,
          floor: Math.max(minimum, Math.round((ask * p.floorPct) / 100)),
          rangeLow: range.low,
          rangeHigh: range.high,
          yearsWanted: wanted,
          wantsOption: wantsPlayerOption(p.isTop15, age),
          minimumTrack: ask <= minimum,
        },
      });
      changed += 1;
    }
    return changed;
  }

  /**
   * V6 Phase 3: keeps each on-market profile's honors eligibility in step
   * (a season lock, the launch backfill or a commissioner's prior honor can
   * change it). It only decides the supermax, so nothing else moves.
   * Returns how many profiles changed.
   */
  async syncHonors(marketId: number) {
    const market = await this.prisma.dfaMarket.findUniqueOrThrow({
      where: { id: marketId },
      select: { leagueId: true, seasonStartYear: true },
    });
    const profiles = await this.prisma.dfaProfile.findMany({
      where: { marketId, status: DfaProfileStatus.onMarket },
      select: {
        id: true,
        honorsEligible: true,
        leaguePlayer: { select: { playerId: true } },
      },
    });
    if (!profiles.length) return 0;
    const eligible = await this.honors.eligibleSet(
      market.leagueId,
      market.seasonStartYear,
      profiles.map((p) => p.leaguePlayer.playerId),
    );
    const flip = (to: boolean) =>
      profiles
        .filter(
          (p) =>
            eligible.has(p.leaguePlayer.playerId) === to &&
            p.honorsEligible !== to,
        )
        .map((p) => p.id);
    const on = flip(true);
    const off = flip(false);
    if (on.length) {
      await this.prisma.dfaProfile.updateMany({
        where: { id: { in: on } },
        data: { honorsEligible: true },
      });
    }
    if (off.length) {
      await this.prisma.dfaProfile.updateMany({
        where: { id: { in: off } },
        data: { honorsEligible: false },
      });
    }
    return on.length + off.length;
  }

  /**
   * V6 Phase 2 catch-up: a profile priced before the pay curve existed
   * (rank bands, age adjustment, top-15 max) is priced again on the pay
   * curve, once. Hidden values, years wanted, the interest bump and the
   * daily drops already applied are kept; only the dollars are worked out
   * again. A profile on the in-season minimum track stays there. Returns how
   * many profiles were re-priced.
   *
   * V7 item 1: the same catch-up runs once more for profiles priced before
   * the minimum anchor (13 players per team) was added to the curve.
   */
  async repriceToV6(marketId: number, now = new Date()) {
    const all = await this.prisma.dfaProfile.findMany({
      where: { marketId, status: DfaProfileStatus.onMarket },
    });
    // Only a basis priced on the V7 curve carries curve: 'v7'.
    const isCurrent = (basis: Prisma.JsonValue) =>
      typeof basis === 'object' &&
      basis !== null &&
      !Array.isArray(basis) &&
      (basis as { curve?: unknown }).curve === 'v7';
    const stale = all.filter((p) => !isCurrent(p.marketBasis));
    if (!stale.length) return 0;

    const market = await this.prisma.dfaMarket.findUniqueOrThrow({
      where: { id: marketId },
    });
    const inSeason = !!market.inSeasonAt;
    const facts = await this.facts(stale.map((p) => p.leaguePlayerId));
    const settings = await this.agentSettings();
    let changed = 0;
    for (const p of stale) {
      const f = facts.get(p.leaguePlayerId);
      if (!f) continue;
      const applyTemperature = !!market.moratoriumAt;
      const priced = await this.price({
        leagueId: market.leagueId,
        seasonStartYear: market.seasonStartYear,
        f,
        now,
        temperaturePct: applyTemperature ? market.temperaturePct : 0,
        temperature: applyTemperature ? market.temperature : null,
      });
      const min = priced.minimum;
      const max = priced.max;
      const keepMinimum = p.minimumTrack && inSeason;
      const dropPct = p.isRestricted
        ? settings.rfaDailyDropPct
        : settings.dailyDropPct;
      const baseAsk = priced.ask.ask;
      let ask = Math.min(max, roundTo100k(baseAsk * (1 + p.bumpPct / 100)));
      for (let i = 0; i < p.dropsApplied; i += 1) {
        ask = dropOneDay(ask, dropPct, min);
      }
      const minimumTrack = keepMinimum || priced.ask.minimumTrack || ask <= min;
      if (minimumTrack) ask = min;
      const range = askingRange(
        ask,
        p.rangePosition,
        settings.tuning.rangeWidthPct,
      );
      await this.prisma.dfaProfile.update({
        where: { id: p.id },
        data: {
          rank: priced.rank,
          rankSourceRef: priced.rankSourceRef,
          isTop15: priced.isTop15,
          honorsEligible: priced.honorsEligible,
          minSalary: min,
          maxSalary: max,
          marketValue: priced.ask.market.amount,
          marketBasis: priced.ask.market as unknown as Prisma.InputJsonValue,
          agePct: 0,
          temperaturePct: priced.ask.temperaturePct,
          baseAsk: minimumTrack ? min : baseAsk,
          ask,
          floor: minimumTrack
            ? min
            : Math.max(min, Math.round((ask * p.floorPct) / 100)),
          rangeLow: minimumTrack ? min : range.low,
          rangeHigh: minimumTrack ? min : range.high,
          minimumTrack,
          ...(minimumTrack
            ? {
                yearsWanted: Math.min(2, p.yearsWanted),
                wantsOption: false,
                bumpPct: 0,
              }
            : { wantsOption: wantsPlayerOption(priced.isTop15, priced.age) }),
        },
      });
      changed += 1;
    }
    this.logger.log(
      `Market ${marketId}: ${changed} profiles re-priced on the V6 pay curve.`,
    );
    return changed;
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
    // V6: a top-15 player no longer asks his max, so temperature moves him
    // like anyone else.
    if (p.status !== DfaProfileStatus.onMarket || p.minimumTrack) {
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
    if (bumpPct <= p.bumpPct) return p;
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
