import { HttpStatus, Injectable } from '@nestjs/common';
import {
  ContractSource,
  ContractType,
  DfaFunding,
  DfaGroupMode,
  DfaOfferKind,
  DfaOfferStatus,
  DfaProfileStatus,
  DfaReply,
  DfaWithdrawnBy,
  LeaguePlayerStatus,
  LeagueRole,
  Prisma,
} from '@prisma/client';
import { AppError } from '../../common/errors/appError';
import { PrismaService } from '../../prisma/prisma.service';
import { DpeService } from '../dpe/dpe.service';
import { birdRightsOf } from '../free-agency/free-agency.rules';
import {
  DfaContextService,
  etMidnight,
  HOUR,
  LeagueClock,
  LIVE_STATUSES,
  TeamPosition,
} from './dfa-context.service';
import { DfaMarketService } from './dfa-market.service';
import { DfaNotifyService } from './dfa-notify.service';
import { DfaStrengthService } from './dfa-strength.service';
import { replyDelayHours, type Motivation } from './engine/agent';
import { rangeAtLength } from './engine/ask';
import {
  birdCeiling,
  checkFunding,
  fundingYear1Cap,
  offersThatNoLongerFit,
  type FundingPosition,
  type LiveHold,
} from './engine/funding';
import {
  MAX_GROUP_SIZE,
  offerLimit,
  replyToOffer,
  WITHDRAW_COOLDOWN_HOURS,
  type MarketMode,
} from './engine/negotiation';
import {
  fixToLegal,
  fromYear1,
  lengthLimits,
  maxChangePct,
  maxSalary,
  money,
  over38Problem,
  proratedYear1,
  salaryProblems,
  shapeOf,
  type ContractKind,
  type DealKind,
  type Funding,
  type SalaryRules,
  type Shape,
} from './engine/salary';
import { offerValue, visibleOfferValue, type Tier } from './engine/scoring';
import {
  seasonDays,
  TEN_DAY_CLOCK_HOURS,
  TEN_DAY_LENGTH_DAYS,
  TEN_DAY_LIMIT_PER_TEAM,
  tenDayPay,
  tenDayWindow,
} from './engine/ten-day';

export type OfferInput = {
  leaguePlayerId: number;
  funding: DfaFunding;
  contractType: ContractType;
  salaries: number[];
  shape?: Shape;
  changePct?: number;
  playerOption?: boolean;
  teamOption?: boolean;
  /** Partially guaranteed contracts: the guaranteed amount per year. */
  guaranteedAmounts?: number[];
  groupId?: number | null;
  /** Start a new either/or group with this offer. */
  newGroup?: { mode: DfaGroupMode; timeoutDefault: 'confirm' | 'pass' } | null;
  /** Agree to withdraw the other route's offers (cap room vs MLE / BAE). */
  confirmSwitchRoute?: boolean;
  /** The one sealed, raise-only final offer after "nearing a decision". */
  final?: boolean;
};

type Db = Prisma.TransactionClient | PrismaService;

const ENGINE_KIND: Record<ContractType, ContractKind> = {
  standard: 'standard',
  supermax: 'supermax',
  nonGuaranteed: 'nonGuaranteed',
  partiallyGuaranteed: 'partiallyGuaranteed',
  veteranMinimum: 'veteranMinimum',
  rookieScale: 'rookieScale',
  twoWay: 'twoWay',
  // A 10-day deal is signed with the Veteran Minimum exception.
  tenDay: 'veteranMinimum',
};

/** Contract types an owner can offer a free agent (rookie scale is drafted). */
const OFFERABLE: ContractType[] = [
  ContractType.standard,
  ContractType.supermax,
  ContractType.nonGuaranteed,
  ContractType.partiallyGuaranteed,
  ContractType.veteranMinimum,
  ContractType.twoWay,
  ContractType.tenDay,
];

export const FUNDING_LABEL: Record<DfaFunding, string> = {
  capSpace: 'Cap room',
  birdRights: 'Bird rights',
  nonBird: 'Non-Bird rights',
  nonTaxpayerMle: 'Non-taxpayer mid-level',
  taxpayerMle: 'Taxpayer mid-level',
  roomMle: 'Room mid-level',
  biAnnual: 'Bi-annual exception',
  minimum: 'Veteran minimum',
  signAndTrade: 'Sign-and-trade',
  disabledPlayerException: 'Disabled Player Exception',
};

/** Sources that hard-cap the team at an apron for the league year. */
const HARD_CAP_APRON: Partial<Record<DfaFunding, 'first' | 'second'>> = {
  nonTaxpayerMle: 'first',
  biAnnual: 'first',
  signAndTrade: 'first',
  taxpayerMle: 'second',
};

/** Everything one team's offer to one player is checked against. */
export type Situation = Awaited<ReturnType<DfaOffersService['situation']>>;

