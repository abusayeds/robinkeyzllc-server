import { HttpStatus, Injectable } from '@nestjs/common';
import {
  ContractType,
  DfaFaCloses,
  DfaOfferStatus,
  FreeAgencyStyle,
  HardCapApron,
  LeaguePlayerStatus,
  Prisma,
  RosterSlotType,
} from '@prisma/client';
import { AppError } from '../../common/errors/appError';
import { PrismaService } from '../../prisma/prisma.service';
import { parseSeasonLabel } from '../../utils/season';
import { CapService, EffectiveCap } from '../cap/cap.service';
import {
  exceptionsLeft,
  exceptionUsage,
  type ExceptionKind,
} from '../cap/cap.exceptions';
import { HardCapService } from '../cap/hard-cap.service';
import { tierFor, toolsFor, Tier, TIER } from '../cap/cap.tiers';
import { TaxHistoryService } from '../cap/tax-history.service';
import {
  deadlineEnd,
  eventStart,
  moratoriumStart,
  nextLeagueYearStart,
  RuleDates,
  ruleDatesFor,
} from '../league/rule-dates';
import type { MarketMode } from './engine/negotiation';

/** Offers that still hold cap space, an exception or a roster spot. */
export const LIVE_STATUSES: DfaOfferStatus[] = [
  DfaOfferStatus.sent,
  DfaOfferStatus.countered,
  DfaOfferStatus.final,
  DfaOfferStatus.matchWindow,
  DfaOfferStatus.awaitingApproval,
];

/** Agreed but not yet signed: binding, counts against cap and roster. */
export const AGREED_STATUSES: DfaOfferStatus[] = [DfaOfferStatus.agreed];

export type Phase =
  | 'beforeOwnWindow' // new league year, before Apr 26
  | 'ownWindow' // Apr 26 → moratorium
  | 'moratorium' // 72 h (or 48) before free agency opens
  | 'open' // free agency open → regular season
  | 'inSeason' // regular season → close
  | 'closed'; // after close (fantasy playoffs / trade deadline) until next year

export type LeagueClock = {
  leagueId: number;
  seasonStartYear: number;
  style: FreeAgencyStyle;
  phase: Phase;
  mode: MarketMode | null;
  dates: RuleDates;
  ownWindowAt: Date;
  moratoriumAt: Date;
  openAt: Date;
  inSeasonAt: Date;
  closesAt: Date;
  complianceAt: Date;
  optionDeadlineAt: Date;
  qoDeadlineAt: Date;
  seasonEndAt: Date; // end of fantasy playoffs (proration)
  newSigningTradeDate: Date;
  nextLeagueYearAt: Date;
  moratoriumHours: number;
  faCloses: DfaFaCloses;
  paused: boolean;
  pausedAt: Date | null;
};

// ---------------------------------------------------------------------------
// Eastern Time. All leagues run on ET (spec §2); a calendar date is that day
// in New York, and daily jobs run at 3:00 AM ET.
// ---------------------------------------------------------------------------

export { etOffsetMinutes, etMidnight, etDay } from '../../utils/et';

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

export type TeamPosition = {
  teamId: number;
  seasonStartYear: number;
  cap: EffectiveCap;
  /** Contracts + dead money + cap holds, this season. */
  committed: number;
  capHolds: number;
  /** Agreed-but-unsigned deals' Year 1, which count as committed (§5). */
  agreed: number;
  /** committed + agreed: the payroll offers are measured against. */
  payroll: number;
  /** Payroll without cap holds: what the tax and aprons read. */
  taxPayroll: number;
  capRoom: number;
  tier: Tier;
  hardCap: { apron: HardCapApron; amount: number } | null;
  rosterCount: number;
  agreedStandard: number;
  twoWayCount: number;
  agreedTwoWay: number;
  maxRoster: number;
  maxTwoWay: number;
  /** Exception amounts left this season, after signings and agreed deals. */
  exceptions: {
    nonTaxpayerMle: number | null;
    taxpayerMle: number | null;
    roomMle: number | null;
    biAnnual: number | null;
  };
  usedCapRoomThisSeason: boolean;
  isRepeatTaxpayer: boolean;
  /** Agreed-but-unsigned deals, with the cap hold each one replaces. */
  agreedDeals: {
    id: number;
    leaguePlayerId: number;
    funding: string;
    year1: number;
    twoWay: boolean;
    hold: number;
  }[];
  /** Contracts + dead money this season (no holds, no agreed deals). */
  contractsAndDead: number;
};

