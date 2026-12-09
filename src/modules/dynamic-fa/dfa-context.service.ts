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
  SignedVia,
} from '@prisma/client';
import { AppError } from '../../common/errors/appError';
import { PrismaService } from '../../prisma/prisma.service';
import { parseSeasonLabel } from '../../utils/season';
import { CapService, EffectiveCap } from '../cap/cap.service';
import { HardCapService } from '../cap/hard-cap.service';
import { tierFor, toolsFor, Tier, TIER } from '../cap/cap.tiers';
import { TaxHistoryService } from '../cap/tax-history.service';
import { RuleDates, ruleDatesFor } from '../league/rule-dates';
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

const ET = 'America/New_York';

/** Minutes ET is behind UTC at this instant (240 in summer, 300 in winter). */
export function etOffsetMinutes(at: Date): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: ET,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(at);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const asUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour') % 24,
    get('minute'),
  );
  return Math.round((at.getTime() - asUtc) / 60_000);
}

/** Midnight ET at the start of a calendar day (the day of `date` in UTC). */
export function etMidnight(date: Date, hour = 0): Date {
  const guess = new Date(
    Date.UTC(
      date.getUTCFullYear(),
      date.getUTCMonth(),
      date.getUTCDate(),
      hour,
    ),
  );
  return new Date(guess.getTime() + etOffsetMinutes(guess) * 60_000);
}

/** The calendar day it is in New York, as UTC midnight of that day. */
export function etDay(at: Date): Date {
  const shifted = new Date(at.getTime() - etOffsetMinutes(at) * 60_000);
  return new Date(
    Date.UTC(
      shifted.getUTCFullYear(),
      shifted.getUTCMonth(),
      shifted.getUTCDate(),
    ),
  );
}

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
    const [settings, dates, market, nextDates] = await Promise.all([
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
      ruleDatesFor(this.prisma, leagueId, seasonStartYear + 1),
    ]);
    const moratoriumHours = settings?.moratoriumHours ?? 72;
    const faCloses = settings?.faCloses ?? DfaFaCloses.playoffsStart;

    const ownWindowAt = etMidnight(dates.ownFreeAgentNegotiations.start);
    const openAt = etMidnight(dates.freeAgencyStart.start);
    const moratoriumAt = new Date(openAt.getTime() - moratoriumHours * HOUR);
    const inSeasonAt = etMidnight(dates.regularSeasonStart.start);
    const closesAt = etMidnight(
      faCloses === DfaFaCloses.tradeDeadline
        ? // Trades end at the end of the deadline day.
          new Date(dates.tradeDeadline.start.getTime() + DAY)
        : dates.playoffsStart.start,
    );
    const nextLeagueYearAt = etMidnight(nextDates.leagueYearStart.start);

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
      complianceAt: etMidnight(dates.complianceDeadline.start),
      optionDeadlineAt: etMidnight(
        new Date(dates.teamOptionDeadline.start.getTime() + DAY),
      ),
      qoDeadlineAt: etMidnight(
        new Date(dates.qualifyingOfferDeadline.start.getTime() + DAY),
      ),
      seasonEndAt: etMidnight(new Date(dates.finalsEnd.start.getTime() + DAY)),
      newSigningTradeDate: etMidnight(dates.newSigningTradeDate.start),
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
    const [years, dead, holds, roster, settings, agreed, signedThisYear] =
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
        // Contracts signed this league year, for the exception ledger.
        db.contract.findMany({
          where: {
            leagueId,
            teamId,
            signedSeasonStartYear: seasonStartYear,
            source: 'signing',
          },
          select: {
            signedVia: true,
            years: {
              where: { seasonStartYear },
              select: { salary: true },
            },
          },
        }),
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

    // Exception ledger: what this season's signings (and agreed deals) used.
    const used = (via: SignedVia, funding: string) =>
      signedThisYear
        .filter((c) => c.signedVia === via)
        .reduce((s, c) => s + (c.years[0]?.salary ?? 0), 0) +
      agreed
        .filter((a) => a.funding === funding)
        .reduce((s, a) => s + (a.salaries[0] ?? 0), 0);
    const usedCapRoomThisSeason =
      signedThisYear.some((c) => c.signedVia === SignedVia.capSpace) ||
      agreed.some((a) => a.funding === 'capSpace');

    // §7: the first cap-room signing gives up the MLE and the BAE for the
    // season and gets the Room Exception instead.
    const left = (amount: number, spent: number, ok: boolean) =>
      ok ? Math.max(0, amount - spent) : null;
    const exceptions = {
      nonTaxpayerMle: left(
        cap.nonTaxpayerMle,
        used(SignedVia.nonTaxpayerMle, 'nonTaxpayerMle'),
        tools.canUseNonTaxpayerMle && !usedCapRoomThisSeason,
      ),
      taxpayerMle: left(
        cap.taxpayerMle,
        used(SignedVia.taxpayerMle, 'taxpayerMle'),
        tools.canUseTaxpayerMle && !usedCapRoomThisSeason,
      ),
      roomMle: left(
        cap.roomException,
        used(SignedVia.roomMle, 'roomMle'),
        tools.canUseRoomException || usedCapRoomThisSeason,
      ),
      biAnnual: left(
        cap.biAnnualException,
        used(SignedVia.biAnnualException, 'biAnnual'),
        tools.canUseBiAnnual && !usedCapRoomThisSeason,
      ),
    };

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