@Injectable()
export class DfaOffersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ctx: DfaContextService,
    private readonly market: DfaMarketService,
    private readonly strength: DfaStrengthService,
    private readonly dpe: DpeService,
    private readonly notify: DfaNotifyService,
  ) {}

  // -------------------------------------------------------------------------
  // Who may act
  // -------------------------------------------------------------------------

  async assertTeamMember(leagueId: number, teamId: number, userId: number) {
    const member = await this.prisma.teamMember.findFirst({
      where: { leagueId, teamId, userId },
      select: { id: true },
    });
    if (!member) {
      throw new AppError(
        HttpStatus.FORBIDDEN,
        'Only this team’s owner or co-owner can make its free agency moves.',
      );
    }
  }

  async isCommissioner(leagueId: number, userId: number) {
    const m = await this.prisma.leagueMember.findUnique({
      where: { userId_leagueId: { userId, leagueId } },
      select: { role: true },
    });
    return (
      m?.role === LeagueRole.commissioner ||
      m?.role === LeagueRole.coCommissioner
    );
  }

  // -------------------------------------------------------------------------
  // The situation: phase, player, team, limits
  // -------------------------------------------------------------------------

  /** Which kind of negotiation a team is in with a player right now. */
  kindFor(clock: LeagueClock, isHome: boolean): DfaOfferKind | null {
    if (clock.phase === 'ownWindow')
      return isHome ? DfaOfferKind.ownWindow : null;
    if (
      clock.phase === 'moratorium' ||
      clock.phase === 'open' ||
      clock.phase === 'inSeason'
    ) {
      return DfaOfferKind.freeAgency;
    }
    return null;
  }

  /** Was the league created during this league year (its first season)? */
  async isFirstSeason(clock: LeagueClock) {
    const league = await this.prisma.league.findUnique({
      where: { id: clock.leagueId },
      select: { createdAt: true },
    });
    return !!league && league.createdAt >= clock.dates.leagueYearStart.start;
  }

  /**
   * V8 item 2: in its first season the own free agent window is closed, except
   * in an import league. The window is only offered to a player's home team,
   * and in an import league's first season that home team comes from the
   * import (an imported contract, or rights held with a cap hold, such as
   * Brunson). Whether the league was imported is read from its contracts, not
   * `setupMode`, because imported leagues can still carry the startup default.
   * A startup league's contracts are `startupSeed`, so it stays closed.
   */
  async ownWindowClosed(clock: LeagueClock) {
    if (!(await this.isFirstSeason(clock))) return false;
    const imported = await this.prisma.contract.findFirst({
      where: { leagueId: clock.leagueId, source: ContractSource.import },
      select: { id: true },
    });
    return !imported;
  }

  /**
   * The mode offer limits follow. V8 item 1: it comes from the league's own
   * calendar only (in-season from Start of Regular Season).
   */
  async modeFor(clock: LeagueClock): Promise<MarketMode | null> {
    return Promise.resolve(clock.mode);
  }

  async situation(
    leagueId: number,
    teamId: number,
    leaguePlayerId: number,
    now = new Date(),
  ) {
    const clock = await this.ctx.requireDynamic(leagueId, now);
    const lp = await this.prisma.leaguePlayer.findFirst({
      where: { id: leaguePlayerId, leagueId },
      select: { id: true, status: true },
    });
    if (!lp)
      throw new AppError(
        HttpStatus.NOT_FOUND,
        'Player not found in this league.',
      );
    if (
      lp.status !== LeaguePlayerStatus.freeAgent &&
      lp.status !== LeaguePlayerStatus.rightsHeld
    ) {
      throw new AppError(HttpStatus.BAD_REQUEST, 'He is not a free agent.');
    }
    const mode = await this.modeFor(clock);
    if (!mode) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        clock.phase === 'beforeOwnWindow'
          ? 'Free agency negotiations start with the own free agent window (Apr 26).'
          : 'Free agency is closed for this league year.',
      );
    }
    const profile = await this.market.ensureProfile(
      leagueId,
      leaguePlayerId,
      clock,
      now,
    );
    const facts = (await this.market.facts([leaguePlayerId])).get(
      leaguePlayerId,
    )!;
    const isHome = profile.homeTeamId === teamId;
    let kind = this.kindFor(clock, isHome);
    // §16 + V8 item 2: the own free agent window starts in a league's second
    // season, except for players on a roster in an import league's import.
    if (kind === DfaOfferKind.ownWindow && (await this.ownWindowClosed(clock)))
      kind = null;
    const position = await this.ctx.teamPosition(
      leagueId,
      teamId,
      clock.seasonStartYear,
    );
    const strengths = await this.strength.forToday(
      leagueId,
      clock.seasonStartYear,
      now,
    );
    const tier: Tier = strengths.get(teamId)?.tier ?? 'middle';
    const existing = kind
      ? await this.prisma.dfaOffer.findUnique({
          where: {
            kind_leaguePlayerId_teamId_seasonStartYear: {
              kind,
              leaguePlayerId,
              teamId,
              seasonStartYear: clock.seasonStartYear,
            },
          },
        })
      : null;
    const { tuning } = await this.market.agentSettings();
    return {
      clock,
      mode,
      kind,
      profile,
      facts,
      isHome,
      position,
      tier,
      strengths,
      existing,
      tuning,
      now,
    };
  }

  // -------------------------------------------------------------------------
  // Legality: every rule the offer screen checks as the owner types
  // -------------------------------------------------------------------------

  async holdsFor(
    leagueId: number,
    teamId: number,
    db: Db = this.prisma,
  ): Promise<LiveHold[]> {
    const rows = await db.dfaOffer.findMany({
      where: {
        leagueId,
        teamId,
        status: { in: LIVE_STATUSES },
        kind: { not: DfaOfferKind.extension },
      },
      select: {
        id: true,
        leaguePlayerId: true,
        funding: true,
        groupId: true,
        salaries: true,
        twoWay: true,
      },
    });
    return rows.map((r) => ({
      offerId: r.id,
      leaguePlayerId: r.leaguePlayerId,
      funding: r.funding as Funding,
      groupId: r.groupId,
      year1: r.salaries[0] ?? 0,
      twoWay: r.twoWay,
    }));
  }

  fundingPosition(p: TeamPosition): FundingPosition {
    return {
      capRoom: p.capRoom,
      exceptions: {
        nonTaxpayerMle: p.exceptions.nonTaxpayerMle,
        taxpayerMle: p.exceptions.taxpayerMle,
        roomMle: p.exceptions.roomMle,
        biAnnual: p.exceptions.biAnnual,
      },
      taxPayroll: p.taxPayroll,
      hardCap: p.hardCap?.amount ?? null,
      firstApron: p.cap.firstApron,
      secondApron: p.cap.secondApron,
      openStandard: p.maxRoster - p.rosterCount - p.agreedStandard,
      openTwoWay: p.maxTwoWay - p.twoWayCount - p.agreedTwoWay,
    };
  }

  /** Funding sources this team could use for this player, with the Year 1 each allows. */
  async fundingOptions(
    s: Situation,
    holds: LiveHold[],
    groupId: number | null = null,
  ) {
    const fp = this.fundingPosition(s.position);
    const bird =
      s.isHome && s.profile.homeHasBird
        ? 'full'
        : s.isHome
          ? birdRightsOf(s.facts.birdYears)
          : 'none';
    const max = this.maxFor(s, false);
    const out: {
      funding: DfaFunding;
      label: string;
      year1Cap: number | null;
      available: boolean;
      why: string | null;
      /** V6 (page 20): what a deal through this source looks like. */
      minYears: number;
      maxYears: number;
      maxRaisePct: number;
      hardCap: { apron: 'first' | 'second'; amount: number } | null;
    }[] = [];
    const isOfferSheet = s.profile.isRestricted && !s.isHome;
    const dealKind: DealKind =
      s.kind === DfaOfferKind.ownWindow ? 'ownFreeAgentWindow' : 'freeAgency';
    const push = (
      funding: DfaFunding,
      available: boolean,
      why: string | null,
      cap: number | null,
    ) => {
      const kind: ContractKind =
        funding === DfaFunding.minimum ? 'veteranMinimum' : 'standard';
      const length = lengthLimits({
        dealKind,
        funding: funding as Funding,
        contractKind: kind,
        ownTeam: s.isHome,
        bird: funding === DfaFunding.birdRights ? bird : 'none',
        isOfferSheet,
      });
      const apron = HARD_CAP_APRON[funding] ?? null;
      const apronAmount =
        apron === 'first'
          ? s.position.cap.firstApron
          : apron === 'second'
            ? s.position.cap.secondApron
            : null;
      out.push({
        funding,
        label: FUNDING_LABEL[funding],
        year1Cap: cap,
        available,
        why,
        minYears: length.min,
        maxYears: length.max,
        maxRaisePct: maxChangePct({
          funding: funding as Funding,
          contractKind: kind,
          dealKind,
        }),
        hardCap:
          apron && apronAmount !== null && apronAmount !== undefined
            ? { apron, amount: apronAmount }
            : null,
      });
    };

    const room = fundingYear1Cap(
      'capSpace',
      fp,
      holds.filter((h) => h.leaguePlayerId !== s.profile.leaguePlayerId),
      groupId,
    );
    push(
      DfaFunding.capSpace,
      (room ?? 0) > 0,
      (room ?? 0) > 0
        ? null
        : s.position.tier === 'belowCap'
          ? 'No cap room left.'
          : 'You are over the cap.',
      room,
    );

    for (const f of [
      'nonTaxpayerMle',
      'taxpayerMle',
      'roomMle',
      'biAnnual',
    ] as const) {
      const amount = s.position.exceptions[f];
      if (amount === null) {
        push(DfaFunding[f], false, this.exceptionBlocked(s, f), null);
        continue;
      }
      const cap = fundingYear1Cap(
        f,
        fp,
        holds.filter((h) => h.leaguePlayerId !== s.profile.leaguePlayerId),
        groupId,
      );
      push(
        DfaFunding[f],
        (cap ?? 0) > 0,
        (cap ?? 0) > 0 ? null : 'Nothing left of this exception.',
        cap,
      );
    }

    push(DfaFunding.minimum, true, null, s.profile.minSalary);

    // V6 (page 20): Bird rights come last, as in the mockup.
    if (s.isHome && s.facts.status === LeaguePlayerStatus.rightsHeld) {
      if (bird === 'full' || bird === 'early') {
        const cap =
          bird === 'full'
            ? max
            : birdCeiling({
                bird: 'early',
                previousSalary: s.facts.previousSalary ?? 0,
                averageSalary: s.position.cap.averagePlayerSalary,
                minimum: s.profile.minSalary,
                max,
              });
        push(DfaFunding.birdRights, true, null, cap);
      } else {
        push(
          DfaFunding.nonBird,
          true,
          null,
          birdCeiling({
            bird: 'none',
            previousSalary: s.facts.previousSalary ?? 0,
            averageSalary: s.position.cap.averagePlayerSalary,
            minimum: s.profile.minSalary,
            max,
          }),
        );
      }
    } else if (!s.isHome && s.facts.status === LeaguePlayerStatus.rightsHeld) {
      // V6 (page 20): shown greyed so the owner sees why it isn't there.
      push(
        DfaFunding.birdRights,
        false,
        'Only his current team can use these.',
        null,
      );
    }

    const dpe = await this.dpe.available(
      s.clock.leagueId,
      s.position.teamId,
      s.now,
    );
    // V6 (page 16, item 9): listed with what is left of it. Each exception
    // is used once, so the most a signing can use is the largest one.
    if (dpe.length > 0)
      push(
        DfaFunding.disabledPlayerException,
        true,
        null,
        Math.max(...dpe.map((d) => d.amount)),
      );

    // Sign-and-trade: the team holding his rights signs him and trades him.
    if (
      !s.isHome &&
      s.profile.homeTeamId &&
      s.facts.status === LeaguePlayerStatus.rightsHeld &&
      s.mode !== 'inSeason' &&
      s.kind === DfaOfferKind.freeAgency
    ) {
      push(DfaFunding.signAndTrade, true, null, this.maxFor(s, true));
    }
    return out;
  }

  /** Why a team can't use this exception at all (V6 page 20 greyed card). */
  private exceptionBlocked(
    s: Situation,
    f: 'nonTaxpayerMle' | 'taxpayerMle' | 'roomMle' | 'biAnnual',
  ): string {
    const p = s.position;
    if (f === 'roomMle')
      return 'Only for teams under the cap, or that used cap room.';
    if (p.usedCapRoomThisSeason)
      return 'You used cap room this season, which gives this up.';
    if (p.tier === 'belowCap')
      return 'You are under the cap: use cap room or the Room Exception.';
    if (p.tier === 'capNotSet') return 'The salary cap isn’t set yet.';
    if (
      p.isRepeatTaxpayer &&
      (p.tier === 'luxuryTax' ||
        p.tier === 'firstApron' ||
        p.tier === 'secondApron')
    )
      return 'A repeat taxpayer over the tax line can’t use it.';
    if (p.tier === 'secondApron') return 'You are over the second apron.';
    if (p.tier === 'firstApron') return 'You are over the first apron.';
    return 'Your team can’t use it right now.';
  }

  maxFor(s: Situation, signAndTrade: boolean) {
    return maxSalary({
      salaryCap: s.position.cap.salaryCap,
      yearsOfService: s.facts.yearsOfService,
      previousFinalYearSalary: s.facts.previousSalary,
      honorsEligible: s.profile.honorsEligible,
      supermaxEligible: s.facts.supermaxEligible,
      ownTeam: s.isHome,
      signAndTrade,
      rookieExtension: false,
    }).amount;
  }

  /** The salary rules for these terms (length, raises, Year 1 cap, minimum). */
  async rulesFor(
    s: Situation,
    input: Pick<OfferInput, 'funding' | 'contractType' | 'groupId'>,
    holds: LiveHold[],
  ): Promise<SalaryRules & { notes: string[] }> {
    const funding = input.funding as Funding;
    const contractKind = ENGINE_KIND[input.contractType];
    const dealKind: DealKind =
      s.kind === DfaOfferKind.ownWindow ? 'ownFreeAgentWindow' : 'freeAgency';
    const isOfferSheet = s.profile.isRestricted && !s.isHome;
    const bird: 'full' | 'early' | 'none' =
      s.isHome && funding === 'birdRights'
        ? s.profile.homeHasBird
          ? 'full'
          : birdRightsOf(s.facts.birdYears)
        : 'none';
    const length = lengthLimits({
      dealKind,
      funding,
      contractKind,
      ownTeam: s.isHome,
      bird,
      isOfferSheet,
    });
    const options = await this.fundingOptions(s, holds, input.groupId ?? null);
    const opt = options.find((o) => o.funding === input.funding);
    const notes: string[] = [];
    const max = this.maxFor(s, input.funding === DfaFunding.signAndTrade);
    let year1Cap = max;
    let year1CapReason = `his max (${money(max)})`;
    if (
      opt?.year1Cap !== null &&
      opt?.year1Cap !== undefined &&
      opt.year1Cap < year1Cap
    ) {
      year1Cap = opt.year1Cap;
      year1CapReason = `${FUNDING_LABEL[input.funding].toLowerCase()} (${money(opt.year1Cap)})`;
    }
    const twoWay = input.contractType === ContractType.twoWay;
    return {
      year1Cap: twoWay ? 0 : year1Cap,
      year1CapReason,
      minimum: twoWay ? 0 : s.profile.minSalary,
      maxChangePct: maxChangePct({ funding, contractKind, dealKind }),
      minYears: length.min,
      maxYears: length.max,
      lengthReason: length.why,
      notes,
    };
  }

  /** The veteran-minimum salaries for 1 or 2 years (per the scale). */
  async minimumSalaries(s: Situation, years: number) {
    const out = [s.profile.minSalary];
    if (years >= 2) {
      const next = await this.ctx.capFor(
        s.clock.leagueId,
        s.clock.seasonStartYear + 1,
      );
      out.push(
        await this.ctx.minimumSalary(
          next.salaryCap || s.position.cap.salaryCap,
          Math.min(10, s.facts.yearsOfService + 1),
        ),
      );
    }
    return out;
  }

  /**
   * V6 5.1: whether this team can offer him a 10-day contract now, what it
   * pays, and how many it has already signed him to this season.
   */
  async tenDayFor(s: Situation) {
    const opensAt = etMidnight(s.clock.dates.tenDayContractsOpen.start);
    const window = tenDayWindow(s.now, opensAt, s.clock.closesAt);
    const pay = tenDayPay(
      s.profile.minSalary,
      seasonDays(s.clock.inSeasonAt, s.clock.seasonEndAt),
    );
    const signedWithTeam = await this.prisma.contract.count({
      where: {
        leagueId: s.clock.leagueId,
        leaguePlayerId: s.profile.leaguePlayerId,
        teamId: s.position.teamId,
        contractType: ContractType.tenDay,
        signedSeasonStartYear: s.clock.seasonStartYear,
      },
    });
    let why = window.why;
    if (!why && s.mode !== 'inSeason')
      why = '10-day contracts are signed during the regular season.';
    if (!why && signedWithTeam >= TEN_DAY_LIMIT_PER_TEAM)
      why =
        'He has signed two 10-day contracts with your team this season: sign him to a standard contract covering at least the rest of the season, or let him go.';
    return {
      available: !why,
      why,
      pay,
      days: TEN_DAY_LENGTH_DAYS,
      opensAt,
      lastDayAt: window.lastDayAt,
      signedWithTeam,
      limit: TEN_DAY_LIMIT_PER_TEAM,
    };
  }

  /**
   * All problems with an offer, in the order the screen lists them. An empty
   * list means it can be sent (apart from the route switch, returned apart).
   */
  async check(s: Situation, input: OfferInput, db: Db = this.prisma) {
    const problems: string[] = [];
    const holds = await this.holdsFor(s.clock.leagueId, s.position.teamId, db);
    const rules = await this.rulesFor(s, input, holds);
    const twoWay = input.contractType === ContractType.twoWay;
    const years = input.salaries.length;

    if (!OFFERABLE.includes(input.contractType)) {
      problems.push('That contract type can’t be offered to a free agent.');
    }
    const tenDay = input.contractType === ContractType.tenDay;
    if (tenDay) {
      const t = await this.tenDayFor(s);
      if (t.why) problems.push(t.why);
      if (input.funding !== DfaFunding.minimum)
        problems.push(
          'A 10-day contract is signed with the Veteran Minimum exception.',
        );
      if (years !== 1)
        problems.push('A 10-day contract is one deal, not years.');
      else if (input.salaries[0] !== t.pay)
        problems.push(
          `A 10-day contract pays his prorated minimum: ${money(t.pay)}.`,
        );
      if (input.playerOption || input.teamOption)
        problems.push('A 10-day contract has no options.');
      if (input.groupId || input.newGroup)
        problems.push('10-day offers can’t be in an either/or group.');
    }
    if (
      input.contractType === ContractType.supermax &&
      !(s.isHome && s.profile.honorsEligible && s.facts.supermaxEligible)
    ) {
      problems.push(
        'Only his own team can offer a supermax, and only to a player with the honors for it (All-Fantasy or MVFP).',
      );
    }
    if (twoWay) {
      if (s.facts.yearsOfService > 3) {
        problems.push(
          'Two-way contracts are for players with 3 or fewer years of experience.',
        );
      }
      if (input.playerOption || input.teamOption) {
        problems.push('Two-way contracts have no options.');
      }
      if (
        input.funding !== DfaFunding.minimum &&
        input.funding !== DfaFunding.capSpace
      ) {
        problems.push(
          'A two-way contract costs $0 against the cap; fund it as a minimum contract.',
        );
      }
    }
    if (
      !tenDay &&
      (input.funding === DfaFunding.minimum ||
        input.contractType === ContractType.veteranMinimum)
    ) {
      if (!twoWay) {
        const mins = await this.minimumSalaries(s, Math.min(2, years));
        if (years > 2) problems.push('Veteran minimum deals run 1–2 years.');
        else if (input.salaries.some((v, i) => v !== mins[i])) {
          problems.push(
            `A minimum contract pays the minimum for his years of service: ${mins.map(money).join(', ')}.`,
          );
        }
      }
    }
    if (input.playerOption && input.teamOption) {
      problems.push(
        'An offer can carry a player option or a team option, not both.',
      );
    }
    if (input.funding === DfaFunding.signAndTrade) {
      if (years < 3 || years > 4)
        problems.push('A sign-and-trade runs 3 or 4 years.');
      if (input.contractType !== ContractType.standard) {
        problems.push(
          'A sign-and-trade is a standard contract with Year 1 fully guaranteed.',
        );
      }
      if (input.groupId || input.newGroup) {
        problems.push('Sign-and-trade offers can’t be in an either/or group.');
      }
    }
    if (input.contractType === ContractType.partiallyGuaranteed) {
      const g = input.guaranteedAmounts ?? [];
      if (g.length !== years)
        problems.push('Name a guaranteed amount for every year.');
      else if (g.some((v, i) => v < 0 || v > input.salaries[i])) {
        problems.push(
          'A guaranteed amount can’t be more than that year’s salary.',
        );
      } else if (g.every((v, i) => v === input.salaries[i])) {
        problems.push(
          'Every year is fully guaranteed: offer a standard contract instead.',
        );
      }
    }

    // Length, raises, Year 1 cap, minimum (twoWay: no money checks).
    // A minimum deal pays the scale each year (checked above), so the raise
    // rule doesn't apply to it.
    const minimumDeal =
      input.funding === DfaFunding.minimum ||
      input.contractType === ContractType.veteranMinimum;
    if (!twoWay && !minimumDeal) {
      for (const p of salaryProblems(input.salaries, rules))
        problems.push(p.message);
    } else if (years < rules.minYears || years > rules.maxYears) {
      problems.push(rules.lengthReason);
    }

    const over38 = over38Problem({
      years,
      startSeasonStartYear: s.clock.seasonStartYear,
      birthdate: s.facts.birthdate,
    });
    if (over38) problems.push(over38);

    // Offer sheets: only after free agency opens and before Oct 6.
    if (s.profile.isRestricted && !s.isHome && s.now >= s.clock.complianceAt) {
      problems.push(
        'Offer sheets can’t be signed after the compliance deadline (Oct 6).',
      );
    }

    // Funding and holds.
    let conflicting: number[] = [];
    if (!twoWay && input.funding !== DfaFunding.minimum) {
      const offerId = s.existing?.id ?? -1;
      const res = checkFunding({
        position: this.fundingPosition(s.position),
        holds,
        offer: {
          offerId,
          leaguePlayerId: s.profile.leaguePlayerId,
          funding: input.funding as Funding,
          groupId: input.groupId ?? null,
          year1: input.salaries[0] ?? 0,
          twoWay,
        },
        replacing: s.existing?.id ?? null,
      });
      problems.push(...res.problems);
      conflicting = res.conflicting;
      if (input.funding === DfaFunding.disabledPlayerException) {
        const pick = await this.dpe.pickForSigning(
          s.clock.leagueId,
          s.position.teamId,
          {
            years,
            firstYearSalary: input.salaries[0] ?? 0,
          },
        );
        if (pick.id === null)
          problems.push(
            pick.problem ?? 'No Disabled Player Exception covers this offer.',
          );
      }
      const fundingOpts = await this.fundingOptions(
        s,
        holds,
        input.groupId ?? null,
      );
      const opt = fundingOpts.find((o) => o.funding === input.funding);
      if (!opt || !opt.available)
        problems.push(
          opt?.why
            ? `${FUNDING_LABEL[input.funding]}: ${opt.why}`
            : `${FUNDING_LABEL[input.funding]} isn’t available to your team for this player.`,
        );
    } else {
      const fp = this.fundingPosition(s.position);
      if (twoWay ? fp.openTwoWay < 1 : fp.openStandard < 1) {
        problems.push(
          twoWay
            ? 'No open two-way spot.'
            : 'No open roster spot: agreed deals count against the roster.',
        );
      }
    }

    return { problems, conflicting, rules, holds };
  }

  /** Value to the player, with the adjustments that made it (§6). */
  score(
    s: Pick<Situation, 'profile' | 'tuning'>,
    input: {
      teamId: number;
      salaries: number[];
      twoWay: boolean;
      playerOption: boolean;
      teamOption: boolean;
      contractType: ContractType;
      guaranteedAmounts?: number[];
    },
    tier: Tier,
    burnedBridge: boolean,
  ) {
    const partial =
      input.contractType === ContractType.nonGuaranteed ||
      (input.contractType === ContractType.partiallyGuaranteed &&
        (input.guaranteedAmounts ?? []).some((g, i) => g < input.salaries[i]));
    // Two-way offers carry $0; they are valued on his minimum so they can be
    // compared with each other (a standard offer always wins anyway).
    const salaries = input.twoWay
      ? input.salaries.map(() => s.profile.minSalary)
      : input.salaries;
    return offerValue(
      {
        teamId: input.teamId,
        salaries,
        twoWay: input.twoWay,
        hasPlayerOption: input.playerOption,
        hasTeamOptionOrPartial: input.teamOption || partial,
        isHomeTeam: s.profile.homeTeamId === input.teamId,
        tier,
        burnedBridge,
      },
      {
        yearsWanted: s.profile.yearsWanted,
        wantsPlayerOption: s.profile.wantsOption,
        isTop15: s.profile.isTop15,
        motivation: s.profile.motivation as Motivation,
        yearsWithTeam: s.profile.yearsWithTeam,
      },
      s.tuning.scoring,
    );
  }

  /**
   * V8 item 6 — what his own team pays per year to meet his ask, at the years
   * he wants (and the option he wants): the offer screen's Re-sign fill, so
   * the free agency page's "Pay this now and he signs" is the same figure.
   * A minimum-track player asks his minimum.
   */
  async homeAsks(
    teamId: number,
    profiles: (Pick<
      Situation['profile'],
      'homeTeamId' | 'yearsWanted' | 'wantsOption' | 'isTop15' | 'minSalary'
    > & { id: number; ask: number; minimumTrack: boolean })[],
  ) {
    const out = new Map<number, number>();
    if (!profiles.length) return out;
    const { tuning } = await this.market.agentSettings();
    for (const p of profiles) {
      if (p.minimumTrack) {
        out.set(p.id, p.minSalary);
        continue;
      }
      const n = p.yearsWanted;
      const { pct } = this.visible(
        { profile: p as Situation['profile'], tuning },
        {
          teamId,
          salaries: Array.from({ length: n }, () => 1),
          twoWay: false,
          playerOption: p.wantsOption && n > 1,
          teamOption: false,
          contractType: ContractType.standard,
        },
      );
      out.set(p.id, Math.round(p.ask / (1 + pct / 100)));
    }
    return out;
  }

  /**
   * V6: the value from what the owner can see — length, options, home team.
   * Used for the live check, the "For N years" line and the agent's reply;
   * hidden motivation and team tier count only when he decides (score()).
   */
  visible(
    s: Pick<Situation, 'profile' | 'tuning'>,
    input: {
      teamId: number;
      salaries: number[];
      twoWay: boolean;
      playerOption: boolean;
      teamOption: boolean;
      contractType: ContractType;
      guaranteedAmounts?: number[];
    },
  ) {
    const partial =
      input.contractType === ContractType.nonGuaranteed ||
      (input.contractType === ContractType.partiallyGuaranteed &&
        (input.guaranteedAmounts ?? []).some((g, i) => g < input.salaries[i]));
    const salaries = input.twoWay
      ? input.salaries.map(() => s.profile.minSalary)
      : input.salaries;
    const v = visibleOfferValue(
      {
        salaries,
        twoWay: input.twoWay,
        hasPlayerOption: input.playerOption,
        hasTeamOptionOrPartial: input.teamOption || partial,
        isHomeTeam: s.profile.homeTeamId === input.teamId,
      },
      {
        yearsWanted: s.profile.yearsWanted,
        wantsPlayerOption: s.profile.wantsOption,
        isTop15: s.profile.isTop15,
      },
      s.tuning.scoring,
    );
    return { ...v, pct: v.adjustments.reduce((t, a) => t + a.pct, 0) };
  }

  /** The live check line under the numbers (§20). Never shows the exact ask in free agency. */
  liveCheck(s: Situation, value: number, aav: number, years: number) {
    if (s.kind === DfaOfferKind.ownWindow) {
      if (value >= s.profile.ask) {
        return {
          ok: true,
          text: `Average ${money(aav)} per year: meets his ask.`,
        };
      }
      const gap = Math.round(((s.profile.ask - value) / s.profile.ask) * 100);
      return {
        ok: false,
        text: `Average ${money(aav)} per year: ${gap}% below his ask. (He may still accept below his ask through his hometown discount.)`,
      };
    }
    if (value >= s.profile.rangeLow || s.profile.minimumTrack) {
      return {
        ok: true,
        text: `Inside his asking range for ${years} year${years === 1 ? '' : 's'}.`,
      };
    }
    return {
      ok: false,
      text: 'Below his asking range: this offer will be declined automatically.',
    };
  }

  // -------------------------------------------------------------------------
  // The offer screen (§20): everything it needs, in one read
  // -------------------------------------------------------------------------

  async screen(
    leagueId: number,
    teamId: number,
    leaguePlayerId: number,
    userId: number,
  ) {
    await this.assertTeamMember(leagueId, teamId, userId);
    const s = await this.situation(leagueId, teamId, leaguePlayerId);
    if (!s.kind) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        s.clock.phase === 'ownWindow' && s.isHome
          ? 'The own free agent window starts in the league’s second season. Offers open with the moratorium.'
          : 'Only his current team can negotiate with him until the moratorium opens.',
      );
    }
    const holds = await this.holdsFor(leagueId, teamId);
    const options = await this.fundingOptions(s, holds);
    // A minimum-track player is offered the minimum (§3).
    const preferred =
      (s.profile.minimumTrack
        ? options.find((o) => o.funding === DfaFunding.minimum)
        : undefined) ??
      options.find((o) => o.funding === DfaFunding.birdRights && o.available) ??
      options.find((o) => o.funding === DfaFunding.capSpace && o.available) ??
      options.find((o) => o.available && o.funding !== DfaFunding.minimum) ??
      options.find((o) => o.funding === DfaFunding.minimum)!;
    const rules = await this.rulesFor(
      s,
      { funding: preferred.funding, contractType: ContractType.standard },
      holds,
    );
    const years = Math.min(
      Math.max(s.profile.yearsWanted, rules.minYears),
      rules.maxYears,
    );
    const own = s.kind === DfaOfferKind.ownWindow;
    // V8 item 6: his own team also sees (and starts at) his exact ask in the
    // moratorium, as the free agency page's Your free agents section shows it.
    const exactAsk = own || (s.isHome && s.clock.phase === 'moratorium');

    // §20 fill: exact ask (own window) or the middle of the range (FA),
    // adjusted for the length, capped by his max and the funding source.
    // V6: by the same visible formula as the live check (length, the option
    // he wants on a multi-year deal, home team), never anything hidden.
    const pctFor = (n: number) =>
      this.visible(s, {
        teamId,
        salaries: Array.from({ length: n }, () => 1),
        twoWay: false,
        playerOption: s.profile.wantsOption && n > 1,
        teamOption: false,
        contractType: ContractType.standard,
      }).pct;
    const lengthAdj = pctFor(years);
    const target = exactAsk
      ? s.profile.ask
      : Math.round((s.profile.rangeLow + s.profile.rangeHigh) / 2);
    const needed = Math.round(target / (1 + lengthAdj / 100));
    // §20: changing the years refills to what he'd need at that length.
    const neededByYears = [1, 2, 3, 4, 5].map((n) => ({
      years: n,
      average: Math.round(target / (1 + pctFor(n) / 100)),
      range: own
        ? null
        : rangeAtLength(
            { low: s.profile.rangeLow, high: s.profile.rangeHigh },
            pctFor(n),
          ),
    }));
    let fillNote: string | null = null;
    let average = needed;
    if (average > rules.year1Cap) {
      average = rules.year1Cap;
      fillNote = `Capped by ${rules.year1CapReason}: the screen couldn’t reach the amount it wanted.`;
    }
    const salaries = s.profile.minimumTrack
      ? await this.minimumSalaries(s, Math.min(years, 2))
      : fromYear1(average, years, 'flat', 0);
    const value = this.visible(s, {
      teamId,
      salaries,
      twoWay: false,
      playerOption: s.profile.wantsOption && salaries.length > 1,
      teamOption: false,
      contractType: ContractType.standard,
    });
    const range = rangeAtLength(
      { low: s.profile.rangeLow, high: s.profile.rangeHigh },
      lengthAdj,
    );
    const mode = s.mode;
    const limit = own
      ? 3
      : offerLimit({ mode, minimumTrack: s.profile.minimumTrack });
    const groups = await this.prisma.dfaOfferGroup.findMany({
      where: { leagueId, teamId, seasonStartYear: s.clock.seasonStartYear },
      orderBy: { priority: 'asc' },
      include: {
        offers: {
          where: { status: { in: LIVE_STATUSES } },
          select: { id: true, leaguePlayerId: true },
        },
      },
    });
    const rank = s.profile.rank;
    // V6 (page 20) top card: his position and the market temperature.
    const [lp, market] = await Promise.all([
      this.prisma.leaguePlayer.findUnique({
        where: { id: leaguePlayerId },
        select: { player: { select: { position: true } } },
      }),
      this.prisma.dfaMarket.findFirst({
        where: { leagueId, seasonStartYear: s.clock.seasonStartYear },
        select: { temperature: true, temperaturePct: true },
      }),
    ]);
    return {
      kind: s.kind,
      mode,
      phase: s.clock.phase,
      paused: s.clock.paused,
      seasonStartYear: s.clock.seasonStartYear,
      player: {
        leaguePlayerId,
        homeTeamId: s.profile.homeTeamId,
        name: s.facts.name,
        rank,
        age: s.profile.age,
        yearsOfService: s.facts.yearsOfService,
        isRestricted: s.profile.isRestricted,
        isTop15: s.profile.isTop15,
        minimumTrack: s.profile.minimumTrack,
        yearsWanted: s.profile.yearsWanted,
        wantsOption: s.profile.wantsOption,
        maxSalary: this.maxFor(s, false),
        minSalary: s.profile.minSalary,
        // His own team sees his exact ask (own window, moratorium); everyone
        // else the range.
        // V8 item 6: what his own team pays at the years he wants, the same
        // figure as the free agency page's Your free agents section.
        ask: exactAsk
          ? Math.round(target / (1 + pctFor(s.profile.yearsWanted) / 100))
          : null,
        range: own
          ? null
          : { low: s.profile.rangeLow, high: s.profile.rangeHigh },
        rangeAtLength: own ? null : range,
        breakdown: this.breakdown(s),
        position: lp?.player.position ?? null,
      },
      market: {
        temperature: market?.temperature ?? null,
        temperaturePct: market?.temperaturePct ?? 0,
      },
      team: {
        teamId,
        tier: s.tier,
        isHome: s.isHome,
        capRoom: s.position.capRoom,
        payroll: s.position.payroll,
        openStandard: this.fundingPosition(s.position).openStandard,
        openTwoWay: this.fundingPosition(s.position).openTwoWay,
        hardCap: s.position.hardCap,
      },
      fundingOptions: options,
      neededByYears,
      fill: {
        funding: preferred.funding,
        contractType: s.profile.minimumTrack
          ? ContractType.veteranMinimum
          : ContractType.standard,
        years,
        shape: 'flat' as Shape,
        changePct: 0,
        salaries,
        playerOption: s.profile.wantsOption && salaries.length > 1,
        note: fillNote,
        // Owners never see an offer's score (§15), so no value here.
        liveCheck: this.liveCheck(s, value.value, value.aav, salaries.length),
      },
      rules,
      legalChangePcts: Array.from(
        { length: rules.maxChangePct + 1 },
        (_, i) => i,
      ),
      limits: {
        allowed: limit,
        used: s.existing?.offersUsed ?? 0,
        cooldownUntil: s.existing?.cooldownUntil ?? null,
        burnedBridge: s.existing?.burnedBridge ?? false,
        locked: this.lockedFor(s),
        finalAvailable: this.finalAvailable(s),
        barred: s.profile.barredTeamIds.includes(teamId),
      },
      // V6 5.1: the "10-Day" contract type on the offer screen.
      tenDay: await this.tenDayFor(s),
      myOffer: s.existing ? this.ownView(s.existing) : null,
      previousOffers: await this.previousOffers({
        leagueId,
        teamId,
        leaguePlayerId,
        seasonStartYear: s.clock.seasonStartYear,
        extension: false,
      }),
      groups: groups.map((g) => ({
        id: g.id,
        funding: g.funding,
        mode: g.mode,
        priority: g.priority,
        timeoutDefault: g.timeoutDefault,
        size: g.offers.length,
        full: g.offers.length >= MAX_GROUP_SIZE,
      })),
      checklist: this.checklist(s, salaries.length, s.profile.wantsOption),
    };
  }

  /** §3 breakdown card: how his range was set, without his hidden values. */
  breakdown(s: Pick<Situation, 'profile'>) {
    const p = s.profile;
    const basis = p.marketBasis as {
      basis?: string;
      askUsesPreviousSeason?: boolean;
    };
    return {
      rank: p.rank,
      marketValue: p.marketValue,
      basis: basis?.basis ?? null,
      // V6: "Ask based on previous season" (under 15 games when priced).
      askUsesPreviousSeason: basis?.askUsesPreviousSeason ?? false,
      agePct: p.agePct,
      temperaturePct: p.temperaturePct,
      interestBumpPct: p.bumpPct,
      dropsApplied: p.dropsApplied,
      isTop15: p.isTop15,
      minimumTrack: p.minimumTrack,
    };
  }

  /** Pre-send checklist (§5): years, option, team tier. No percentages or motivations. */
  checklist(s: Situation, years: number, hasOption: boolean) {
    return [
      {
        label: `Matches the years he wants (${s.profile.yearsWanted})`,
        ok: years === s.profile.yearsWanted,
      },
      {
        label: s.profile.wantsOption
          ? 'Includes the player option he wants'
          : 'He hasn’t asked for a player option',
        ok: !s.profile.wantsOption || hasOption,
      },
      {
        label: `Your team tier: ${s.tier[0].toUpperCase()}${s.tier.slice(1)}`,
        ok: true,
      },
    ];
  }

  ownView(o: {
    id: number;
    status: DfaOfferStatus;
    funding: DfaFunding;
    contractType: ContractType;
    salaries: number[];
    playerOption: boolean;
    teamOption: boolean;
    reply: string | null;
    counterAsk: number | null;
    message: string | null;
    replyDueAt: Date | null;
    offersUsed: number;
    isFinal: boolean;
    groupId: number | null;
    agreedAt: Date | null;
    confirmDeadline: Date | null;
    matchDeadline: Date | null;
    isOfferSheet: boolean;
    cooldownUntil: Date | null;
    burnedBridge: boolean;
    kind: DfaOfferKind;
  }) {
    // Owners never see their offer's score.
    return {
      id: o.id,
      kind: o.kind,
      status: o.status,
      funding: o.funding,
      contractType: o.contractType,
      salaries: o.salaries,
      playerOption: o.playerOption,
      teamOption: o.teamOption,
      reply: o.reply,
      counterAsk: o.counterAsk,
      message: o.message,
      replyPending:
        o.reply === null && (o.status === 'sent' || o.status === 'final'),
      offersUsed: o.offersUsed,
      isFinal: o.isFinal,
      groupId: o.groupId,
      agreedAt: o.agreedAt,
      confirmDeadline: o.confirmDeadline,
      matchDeadline: o.matchDeadline,
      isOfferSheet: o.isOfferSheet,
      cooldownUntil: o.cooldownUntil,
      burnedBridge: o.burnedBridge,
    };
  }

  /** Locked once "nearing a decision" is out (in-season: only teams in talks). */
  lockedFor(s: Situation) {
    const p = s.profile;
    return !!p.nearingAlertAt && !!p.decisionAt && p.decisionAt > s.now;
  }

  finalAvailable(s: Situation) {
    return (
      this.lockedFor(s) &&
      !!s.existing &&
      LIVE_STATUSES.includes(s.existing.status) &&
      !s.existing.finalUsed
    );
  }

  // -------------------------------------------------------------------------
  // Sending and revising
  // -------------------------------------------------------------------------

  async send(
    leagueId: number,
    teamId: number,
    userId: number,
    input: OfferInput,
    now = new Date(),
  ) {
    await this.assertTeamMember(leagueId, teamId, userId);
    const s = await this.situation(leagueId, teamId, input.leaguePlayerId, now);
    if (s.clock.paused) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'Free agency is paused by the commissioner.',
      );
    }
    if (!s.kind) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'Only his current team can negotiate with him until the moratorium opens.',
      );
    }
    if (s.profile.status !== DfaProfileStatus.onMarket) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'He has already agreed to terms.',
      );
    }
    if (s.profile.barredTeamIds.includes(teamId)) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'Your team is barred from him for the rest of this free agency (a deal it agreed couldn’t be signed).',
      );
    }
    if (input.funding === DfaFunding.signAndTrade) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'A sign-and-trade is sent through the sign-and-trade flow, not straight to the player.',
      );
    }
    const twoWay = input.contractType === ContractType.twoWay;
    if (twoWay) input.salaries = input.salaries.map(() => 0);
    if (input.salaries.length === 0)
      throw new AppError(HttpStatus.BAD_REQUEST, 'Pick at least one year.');
    if (input.salaries.some((v) => !Number.isInteger(v) || v < 0)) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'Salaries must be whole dollars.',
      );
    }

    const existing = s.existing;
    const live = existing && LIVE_STATUSES.includes(existing.status);
    const locked = this.lockedFor(s);
    const mode = s.mode;
    const limit =
      s.kind === DfaOfferKind.ownWindow
        ? 3
        : offerLimit({ mode, minimumTrack: s.profile.minimumTrack });

    // §5 final offer: sealed, raise-only, once, even with the 3 used.
    let isFinal = false;
    if (locked) {
      const inTalks = live;
      if (!inTalks) {
        if (mode !== 'inSeason') {
          throw new AppError(
            HttpStatus.BAD_REQUEST,
            'He is nearing a decision: offers are locked. Teams not already in talks can’t join now.',
          );
        }
      } else {
        if (!input.final) {
          throw new AppError(
            HttpStatus.BAD_REQUEST,
            'He is nearing a decision: offers are locked. You can send one sealed final offer.',
          );
        }
        if (existing.finalUsed) {
          throw new AppError(
            HttpStatus.BAD_REQUEST,
            'Your final offer has already been sent.',
          );
        }
        isFinal = true;
      }
    } else if (input.final) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'A final offer is only possible once he is nearing a decision.',
      );
    }

    // Limits, cooldown, burned bridge.
    let burnedBridge = existing?.burnedBridge ?? false;
    if (existing && !isFinal) {
      if (existing.status === DfaOfferStatus.withdrawn) {
        if (existing.cooldownUntil && existing.cooldownUntil > now) {
          throw new AppError(
            HttpStatus.BAD_REQUEST,
            `You withdrew your offer: you can make him a new one after ${existing.cooldownUntil.toISOString()}.`,
          );
        }
        if (existing.withdrawnBy === DfaWithdrawnBy.team) burnedBridge = true;
      }
      if (
        existing.status === DfaOfferStatus.agreed ||
        existing.status === DfaOfferStatus.signed ||
        existing.status === DfaOfferStatus.matchWindow
      ) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          'This negotiation is already settled.',
        );
      }
      if (existing.offersUsed >= limit) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          s.profile.minimumTrack
            ? 'Minimum-track players get one offer per team.'
            : `You have used all ${limit} offers for him${mode === 'inSeason' ? ' (in-season: one revision after a counter)' : ''}.`,
        );
      }
      if (
        mode === 'inSeason' &&
        existing.offersUsed >= 1 &&
        existing.status !== DfaOfferStatus.countered &&
        live
      ) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          'In-season, a revision is allowed only after his counter.',
        );
      }
      if (s.profile.minimumTrack && existing.offersUsed >= 1) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          'Minimum-track players get one offer per team, no revisions.',
        );
      }
    }

    const { problems, conflicting } = await this.check(s, input);
    if (problems.length > 0) {
      throw new AppError(HttpStatus.BAD_REQUEST, problems.join(' '));
    }
    if (conflicting.length > 0 && !input.confirmSwitchRoute) {
      throw new AppError(
        HttpStatus.CONFLICT,
        input.funding === DfaFunding.capSpace
          ? `Using cap room removes your mid-level and bi-annual exceptions, so ${conflicting.length} live offer(s) on them would be withdrawn (no penalty). Confirm to switch routes.`
          : `Your live cap-room offers (${conflicting.length}) would be withdrawn (no penalty): a team can’t have live cap-room and full mid-level / bi-annual offers at once. Confirm to switch routes.`,
      );
    }

    const value = this.score(
      s,
      {
        teamId,
        salaries: input.salaries,
        twoWay,
        playerOption: !!input.playerOption,
        teamOption: !!input.teamOption,
        contractType: input.contractType,
        guaranteedAmounts: input.guaranteedAmounts,
      },
      s.tier,
      burnedBridge,
    );
    const seen = this.visible(s, {
      teamId,
      salaries: input.salaries,
      twoWay,
      playerOption: !!input.playerOption,
      teamOption: !!input.teamOption,
      contractType: input.contractType,
      guaranteedAmounts: input.guaranteedAmounts,
    });
    if (isFinal && value.value < existing!.value) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'A final offer can only raise your offer: its value to him must be at least your current offer’s.',
      );
    }

    // Group.
    let groupId: number | null = input.groupId ?? existing?.groupId ?? null;
    if (input.newGroup && !isFinal) {
      const count = await this.prisma.dfaOfferGroup.count({
        where: { leagueId, teamId, seasonStartYear: s.clock.seasonStartYear },
      });
      const g = await this.prisma.dfaOfferGroup.create({
        data: {
          leagueId,
          teamId,
          seasonStartYear: s.clock.seasonStartYear,
          funding: input.funding,
          mode: input.newGroup.mode,
          timeoutDefault: input.newGroup.timeoutDefault,
          priority: count + 1,
        },
      });
      groupId = g.id;
    }
    if (groupId) {
      const g = await this.prisma.dfaOfferGroup.findFirst({
        where: { id: groupId, teamId, leagueId },
        include: {
          offers: {
            where: { status: { in: LIVE_STATUSES } },
            select: { id: true, leaguePlayerId: true },
          },
        },
      });
      if (!g)
        throw new AppError(HttpStatus.BAD_REQUEST, 'That group isn’t yours.');
      if (g.funding !== input.funding) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          'Every offer in a group uses the same funding source.',
        );
      }
      const others = g.offers.filter(
        (o) => o.leaguePlayerId !== input.leaguePlayerId,
      );
      if (others.length >= MAX_GROUP_SIZE) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          `A group holds up to ${MAX_GROUP_SIZE} offers.`,
        );
      }
    }

    const isOfferSheet = s.profile.isRestricted && !s.isHome;
    const detected = shapeOf(input.salaries);
    const shape: Shape = detected.shape;
    const seed = s.profile.seed;
    const seq = (existing?.offersUsed ?? 0) + (isFinal ? 0 : 1);
    const offerKey = `${s.kind}:${teamId}:${seq}:${isFinal ? 'final' : ''}`;
    const delayH = replyDelayHours(seed, offerKey, s.mode === 'inSeason');
    const replyDueAt = new Date(now.getTime() + delayH * HOUR);
    // V6: an offer below his asking range is declined the moment it is sent,
    // with no 2–6 hour wait. It still uses one of the team's offers.
    const instant =
      s.kind === DfaOfferKind.freeAgency
        ? replyToOffer({
            value: seen.value,
            ask: s.profile.ask,
            rangeLow: s.profile.rangeLow,
            minimumTrack: s.profile.minimumTrack,
          })
        : null;
    const autoDeclined = instant?.kind === 'declined';
    const autoMessage = autoDeclined ? instant.reason : null;

    const saved = await this.prisma.$transaction(async (tx) => {
      if (conflicting.length > 0) {
        await this.systemWithdraw(
          tx,
          conflicting,
          'Switched funding route (cap room vs mid-level / bi-annual).',
          now,
        );
      }
      const data = {
        status: autoDeclined
          ? DfaOfferStatus.declined
          : isFinal
            ? DfaOfferStatus.final
            : DfaOfferStatus.sent,
        funding: input.funding,
        contractType: input.contractType,
        salaries: input.salaries,
        shape,
        changePct:
          shape === 'custom' ? (input.changePct ?? 0) : detected.changePct,
        playerOption: !!input.playerOption,
        teamOption: !!input.teamOption,
        guarantees: input.salaries.map((v, i) =>
          input.contractType === ContractType.nonGuaranteed
            ? 'none'
            : input.contractType === ContractType.partiallyGuaranteed
              ? (input.guaranteedAmounts?.[i] ?? 0) >= v
                ? 'full'
                : (input.guaranteedAmounts?.[i] ?? 0) > 0
                  ? 'partial'
                  : 'none'
              : 'full',
        ),
        guaranteedAmounts: input.guaranteedAmounts ?? [],
        twoWay,
        value: value.value,
        aav: Math.round(value.aav),
        adjustments: value.adjustments as unknown as Prisma.InputJsonValue,
        burnedBridge,
        sentAt: now,
        replyDueAt: autoDeclined ? now : replyDueAt,
        repliedAt: autoDeclined ? now : null,
        reply: autoDeclined ? DfaReply.declined : null,
        counterAsk: null,
        message: autoMessage,
        groupId,
        isFinal,
        isOfferSheet,
        matchTeamId: isOfferSheet ? s.profile.homeTeamId : null,
        withdrawnAt: null,
        withdrawnBy: null,
        closedReason: null,
        cooldownUntil: null,
        profileId: s.profile.id,
        createdById: userId,
      };
      const row = existing
        ? await tx.dfaOffer.update({
            where: { id: existing.id },
            data: {
              ...data,
              offersUsed: isFinal
                ? existing.offersUsed
                : existing.offersUsed + 1,
              finalUsed: isFinal ? true : existing.finalUsed,
            },
          })
        : await tx.dfaOffer.create({
            data: {
              ...data,
              leagueId,
              leaguePlayerId: input.leaguePlayerId,
              teamId,
              kind: s.kind!,
              seasonStartYear: s.clock.seasonStartYear,
              offersUsed: 1,
            },
          });
      await this.logRevision(
        tx,
        row.id,
        isFinal ? 'final' : existing ? 'revised' : 'sent',
        row.status,
        row,
      );
      if (autoDeclined) {
        await this.logRevision(
          tx,
          row.id,
          DfaReply.declined,
          row.status,
          row,
          autoMessage ?? undefined,
        );
      }

      // §11 / §12: the first offer starts a 24-hour clock (minimum track
      // after opening day, and every player in-season). A declined offer
      // starts nothing.
      const clockRuns =
        !autoDeclined &&
        (mode === 'inSeason' || (s.profile.minimumTrack && mode === 'open')) &&
        !s.profile.clockEndsAt;
      if (clockRuns) {
        // V6 5.1: when the first offer is a 10-day offer, he decides in 12
        // hours instead of 24; every offer in those hours still counts.
        const hours =
          input.contractType === ContractType.tenDay ? TEN_DAY_CLOCK_HOURS : 24;
        await tx.dfaProfile.update({
          where: { id: s.profile.id },
          data: { clockEndsAt: new Date(now.getTime() + hours * HOUR) },
        });
      }
      return row;
    });

    return this.ownView(saved);
  }

  /**
   * V6 (page 16, screen fix 3): the team's offers to this player in this
   * free agency (extensions: this season), newest first, each with the date,
   * years, average per year, options and his reply. Read from the revision
   * log: every sent / revised / final entry is one offer, and the first reply
   * logged after it is his answer to it.
   */
  async previousOffers(input: {
    leagueId: number;
    teamId: number;
    leaguePlayerId: number;
    seasonStartYear: number;
    extension: boolean;
  }) {
    const offers = await this.prisma.dfaOffer.findMany({
      where: {
        leagueId: input.leagueId,
        teamId: input.teamId,
        leaguePlayerId: input.leaguePlayerId,
        seasonStartYear: input.seasonStartYear,
        kind: input.extension
          ? DfaOfferKind.extension
          : { not: DfaOfferKind.extension },
      },
      select: {
        revisions: { orderBy: { seq: 'asc' } },
      },
    });
    const SENT = new Set(['sent', 'revised', 'final']);
    const replyText = (r: {
      event: string;
      counterAsk: number | null;
      note: string | null;
    }): string => {
      switch (r.event) {
        case DfaReply.meetsAsk:
          return 'Meets his ask';
        case DfaReply.counter:
          return r.counterAsk
            ? `Countered at ${money(r.counterAsk)} / yr`
            : 'Countered';
        case DfaReply.declined:
        case DfaReply.notEnough:
          return r.note ?? 'Declined';
        case DfaReply.agreed:
          return 'Agreed';
        case 'signed':
          return 'Signed';
        case 'withdrawn':
          return 'Withdrawn';
        case 'matched':
          return 'Matched by his team';
        default:
          return r.note ?? r.event;
      }
    };
    const out: {
      at: Date;
      final: boolean;
      years: number;
      average: number;
      playerOption: boolean;
      teamOption: boolean;
      reply: string;
    }[] = [];
    for (const o of offers) {
      let current: (typeof out)[number] | null = null;
      for (const r of o.revisions) {
        if (SENT.has(r.event)) {
          // A newer offer replaces the last one; if he never answered it,
          // say so.
          if (current && !current.reply) current.reply = 'Replaced';
          current = {
            at: r.createdAt,
            final: r.event === 'final',
            years: r.salaries.length,
            average: Math.round(
              r.salaries.reduce((t, v) => t + v, 0) /
                Math.max(1, r.salaries.length),
            ),
            playerOption: r.playerOption,
            teamOption: r.teamOption,
            reply: '',
          };
          out.push(current);
        } else if (current && !current.reply) {
          current.reply = replyText(r);
        }
      }
      if (current && !current.reply) current.reply = 'Waiting on his agent';
    }
    return out.sort((a, b) => b.at.getTime() - a.at.getTime());
  }

  async logRevision(
    tx: Db,
    offerId: number,
    event: string,
    status: DfaOfferStatus,
    o: {
      salaries: number[];
      playerOption: boolean;
      teamOption: boolean;
      funding: DfaFunding;
      value: number;
      adjustments: Prisma.JsonValue;
      counterAsk?: number | null;
    },
    note?: string | null,
  ) {
    const last = await tx.dfaOfferRevision.findFirst({
      where: { offerId },
      orderBy: { seq: 'desc' },
      select: { seq: true },
    });
    await tx.dfaOfferRevision.create({
      data: {
        offerId,
        seq: (last?.seq ?? 0) + 1,
        event,
        status,
        salaries: o.salaries,
        playerOption: o.playerOption,
        teamOption: o.teamOption,
        funding: o.funding,
        value: o.value,
        adjustments: (o.adjustments ?? []) as Prisma.InputJsonValue,
        counterAsk: o.counterAsk ?? null,
        note: note ?? null,
      },
    });
  }

  // -------------------------------------------------------------------------
  // Withdrawing (§5)
  // -------------------------------------------------------------------------

  async withdraw(
    leagueId: number,
    teamId: number,
    userId: number,
    offerId: number,
    now = new Date(),
  ) {
    await this.assertTeamMember(leagueId, teamId, userId);
    const clock = await this.ctx.requireDynamic(leagueId, now);
    if (clock.paused)
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'Free agency is paused by the commissioner.',
      );
    const offer = await this.prisma.dfaOffer.findFirst({
      where: { id: offerId, leagueId, teamId },
      include: { profile: true },
    });
    if (!offer) throw new AppError(HttpStatus.NOT_FOUND, 'Offer not found.');
    if (offer.kind === DfaOfferKind.extension) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'An extension offer is answered by his agent; it can’t be withdrawn.',
      );
    }
    if (
      !LIVE_STATUSES.includes(offer.status) ||
      offer.status === DfaOfferStatus.matchWindow
    ) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'Only a live offer can be withdrawn.',
      );
    }
    const p = offer.profile;
    if (p?.nearingAlertAt && p.decisionAt && p.decisionAt > now) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'No withdrawals in the final 12 hours, once he is nearing a decision.',
      );
    }
    const updated = await this.prisma.$transaction(async (tx) => {
      const row = await tx.dfaOffer.update({
        where: { id: offer.id },
        data: {
          status: DfaOfferStatus.withdrawn,
          withdrawnAt: now,
          withdrawnBy: DfaWithdrawnBy.team,
          cooldownUntil: new Date(
            now.getTime() + WITHDRAW_COOLDOWN_HOURS * HOUR,
          ),
          closedReason: 'Withdrawn by the team.',
          replyDueAt: null,
        },
      });
      await this.logRevision(tx, row.id, 'withdrawn', row.status, row);
      return row;
    });
    return this.ownView(updated);
  }

  /**
   * Automatic withdrawals (group partner agreed, offer became illegal, route
   * switch, trade conflict): no penalty, no cooldown, don't use up an offer.
   */
  async systemWithdraw(
    tx: Db,
    offerIds: number[],
    reason: string,
    now = new Date(),
  ) {
    if (offerIds.length === 0) return [];
    const rows = await tx.dfaOffer.findMany({
      where: { id: { in: offerIds }, status: { in: LIVE_STATUSES } },
    });
    for (const row of rows) {
      const updated = await tx.dfaOffer.update({
        where: { id: row.id },
        data: {
          status: DfaOfferStatus.withdrawn,
          withdrawnAt: now,
          withdrawnBy: DfaWithdrawnBy.system,
          closedReason: reason,
          replyDueAt: null,
          offersUsed: Math.max(0, row.offersUsed - 1),
        },
      });
      await this.logRevision(
        tx,
        row.id,
        'withdrawn (automatic)',
        updated.status,
        updated,
        reason,
      );
    }
    return rows;
  }

  /**
   * §5: after one of this team's deals is agreed or signed, its other live
   * offers are checked again; groups that no longer fit (cap room, an
   * exception, a new hard cap, the roster) are withdrawn automatically,
   * lowest priority first, with a notice. No penalty.
   */
  async releaseOffersThatNoLongerFit(
    clock: LeagueClock,
    teamId: number,
    now = new Date(),
  ) {
    const holds = await this.holdsFor(clock.leagueId, teamId);
    if (holds.length === 0) return [];
    const position = await this.ctx.teamPosition(
      clock.leagueId,
      teamId,
      clock.seasonStartYear,
    );
    const groups = await this.prisma.dfaOfferGroup.findMany({
      where: {
        id: {
          in: holds
            .map((h) => h.groupId)
            .filter((g): g is number => g !== null),
        },
      },
      select: { id: true, priority: true },
    });
    const ids = offersThatNoLongerFit({
      position: this.fundingPosition(position),
      holds,
      groupPriority: new Map(groups.map((g) => [g.id, g.priority])),
    });
    if (ids.length === 0) return [];
    const rows = await this.prisma.$transaction((tx) =>
      this.systemWithdraw(
        tx,
        ids,
        'Your cap position changed after a deal, so this offer no longer fits (lowest-priority groups go first).',
        now,
      ),
    );
    if (rows.length === 0) return [];
    const players = await this.prisma.leaguePlayer.findMany({
      where: { id: { in: rows.map((r) => r.leaguePlayerId) } },
      select: { player: { select: { name: true } } },
    });
    const names = players.map((p) => p.player.name);
    await this.notify.teams(
      clock.leagueId,
      [teamId],
      'Offers withdrawn: they no longer fit',
      `After your latest deal, these offers no longer fit your cap, exceptions, hard cap or roster, so they were withdrawn automatically (lowest-priority groups first, no penalty): ${names.join(', ')}.`,
    );
    return names;
  }

  // -------------------------------------------------------------------------
  // Either/or groups (§5)
  // -------------------------------------------------------------------------

  async groups(leagueId: number, teamId: number, userId: number) {
    await this.assertTeamMember(leagueId, teamId, userId);
    const year = await this.ctx.leagueYear(leagueId);
    const rows = await this.prisma.dfaOfferGroup.findMany({
      where: { leagueId, teamId, seasonStartYear: year },
      orderBy: { priority: 'asc' },
      include: {
        offers: {
          where: { status: { in: [...LIVE_STATUSES, DfaOfferStatus.agreed] } },
          select: {
            id: true,
            status: true,
            salaries: true,
            groupRank: true,
            leaguePlayer: {
              select: { id: true, player: { select: { name: true } } },
            },
          },
          orderBy: { groupRank: 'asc' },
        },
      },
    });
    return rows.map((g) => ({
      id: g.id,
      funding: g.funding,
      fundingLabel: FUNDING_LABEL[g.funding],
      mode: g.mode,
      priority: g.priority,
      timeoutDefault: g.timeoutDefault,
      pendingOfferId: g.pendingOfferId,
      pendingDeadline: g.pendingDeadline,
      hold: Math.max(0, ...g.offers.map((o) => o.salaries[0] ?? 0)),
      offers: g.offers.map((o) => ({
        id: o.id,
        status: o.status,
        year1: o.salaries[0] ?? 0,
        rank: o.groupRank,
        leaguePlayerId: o.leaguePlayer.id,
        name: o.leaguePlayer.player.name,
      })),
    }));
  }

  async updateGroup(
    leagueId: number,
    teamId: number,
    userId: number,
    groupId: number,
    patch: {
      mode?: DfaGroupMode;
      timeoutDefault?: 'confirm' | 'pass';
      /** Offer ids in ranked order (Priority mode). */
      order?: number[];
    },
  ) {
    await this.assertTeamMember(leagueId, teamId, userId);
    const g = await this.prisma.dfaOfferGroup.findFirst({
      where: { id: groupId, leagueId, teamId },
    });
    if (!g) throw new AppError(HttpStatus.NOT_FOUND, 'Group not found.');
    await this.prisma.$transaction(async (tx) => {
      await tx.dfaOfferGroup.update({
        where: { id: groupId },
        data: {
          ...(patch.mode ? { mode: patch.mode } : {}),
          ...(patch.timeoutDefault
            ? { timeoutDefault: patch.timeoutDefault }
            : {}),
        },
      });
      if (patch.order) {
        for (const [i, id] of patch.order.entries()) {
          await tx.dfaOffer.updateMany({
            where: { id, groupId, teamId },
            data: { groupRank: i + 1 },
          });
        }
      }
    });
    return this.groups(leagueId, teamId, userId);
  }

  /** Groups' priority order (default: creation order; owners can reorder). */
  async reorderGroups(
    leagueId: number,
    teamId: number,
    userId: number,
    order: number[],
  ) {
    await this.assertTeamMember(leagueId, teamId, userId);
    await this.prisma.$transaction(
      order.map((id, i) =>
        this.prisma.dfaOfferGroup.updateMany({
          where: { id, leagueId, teamId },
          data: { priority: i + 1 },
        }),
      ),
    );
    return this.groups(leagueId, teamId, userId);
  }

  /** Takes an offer out of its group (it keeps its own hold). */
  async ungroup(
    leagueId: number,
    teamId: number,
    userId: number,
    offerId: number,
  ) {
    await this.assertTeamMember(leagueId, teamId, userId);
    const offer = await this.prisma.dfaOffer.findFirst({
      where: { id: offerId, leagueId, teamId },
    });
    if (!offer?.groupId)
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'That offer isn’t in a group.',
      );
    const s = await this.situation(leagueId, teamId, offer.leaguePlayerId);
    const holds = await this.holdsFor(leagueId, teamId);
    const res = checkFunding({
      position: this.fundingPosition(s.position),
      holds: holds.map((h) =>
        h.offerId === offerId ? { ...h, groupId: null } : h,
      ),
      offer: {
        offerId,
        leaguePlayerId: offer.leaguePlayerId,
        funding: offer.funding as Funding,
        groupId: null,
        year1: offer.salaries[0] ?? 0,
        twoWay: offer.twoWay,
      },
    });
    if (res.problems.length)
      throw new AppError(HttpStatus.BAD_REQUEST, res.problems.join(' '));
    await this.prisma.dfaOffer.update({
      where: { id: offerId },
      data: { groupId: null, groupRank: null },
    });
    return this.groups(leagueId, teamId, userId);
  }

  // -------------------------------------------------------------------------
  // "Fix to nearest legal amounts" (§20), server side so both agree
  // -------------------------------------------------------------------------

  async fix(
    leagueId: number,
    teamId: number,
    userId: number,
    input: OfferInput,
  ) {
    await this.assertTeamMember(leagueId, teamId, userId);
    const s = await this.situation(leagueId, teamId, input.leaguePlayerId);
    const holds = await this.holdsFor(leagueId, teamId);
    const rules = await this.rulesFor(s, input, holds);
    const twoWay = input.contractType === ContractType.twoWay;
    const minimumDeal =
      !twoWay &&
      (input.funding === DfaFunding.minimum ||
        input.contractType === ContractType.veteranMinimum);
    // A minimum deal pays the scale for his years of service, year by year.
    const salaries = twoWay
      ? input.salaries.map(() => 0)
      : minimumDeal
        ? await this.minimumSalaries(
            s,
            Math.max(1, Math.min(2, input.salaries.length)),
          )
        : fixToLegal(input.salaries, rules);
    const { problems } = await this.check(s, { ...input, salaries });
    const value = this.visible(s, {
      teamId,
      salaries,
      twoWay,
      playerOption: !!input.playerOption,
      teamOption: !!input.teamOption,
      contractType: input.contractType,
      guaranteedAmounts: input.guaranteedAmounts,
    });
    return {
      salaries,
      problems,
      liveCheck: this.liveCheck(s, value.value, value.aav, salaries.length),
    };
  }

  /** The live check and every rule, for what the owner has typed (no write). */
  async preview(
    leagueId: number,
    teamId: number,
    userId: number,
    input: OfferInput,
  ) {
    await this.assertTeamMember(leagueId, teamId, userId);
    const s = await this.situation(leagueId, teamId, input.leaguePlayerId);
    const twoWay = input.contractType === ContractType.twoWay;
    const salaries = twoWay ? input.salaries.map(() => 0) : input.salaries;
    const { problems, conflicting, rules } = await this.check(s, {
      ...input,
      salaries,
    });
    const value = this.visible(s, {
      teamId,
      salaries,
      twoWay,
      playerOption: !!input.playerOption,
      teamOption: !!input.teamOption,
      contractType: input.contractType,
      guaranteedAmounts: input.guaranteedAmounts,
    });
    // V6: the "For N years" line uses the live check's formula.
    const lengthAdj = value.pct;
    return {
      problems,
      conflictingOfferIds: conflicting,
      rules,
      legalChangePcts: Array.from(
        { length: rules.maxChangePct + 1 },
        (_, i) => i,
      ),
      liveCheck: this.liveCheck(s, value.value, value.aav, salaries.length),
      rangeAtLength:
        s.kind === DfaOfferKind.ownWindow
          ? null
          : rangeAtLength(
              { low: s.profile.rangeLow, high: s.profile.rangeHigh },
              lengthAdj,
            ),
      topOfRange:
        s.kind === DfaOfferKind.ownWindow
          ? null
          : Math.min(
              rules.year1Cap,
              Math.round(s.profile.rangeHigh / (1 + lengthAdj / 100)),
            ),
      checklist: this.checklist(s, salaries.length, !!input.playerOption),
      capImpact: await this.capImpact(
        s,
        salaries,
        twoWay,
        input.funding,
        input.contractType === ContractType.tenDay,
      ),
    };
  }

  /**
   * §20 Cap impact panel: one row per season of the deal, with the rest of
   * the roster, this deal, the total and where it lands. In-season, Year 1
   * shows the prorated cap hit.
   */
  async capImpact(
    s: Situation,
    salaries: number[],
    twoWay: boolean,
    funding: DfaFunding | null = null,
    tenDay = false,
  ) {
    // V6 5.1: a 10-day deal already pays a prorated minimum, so it is
    // never prorated again.
    const prorate = s.mode === 'inSeason' && !twoWay && !tenDay;
    const seasons = salaries.map((_, i) => s.clock.seasonStartYear + i);
    const committed = await this.ctx.seasonsCommitted(
      s.clock.leagueId,
      s.position.teamId,
      seasons,
      s.profile.leaguePlayerId,
    );
    const rows: {
      seasonStartYear: number;
      restOfRoster: number;
      thisDeal: number;
      teamTotal: number;
      /** V6 (page 20): room under the tax line; cap holds don't count. */
      taxRoom: number;
      projected: boolean;
      lines: {
        cap: number;
        tax: number;
        firstApron: number;
        secondApron: number;
      };
      lands: { level: string; text: string };
    }[] = [];
    for (const [i, season] of seasons.entries()) {
      const cap = await this.ctx.capFor(s.clock.leagueId, season);
      // Cap holds count against the cap only, never toward the tax or the
      // aprons.
      const holds = i === 0 ? s.position.capHolds : 0;
      const rest =
        (committed.get(season) ?? 0) +
        holds +
        (i === 0 ? s.position.agreed : 0);
      let deal = twoWay ? 0 : salaries[i];
      if (i === 0 && prorate) {
        deal = proratedYear1(
          deal,
          s.now,
          s.clock.inSeasonAt,
          s.clock.seasonEndAt,
        );
      }
      const total = rest + deal;
      rows.push({
        seasonStartYear: season,
        restOfRoster: rest,
        thisDeal: deal,
        teamTotal: total,
        taxRoom: cap.luxuryTax - (total - holds),
        projected: i > 0,
        lines: {
          cap: cap.salaryCap,
          tax: cap.luxuryTax,
          firstApron: cap.firstApron,
          secondApron: cap.secondApron,
        },
        lands: whereItLands(total, cap, total - holds),
      });
    }
    // Notes under the rows (§20): the funding source, the hard cap it buys,
    // and the in-season proration.
    const notes: string[] = [];
    if (twoWay) {
      notes.push('A two-way contract counts $0 against the cap.');
    } else if (funding) {
      notes.push(`Paid with ${FUNDING_LABEL[funding].toLowerCase()}.`);
      const cap0 = rows[0]?.lines;
      if (
        cap0 &&
        (funding === DfaFunding.nonTaxpayerMle ||
          funding === DfaFunding.biAnnual ||
          funding === DfaFunding.signAndTrade)
      ) {
        notes.push(
          `Using it hard-caps your team at the first apron (${money(cap0.firstApron)}) for the league year.`,
        );
      } else if (cap0 && funding === DfaFunding.taxpayerMle) {
        notes.push(
          `Using it hard-caps your team at the second apron (${money(cap0.secondApron)}) for the league year.`,
        );
      }
    }
    if (prorate) {
      notes.push(
        'In-season: Year 1 shows the prorated cap hit (days left in the season ÷ days in the season); later years count in full.',
      );
    }
    return {
      rows,
      summary: rows[0]
        ? `${seasonLabel(rows[0].seasonStartYear)}: ${rows[0].lands.text}`
        : '',
      hardCap: s.position.hardCap,
      notes,
      // V6 (page 16, item 5): the screen shows full salaries, so the
      // in-season Year 1 cap hit gets its own line under them.
      prorated:
        rows[0] && prorate
          ? {
              seasonStartYear: rows[0].seasonStartYear,
              amount: rows[0].thisDeal,
            }
          : null,
    };
  }

  /**
   * §20 Cap impact for an extension: the seasons it adds, starting the
   * season after his current deal ends; the current season doesn't change.
   */
  async extensionCapImpact(
    leagueId: number,
    teamId: number,
    leaguePlayerId: number,
    startSeason: number,
    salaries: number[],
  ) {
    const seasons = salaries.map((_, i) => startSeason + i);
    const committed = await this.ctx.seasonsCommitted(
      leagueId,
      teamId,
      seasons,
      leaguePlayerId,
    );
    const rows: {
      seasonStartYear: number;
      restOfRoster: number;
      thisDeal: number;
      teamTotal: number;
      /** V6 (page 20): room under the tax line; cap holds don't count. */
      taxRoom: number;
      projected: boolean;
      lines: {
        cap: number;
        tax: number;
        firstApron: number;
        secondApron: number;
      };
      lands: { level: string; text: string };
    }[] = [];
    for (const [i, season] of seasons.entries()) {
      const cap = await this.ctx.capFor(leagueId, season);
      const rest = committed.get(season) ?? 0;
      const total = rest + salaries[i];
      rows.push({
        seasonStartYear: season,
        restOfRoster: rest,
        thisDeal: salaries[i],
        teamTotal: total,
        taxRoom: cap.luxuryTax - total,
        projected: true,
        lines: {
          cap: cap.salaryCap,
          tax: cap.luxuryTax,
          firstApron: cap.firstApron,
          secondApron: cap.secondApron,
        },
        lands: whereItLands(total, cap),
      });
    }
    return {
      rows,
      summary: rows[0]
        ? `${seasonLabel(rows[0].seasonStartYear)}: ${rows[0].lands.text}`
        : '',
      hardCap: null,
      notes: [
        'The current season doesn’t change: the extension starts the season after his current deal ends.',
      ],
    };
  }
}

const seasonLabel = (y: number) =>
  `${y}-${String((y + 1) % 100).padStart(2, '0')}`;

export function whereItLands(
  total: number,
  cap: {
    salaryCap: number;
    luxuryTax: number;
    firstApron: number;
    secondApron: number;
  },
  // The total without cap holds, for the tax and the aprons.
  taxTotal = total,
) {
  if (total <= cap.salaryCap) {
    return {
      level: 'green',
      text: `Under the cap by ${money(cap.salaryCap - total)}`,
    };
  }
  total = taxTotal;
  if (total <= cap.luxuryTax) {
    return {
      level: 'green',
      text: `Over the cap · ${money(cap.luxuryTax - total)} under the tax`,
    };
  }
  if (total <= cap.firstApron) {
    return {
      level: 'amber',
      text: `Over the tax by ${money(total - cap.luxuryTax)}`,
    };
  }
  if (total <= cap.secondApron) {
    return {
      level: 'red',
      text: `Over the first apron by ${money(total - cap.firstApron)}`,
    };
  }
  return {
    level: 'red',
    text: `Over the second apron by ${money(total - cap.secondApron)}`,
  };
}