@Injectable()
export class DfaContextService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly capService: CapService,
    private readonly hardCaps: HardCapService,
    private readonly taxHistory: TaxHistoryService,
  ) {}

  async leagueYear(leagueId: number) {
    const league = await this.prisma.league.findFirst({
      where: { id: leagueId, isDeleted: false },
      select: { season: true },
    });
    if (!league) throw new AppError(HttpStatus.NOT_FOUND, 'League not found');
    return parseSeasonLabel(league.season) ?? new Date().getUTCFullYear();
  }

  /** Where this league's free agency stands right now (spec §2). */
  async clock(leagueId: number, now = new Date()): Promise<LeagueClock> {
    const seasonStartYear = await this.leagueYear(leagueId);
    const [settings, dates, market, nextYear] = await Promise.all([
      this.prisma.leagueSettings.findUnique({
        where: { leagueId },
        select: {
          freeAgencyStyle: true,
          moratoriumHours: true,
          faCloses: true,
        },
      }),
      ruleDatesFor(this.prisma, leagueId, seasonStartYear),
      this.prisma.dfaMarket.findUnique({
        where: { leagueId_seasonStartYear: { leagueId, seasonStartYear } },
        select: { pausedAt: true },
      }),
      // V8 item 3: the same date the rollover runs on.
      nextLeagueYearStart(this.prisma, leagueId, seasonStartYear),
    ]);
    const moratoriumHours = settings?.moratoriumHours ?? 72;
    const faCloses = settings?.faCloses ?? DfaFaCloses.playoffsStart;

    // V8 item 1: every date is read from this league's own calendar, now,
    // in Eastern Time, at the event's time when it has one.
    const ownWindowAt = eventStart(dates.ownFreeAgentNegotiations);
    const openAt = eventStart(dates.freeAgencyStart);
    const moratoriumAt = moratoriumStart(dates, moratoriumHours);
    // Before Start of Regular Season it's offseason free agency; from that
    // moment on, in-season rules.
    const inSeasonAt = eventStart(dates.regularSeasonStart);
    const closesAt =
      faCloses === DfaFaCloses.tradeDeadline
        ? // Trades end when the deadline ends.
          deadlineEnd(dates.tradeDeadline)
        : eventStart(dates.playoffsStart);
    const nextLeagueYearAt = eventStart(nextYear);

    let phase: Phase;
    if (now < ownWindowAt) phase = 'beforeOwnWindow';
    else if (now < moratoriumAt) phase = 'ownWindow';
    else if (now < openAt) phase = 'moratorium';
    else if (now < inSeasonAt) phase = 'open';
    else if (now < closesAt) phase = 'inSeason';
    else phase = 'closed';

    const mode: MarketMode | null =
      phase === 'ownWindow'
        ? 'ownWindow'
        : phase === 'moratorium'
          ? 'moratorium'
          : phase === 'open'
            ? 'open'
            : phase === 'inSeason'
              ? 'inSeason'
              : null;

    return {
      leagueId,
      seasonStartYear,
      style: settings?.freeAgencyStyle ?? FreeAgencyStyle.dynamic,
      phase,
      mode,
      dates,
      ownWindowAt,
      moratoriumAt,
      openAt,
      inSeasonAt,
      closesAt,
      complianceAt: eventStart(dates.complianceDeadline),
      optionDeadlineAt: deadlineEnd(dates.teamOptionDeadline),
      qoDeadlineAt: deadlineEnd(dates.qualifyingOfferDeadline),
      seasonEndAt: deadlineEnd(dates.finalsEnd),
      newSigningTradeDate: eventStart(dates.newSigningTradeDate),
      nextLeagueYearAt,
      moratoriumHours,
      faCloses,
      paused: !!market?.pausedAt,
      pausedAt: market?.pausedAt ?? null,
    };
  }

  /** Throws unless this league runs Dynamic Free Agency. */
  async requireDynamic(leagueId: number, now = new Date()) {
    const clock = await this.clock(leagueId, now);
    if (clock.style !== FreeAgencyStyle.dynamic) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'This league runs auction free agency, not Dynamic Free Agency.',
      );
    }
    return clock;
  }

  /** The market row for the league year, made on first use. */
  async market(leagueId: number, seasonStartYear: number) {
    return this.prisma.dfaMarket.upsert({
      where: { leagueId_seasonStartYear: { leagueId, seasonStartYear } },
      create: { leagueId, seasonStartYear },
      update: {},
    });
  }

  // -------------------------------------------------------------------------
  // A team's cap position, with agreed deals counted and exceptions spent.
  // -------------------------------------------------------------------------

  async teamPosition(
    leagueId: number,
    teamId: number,
    seasonStartYear: number,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<TeamPosition> {
    const cap = await this.capService.forLeague(leagueId, seasonStartYear);
    const [years, dead, holds, roster, settings, agreed, usage] =
      await Promise.all([
        db.contractYear.findMany({
          where: {
            seasonStartYear,
            contract: { leagueId, teamId, isActive: true },
          },
          select: { capHit: true },
        }),
        db.deadMoney.aggregate({
          where: { leagueId, teamId, seasonStartYear },
          _sum: { amount: true },
        }),
        db.capHold.findMany({
          where: { leagueId, teamId, seasonStartYear },
          select: { leaguePlayerId: true, amount: true },
        }),
        db.leaguePlayer.findMany({
          where: { leagueId, teamId, status: LeaguePlayerStatus.rostered },
          select: { slotType: true },
        }),
        db.leagueSettings.findUnique({
          where: { leagueId },
          select: { maxRosterSize: true, maxTwoWay: true },
        }),
        db.dfaOffer.findMany({
          where: {
            leagueId,
            teamId,
            status: { in: AGREED_STATUSES },
            kind: { not: 'extension' },
          },
          select: {
            id: true,
            leaguePlayerId: true,
            salaries: true,
            twoWay: true,
            funding: true,
          },
        }),
        // V6 5.2: the exception ledger, signings and trades alike.
        exceptionUsage(db, leagueId, teamId, seasonStartYear),
      ]);

    // An agreed deal replaces the player's own cap hold (§5: agreed deals
    // count as committed), so the hold isn't counted twice.
    const agreedPlayers = new Set(agreed.map((a) => a.leaguePlayerId));
    const holdByPlayer = new Map(
      holds.map((h) => [h.leaguePlayerId, h.amount]),
    );
    const capHolds = holds
      .filter((h) => !agreedPlayers.has(h.leaguePlayerId))
      .reduce((s, h) => s + h.amount, 0);
    const committed =
      years.reduce((s, y) => s + y.capHit, 0) +
      (dead._sum.amount ?? 0) +
      capHolds;
    const agreedTotal = agreed
      .filter((a) => !a.twoWay)
      .reduce((s, a) => s + (a.salaries[0] ?? 0), 0);
    const payroll = committed + agreedTotal;
    const taxPayroll = payroll - capHolds;
    const tier = tierFor(payroll, cap, capHolds);
    const history = await this.taxHistory.forTeam(
      leagueId,
      teamId,
      seasonStartYear,
    );
    const tools = toolsFor(tier, history.isRepeater);
    const hardCap = await this.hardCaps.forTeam(
      leagueId,
      teamId,
      seasonStartYear,
      cap,
    );

    // Exception ledger: what this season's signings, trades and agreed deals
    // used. §7: the first cap-room signing gives up the MLE and the BAE for
    // the season and gets the Room Exception instead; only one form of the
    // mid-level per season (V6 5.2).
    for (const a of agreed) {
      if (a.funding in usage.used) {
        usage.used[a.funding as ExceptionKind] += a.salaries[0] ?? 0;
      }
    }
    usage.usedCapRoom ||= agreed.some((a) => a.funding === 'capSpace');
    const usedCapRoomThisSeason = usage.usedCapRoom;
    const exceptions = exceptionsLeft(cap, tools, usage);

    const standard = roster.filter(
      (r) => r.slotType !== RosterSlotType.twoWay,
    ).length;
    const twoWay = roster.filter(
      (r) => r.slotType === RosterSlotType.twoWay,
    ).length;
    return {
      teamId,
      seasonStartYear,
      cap,
      committed,
      capHolds,
      agreed: agreedTotal,
      payroll,
      taxPayroll,
      capRoom: Math.max(0, cap.salaryCap - payroll),
      tier,
      hardCap: hardCap
        ? { apron: hardCap.apron, amount: hardCap.amount }
        : null,
      rosterCount: standard,
      agreedStandard: agreed.filter((a) => !a.twoWay).length,
      twoWayCount: twoWay,
      agreedTwoWay: agreed.filter((a) => a.twoWay).length,
      maxRoster: settings?.maxRosterSize ?? 15,
      maxTwoWay: settings?.maxTwoWay ?? 3,
      exceptions,
      usedCapRoomThisSeason,
      isRepeatTaxpayer: history.isRepeater,
      agreedDeals: agreed.map((a) => ({
        id: a.id,
        leaguePlayerId: a.leaguePlayerId,
        funding: a.funding,
        year1: a.twoWay ? 0 : (a.salaries[0] ?? 0),
        twoWay: a.twoWay,
        hold: holdByPlayer.get(a.leaguePlayerId) ?? 0,
      })),
      contractsAndDead: committed - capHolds,
    };
  }

  /** Committed salary for every season a deal would cover (cap impact panel). */
  async seasonsCommitted(
    leagueId: number,
    teamId: number,
    seasons: number[],
    excludeLeaguePlayerId?: number,
  ) {
    const [years, dead] = await Promise.all([
      this.prisma.contractYear.findMany({
        where: {
          seasonStartYear: { in: seasons },
          contract: {
            leagueId,
            teamId,
            isActive: true,
            ...(excludeLeaguePlayerId
              ? { leaguePlayerId: { not: excludeLeaguePlayerId } }
              : {}),
          },
        },
        select: { seasonStartYear: true, capHit: true },
      }),
      this.prisma.deadMoney.findMany({
        where: { leagueId, teamId, seasonStartYear: { in: seasons } },
        select: { seasonStartYear: true, amount: true },
      }),
    ]);
    const out = new Map<number, number>(seasons.map((s) => [s, 0]));
    for (const y of years)
      out.set(y.seasonStartYear, (out.get(y.seasonStartYear) ?? 0) + y.capHit);
    for (const d of dead)
      out.set(d.seasonStartYear, (out.get(d.seasonStartYear) ?? 0) + d.amount);
    return out;
  }

  /** Projected cap lines for later seasons (labelled projected). */
  capFor(leagueId: number, seasonStartYear: number) {
    return this.capService.forLeague(leagueId, seasonStartYear);
  }

  minimumSalary(salaryCap: number, yearsOfService: number) {
    return this.capService.minimumSalary(salaryCap, yearsOfService);
  }
}

export const isTwoWayType = (t: ContractType) => t === ContractType.twoWay;
export { TIER };
