import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import {
  ContractEnd,
  ContractOptionType,
  ContractSource,
  ContractType,
  DeadMoneyKind,
  DfaFunding,
  DfaOfferKind,
  DfaOfferStatus,
  DfaProfileStatus,
  GuaranteeType,
  HardCapTrigger,
  LeaguePlayerStatus,
  NewsItemSource,
  NewsItemType,
  Prisma,
  RosterSlotType,
  SignedVia,
} from '@prisma/client';
import { AppError } from '../../common/errors/appError';
import { PrismaService } from '../../prisma/prisma.service';
import { HardCapService } from '../cap/hard-cap.service';
import { DpeService } from '../dpe/dpe.service';
import { NewsPublisher } from '../news/news.publisher';
import {
  AGREED_STATUSES,
  DAY,
  DfaContextService,
  etDay,
  etMidnight,
  LeagueClock,
  LIVE_STATUSES,
  TeamPosition,
} from './dfa-context.service';
import { DfaMarketService } from './dfa-market.service';
import { DfaNotifyService } from './dfa-notify.service';
import { DfaOffersService } from './dfa-offers.service';
import { FUNDING_LABEL } from './dfa-offers.service';
import {
  addMonths,
  CONFIRM_DAYS,
  MATCHED_RFA_TRADE_BLOCK_MONTHS,
  tradeableFrom,
} from './engine/negotiation';
import { money, proratedYear1, shortMoney } from './engine/salary';
import { TEN_DAY_LENGTH_DAYS } from './engine/ten-day';

type Tx = Prisma.TransactionClient;

export const SIGNED_VIA: Record<DfaFunding, SignedVia> = {
  capSpace: SignedVia.capSpace,
  birdRights: SignedVia.birdRights,
  nonBird: SignedVia.nonBird,
  nonTaxpayerMle: SignedVia.nonTaxpayerMle,
  taxpayerMle: SignedVia.taxpayerMle,
  roomMle: SignedVia.roomMle,
  biAnnual: SignedVia.biAnnualException,
  minimum: SignedVia.veteranMinimum,
  signAndTrade: SignedVia.signAndTrade,
  disabledPlayerException: SignedVia.disabledPlayerException,
};

/** §7 suggested order: cap space first, exceptions next, then Bird rights and minimums. */
const ORDER: Record<DfaFunding, number> = {
  capSpace: 1,
  roomMle: 2,
  nonTaxpayerMle: 3,
  taxpayerMle: 3,
  biAnnual: 4,
  disabledPlayerException: 5,
  signAndTrade: 6,
  nonBird: 7,
  birdRights: 8,
  minimum: 9,
};

type AgreedOffer = Prisma.DfaOfferGetPayload<{
  include: {
    leaguePlayer: {
      select: {
        id: true;
        status: true;
        teamId: true;
        player: { select: { name: true; position: true } };
      };
    };
    team: { select: { id: true; name: true; abbr: true; logo: true } };
    profile: true;
  };
}>;

const AGREED_INCLUDE = {
  leaguePlayer: {
    select: {
      id: true,
      status: true,
      teamId: true,
      player: { select: { name: true, position: true } },
    },
  },
  team: { select: { id: true, name: true, abbr: true, logo: true } },
  profile: true,
} as const;

/**
 * §7 Agreed deals and signing. An agreed deal is binding and counts against
 * the cap and roster at once; the team confirms it (in any order) within 7
 * days; a deal still legal at Day 7 signs itself; one the team's own moves
 * made impossible is voided, the player returns to the market and that team
 * is barred from him.
 */
@Injectable()
export class DfaSigningService {
  private readonly logger = new Logger(DfaSigningService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly ctx: DfaContextService,
    private readonly hardCaps: HardCapService,
    private readonly dpe: DpeService,
    private readonly news: NewsPublisher,
    private readonly notify: DfaNotifyService,
    private readonly offers: DfaOffersService,
    private readonly market: DfaMarketService,
  ) {}

  // -------------------------------------------------------------------------
  // Legality of an agreed deal at signing time
  // -------------------------------------------------------------------------

  /**
   * Why this agreed deal can't be signed now, or null. `position` already
   * counts every agreed deal (this one included) as committed, so cap room
   * is measured with this deal taken back out.
   */
  signProblem(
    offer: {
      id: number;
      funding: DfaFunding;
      salaries: number[];
      twoWay: boolean;
    },
    position: TeamPosition,
  ): string | null {
    const y1 = offer.twoWay ? 0 : (offer.salaries[0] ?? 0);
    const others = position.agreedDeals.filter((d) => d.id !== offer.id);
    switch (offer.funding) {
      case 'capSpace': {
        // Room at signing: contracts, dead money and cap holds, plus the
        // other agreed deals — Bird / Non-Bird deals at their cap hold (their
        // hold stays until they sign, which is why cap space goes first).
        const othersCost = others.reduce(
          (s, d) =>
            s +
            (d.funding === 'birdRights' || d.funding === 'nonBird'
              ? d.hold
              : d.year1),
          0,
        );
        const room =
          position.cap.salaryCap -
          position.contractsAndDead -
          position.capHolds -
          othersCost;
        if (y1 > room) {
          return `Not enough cap room: ${money(y1)} needed, ${money(Math.max(0, room))} left.`;
        }
        break;
      }
      case 'nonTaxpayerMle':
      case 'taxpayerMle':
      case 'roomMle':
      case 'biAnnual':
        if (position.exceptions[offer.funding] === null) {
          return `The ${FUNDING_LABEL[offer.funding].toLowerCase()} is no longer available to your team.`;
        }
        break;
      default:
        break;
    }
    if (!offer.twoWay) {
      const ceilings = [position.hardCap?.amount ?? null];
      if (
        offer.funding === 'nonTaxpayerMle' ||
        offer.funding === 'biAnnual' ||
        offer.funding === 'signAndTrade'
      ) {
        ceilings.push(position.cap.firstApron);
      }
      if (offer.funding === 'taxpayerMle')
        ceilings.push(position.cap.secondApron);
      const ceiling = Math.min(
        ...ceilings.filter((v): v is number => v !== null),
      );
      if (Number.isFinite(ceiling) && position.taxPayroll > ceiling) {
        return `Signing would leave your team ${money(position.taxPayroll - ceiling)} over its ${money(ceiling)} hard cap.`;
      }
      if (position.rosterCount + position.agreedStandard > position.maxRoster) {
        return 'No open roster spot.';
      }
    } else if (
      position.twoWayCount + position.agreedTwoWay >
      position.maxTwoWay
    ) {
      return 'No open two-way spot.';
    }
    return null;
  }

  // -------------------------------------------------------------------------
  // The Accepted Offers screen
  // -------------------------------------------------------------------------

  async accepted(leagueId: number, teamId: number) {
    const clock = await this.ctx.clock(leagueId);
    const rows = await this.prisma.dfaOffer.findMany({
      where: {
        leagueId,
        teamId,
        status: { in: AGREED_STATUSES },
        kind: { not: DfaOfferKind.extension },
      },
      include: AGREED_INCLUDE,
      orderBy: { agreedAt: 'asc' },
    });
    const position = await this.ctx.teamPosition(
      leagueId,
      teamId,
      clock.seasonStartYear,
    );
    const suggested = [...rows].sort(
      (a, b) =>
        ORDER[a.funding] - ORDER[b.funding] ||
        (b.salaries[0] ?? 0) - (a.salaries[0] ?? 0),
    );
    return {
      deals: rows.map((o) => {
        const problem = this.signProblem(o, position);
        return {
          offerId: o.id,
          leaguePlayerId: o.leaguePlayerId,
          name: o.leaguePlayer.player.name,
          position: o.leaguePlayer.player.position,
          funding: o.funding,
          fundingLabel: FUNDING_LABEL[o.funding],
          contractType: o.contractType,
          salaries: o.salaries,
          playerOption: o.playerOption,
          teamOption: o.teamOption,
          twoWay: o.twoWay,
          isSignAndTrade: o.isSignAndTrade,
          agreedAt: o.agreedAt,
          confirmDeadline: o.confirmDeadline,
          // Early deals (own window, moratorium) can't be confirmed before FA opens? They can: any time up to 7 days after it opens.
          canConfirm: problem === null && !clock.paused,
          problem,
          suggestedPosition: suggested.findIndex((x) => x.id === o.id) + 1,
          warning: this.oneWayWarning(o.funding, position),
        };
      }),
      suggestedOrder: suggested.map((o) => o.id),
      paused: clock.paused,
    };
  }

  /** §7 warnings before one-way moves. */
  oneWayWarning(funding: DfaFunding, position: TeamPosition): string | null {
    if (funding === DfaFunding.capSpace && !position.usedCapRoomThisSeason) {
      return 'This is your first cap-room signing: your team loses its mid-level and bi-annual exceptions for the season and gets the Room Exception instead.';
    }
    if (
      funding === DfaFunding.nonTaxpayerMle ||
      funding === DfaFunding.biAnnual
    ) {
      if (!position.hardCap || position.hardCap.apron !== 'firstApron') {
        return 'Using the full mid-level or the bi-annual exception hard-caps your team at the first apron for the league year.';
      }
    }
    if (funding === DfaFunding.taxpayerMle && !position.hardCap) {
      return 'Using the taxpayer mid-level hard-caps your team at the second apron for the league year.';
    }
    return null;
  }

  // -------------------------------------------------------------------------
  // Confirming (team) and auto-signing (Day 7)
  // -------------------------------------------------------------------------

  async confirm(
    leagueId: number,
    teamId: number,
    offerId: number,
    acknowledge: boolean,
    now = new Date(),
  ) {
    const clock = await this.ctx.requireDynamic(leagueId, now);
    if (clock.paused)
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'Free agency is paused by the commissioner.',
      );
    const offer = await this.prisma.dfaOffer.findFirst({
      where: { id: offerId, leagueId, teamId, status: DfaOfferStatus.agreed },
      include: AGREED_INCLUDE,
    });
    if (!offer)
      throw new AppError(HttpStatus.NOT_FOUND, 'No agreed deal to confirm.');
    if (offer.isSignAndTrade) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'A sign-and-trade is completed from the sign-and-trade card.',
      );
    }
    const position = await this.ctx.teamPosition(
      leagueId,
      teamId,
      clock.seasonStartYear,
    );
    const problem = this.signProblem(offer, position);
    if (problem) throw new AppError(HttpStatus.BAD_REQUEST, problem);
    const warning = this.oneWayWarning(offer.funding, position);
    if (warning && !acknowledge) {
      throw new AppError(
        HttpStatus.CONFLICT,
        `${warning} Confirm again to go ahead.`,
      );
    }
    // §7: block a confirmation that would make another agreed deal impossible.
    const blocking = await this.wouldBreakOthers(
      leagueId,
      teamId,
      clock,
      offer,
    );
    if (blocking) throw new AppError(HttpStatus.BAD_REQUEST, blocking);
    return this.sign(clock, offer, now);
  }

  /**
   * After signing `offer`, could each other agreed deal still be signed?
   * The ledger spends exceptions; a first cap-room signing removes the MLE
   * and BAE, which can strand a deal funded by them.
   */
  async wouldBreakOthers(
    leagueId: number,
    teamId: number,
    clock: LeagueClock,
    offer: {
      id: number;
      funding: DfaFunding;
      salaries: number[];
      twoWay: boolean;
    },
  ): Promise<string | null> {
    const position = await this.ctx.teamPosition(
      leagueId,
      teamId,
      clock.seasonStartYear,
    );
    const rest = position.agreedDeals.filter((d) => d.id !== offer.id);
    if (rest.length === 0) return null;
    const after = simulateSigned(position, offer);
    const broken = rest.filter(
      (d) =>
        this.signProblem(
          {
            id: d.id,
            funding: d.funding as DfaFunding,
            salaries: [d.year1],
            twoWay: d.twoWay,
          },
          position,
        ) === null &&
        this.signProblem(
          {
            id: d.id,
            funding: d.funding as DfaFunding,
            salaries: [d.year1],
            twoWay: d.twoWay,
          },
          after,
        ) !== null,
    );
    if (broken.length === 0) return null;
    return offer.funding === DfaFunding.capSpace
      ? `Signing this cap-room deal now would make ${broken.length} other agreed deal(s) impossible to sign (cap room removes the mid-level and bi-annual exceptions). Confirm those first.`
      : `Signing this deal now would make ${broken.length} other agreed deal(s) impossible to sign. Follow the suggested order: cap space first.`;
  }

  /** Signs an agreed deal: the contract, the roster spot, the hard cap, news. */
  async sign(
    clock: LeagueClock,
    offer: AgreedOffer,
    now = new Date(),
    opts: { auto?: boolean } = {},
  ) {
    const leagueId = offer.leagueId;
    const contractId = await this.prisma.$transaction(async (tx) => {
      const id = await this.createContract(tx, clock, offer, offer.teamId, now);
      await tx.dfaOffer.update({
        where: { id: offer.id },
        data: { status: DfaOfferStatus.signed, signedAt: now, contractId: id },
      });
      await tx.dfaOfferRevision.create({
        data: {
          offerId: offer.id,
          seq:
            1000 +
            (await tx.dfaOfferRevision.count({ where: { offerId: offer.id } })),
          event: opts.auto ? 'signed (automatic, Day 7)' : 'signed',
          status: DfaOfferStatus.signed,
          salaries: offer.salaries,
          playerOption: offer.playerOption,
          teamOption: offer.teamOption,
          funding: offer.funding,
          value: offer.value,
          adjustments: offer.adjustments as Prisma.InputJsonValue,
        },
      });
      if (offer.profileId) {
        await tx.dfaProfile.update({
          where: { id: offer.profileId },
          data: { status: DfaProfileStatus.signed },
        });
      }
      await this.news.publishPlayerMove(tx, {
        leagueId,
        type: NewsItemType.signing,
        sourceType: NewsItemSource.contract,
        sourceId: id,
        team: {
          teamId: offer.team.id,
          name: offer.team.name,
          abbr: offer.team.abbr,
          logo: offer.team.logo,
          capBefore: null,
          capAfter: null,
          salaryCap: null,
        },
        player: {
          name: offer.leaguePlayer.player.name,
          position: offer.leaguePlayer.player.position,
          salary: offer.twoWay ? 0 : (offer.salaries[0] ?? 0),
          throughSeasonStartYear:
            clock.seasonStartYear + offer.salaries.length - 1,
        },
        summary:
          offer.contractType === ContractType.tenDay
            ? `10-day contract, ${shortMoney(offer.salaries[0] ?? 0)}, veteran minimum.`
            : `${offer.salaries.length} year${offer.salaries.length === 1 ? '' : 's'}, ${shortMoney(offer.salaries.reduce((s, v) => s + v, 0))}${offer.twoWay ? ' (two-way)' : ''}, ${FUNDING_LABEL[offer.funding].toLowerCase()}.`,
      });
      return id;
    });
    await this.hardCapFor(
      clock,
      offer.teamId,
      offer.funding,
      offer.salaries[0] ?? 0,
    );
    await this.notify.teams(
      leagueId,
      [offer.teamId],
      opts.auto ? 'Deal signed automatically' : 'Deal signed',
      `${offer.leaguePlayer.player.name} is signed${opts.auto ? ' (Day 7: it was still legal)' : ''}.`,
      '/league/free-agency?tab=accepted',
    );
    // A signing can buy a hard cap: drop groups that no longer fit (§5).
    await this.offers.releaseOffersThatNoLongerFit(clock, offer.teamId, now);
    return { signed: true, contractId };
  }

  /** The hard cap a signing buys (§5, §20). */
  async hardCapFor(
    clock: LeagueClock,
    teamId: number,
    funding: DfaFunding,
    year1: number,
  ) {
    const trigger: HardCapTrigger | null =
      funding === DfaFunding.nonTaxpayerMle
        ? HardCapTrigger.nonTaxpayerMleAboveTaxpayerAmount
        : funding === DfaFunding.biAnnual
          ? HardCapTrigger.biAnnualException
          : funding === DfaFunding.taxpayerMle
            ? HardCapTrigger.taxpayerMle
            : funding === DfaFunding.signAndTrade
              ? HardCapTrigger.signAndTradeAcquisition
              : null;
    if (!trigger) return;
    const cap = await this.ctx.capFor(clock.leagueId, clock.seasonStartYear);
    await this.hardCaps.apply({
      leagueId: clock.leagueId,
      teamId,
      seasonStartYear: clock.seasonStartYear,
      trigger,
      cap,
      note: `Dynamic Free Agency: signed with the ${FUNDING_LABEL[funding].toLowerCase()} (${money(year1)}).`,
    });
  }

  /**
   * Writes the contract for an agreed (or matched) deal. Year 1 is prorated
   * in-season (§12); options sit on the final year; guarantees per year.
   */
  async createContract(
    tx: Tx,
    clock: LeagueClock,
    offer: {
      id: number;
      leagueId: number;
      leaguePlayerId: number;
      funding: DfaFunding;
      contractType: ContractType;
      salaries: number[];
      playerOption: boolean;
      teamOption: boolean;
      guarantees: string[];
      guaranteedAmounts: number[];
      twoWay: boolean;
      isOfferSheet?: boolean;
    },
    teamId: number,
    now: Date,
    opts: { via?: SignedVia; tradeBlockMonths?: number } = {},
  ) {
    const season = clock.seasonStartYear;
    const inSeason = now >= clock.inSeasonAt;
    // V6 5.1: a 10-day deal already pays its prorated minimum, so it isn't
    // prorated again; it ends at midnight ET after its 10th day.
    const tenDay = offer.contractType === ContractType.tenDay;
    let dpeId: number | null = null;
    if (offer.funding === DfaFunding.disabledPlayerException) {
      const pick = await this.dpe.pickForSigning(
        offer.leagueId,
        teamId,
        {
          years: offer.salaries.length,
          firstYearSalary: offer.salaries[0] ?? 0,
        },
        tx,
      );
      if (!pick.id)
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          pick.problem ?? 'No Disabled Player Exception covers this signing.',
        );
      dpeId = pick.id;
    }
    await tx.contract.updateMany({
      where: { leaguePlayerId: offer.leaguePlayerId, isActive: true },
      data: { isActive: false },
    });
    const last = offer.salaries.length - 1;
    const created = await tx.contract.create({
      data: {
        leagueId: offer.leagueId,
        leaguePlayerId: offer.leaguePlayerId,
        teamId,
        contractType: offer.contractType,
        signedVia: opts.via ?? SIGNED_VIA[offer.funding],
        source: ContractSource.signing,
        signedSeasonStartYear: season,
        startSeasonStartYear: season,
        endSeasonStartYear: season + last,
        endsAt: tenDay
          ? etMidnight(
              new Date(etDay(now).getTime() + TEN_DAY_LENGTH_DAYS * DAY),
            )
          : null,
        years: {
          create: offer.salaries.map((salary, i) => {
            const g = offer.guarantees[i] ?? 'full';
            const amount = offer.guaranteedAmounts[i] ?? 0;
            const option =
              i === last
                ? offer.playerOption
                  ? ContractOptionType.player
                  : offer.teamOption
                    ? ContractOptionType.team
                    : null
                : null;
            const capHit = offer.twoWay
              ? 0
              : i === 0 && inSeason && !tenDay
                ? proratedYear1(
                    salary,
                    now,
                    clock.inSeasonAt,
                    clock.seasonEndAt,
                  )
                : salary;
            return {
              seasonStartYear: season + i,
              salary: offer.twoWay ? 0 : salary,
              capHit,
              optionType: option,
              guaranteeType:
                offer.contractType === ContractType.nonGuaranteed ||
                g === 'none'
                  ? GuaranteeType.none
                  : g === 'partial'
                    ? GuaranteeType.partial
                    : GuaranteeType.full,
              guaranteedAmount: g === 'partial' ? amount : null,
            };
          }),
        },
      },
      select: { id: true },
    });
    if (dpeId)
      await this.dpe.markUsed(
        tx,
        dpeId,
        created.id,
        `Dynamic FA signing, ${money(offer.salaries[0] ?? 0)}`,
      );
    const tradeable = opts.tradeBlockMonths
      ? addMonths(now, opts.tradeBlockMonths)
      : tradeableFrom(now, clock.newSigningTradeDate);
    // Bird years count only with one team: a new team starts again at 0,
    // re-signing with the team holding his rights keeps counting.
    const before = await tx.leaguePlayer.findUnique({
      where: { id: offer.leaguePlayerId },
      select: { birdRightsTeamId: true },
    });
    await tx.leaguePlayer.update({
      where: { id: offer.leaguePlayerId },
      data: {
        teamId,
        status: LeaguePlayerStatus.rostered,
        slotType: offer.twoWay
          ? RosterSlotType.twoWay
          : RosterSlotType.standard,
        birdRightsTeamId: teamId,
        ...(before?.birdRightsTeamId === teamId ? {} : { birdYears: 0 }),
        tradeBlockedUntil: tradeable,
        tradeBlockReason: opts.tradeBlockMonths
          ? 'Matched restricted free agent: no trades for one year.'
          : 'Newly signed: tradeable on Dec 15 or 3 months after signing, whichever is later.',
      },
    });
    await tx.capHold.deleteMany({
      where: { leaguePlayerId: offer.leaguePlayerId },
    });
    return created.id;
  }

  // -------------------------------------------------------------------------
  // V6 5.1: 10-day contracts end
  // -------------------------------------------------------------------------

  /**
   * A team ends its own 10-day contract early, to open the roster spot for a
   * signing, trade or waiver claim. Its owner or the commissioner.
   */
  async releaseTenDay(leagueId: number, contractId: number, userId: number) {
    const contract = await this.prisma.contract.findFirst({
      where: {
        id: contractId,
        leagueId,
        contractType: ContractType.tenDay,
        isActive: true,
      },
      select: { teamId: true },
    });
    if (!contract) {
      throw new AppError(
        HttpStatus.NOT_FOUND,
        'No active 10-day contract found.',
      );
    }
    if (!(await this.offers.isCommissioner(leagueId, userId))) {
      await this.offers.assertTeamMember(leagueId, contract.teamId, userId);
    }
    const now = new Date();
    const clock = await this.ctx.clock(leagueId, now);
    return this.endTenDay(clock, contractId, now, 'released');
  }

  /** Ends every 10-day contract in this league whose 10 days are up. */
  async expireTenDays(clock: LeagueClock, now = new Date()) {
    const due = await this.prisma.contract.findMany({
      where: {
        leagueId: clock.leagueId,
        contractType: ContractType.tenDay,
        isActive: true,
        endsAt: { lte: now },
      },
      select: { id: true },
    });
    for (const c of due) {
      // One that fails must not hold up the rest of the league's tick.
      try {
        await this.endTenDay(clock, c.id, now, 'expired');
      } catch (error) {
        this.logger.warn(
          `10-day contract ${c.id} could not be ended: ${(error as Error).message}`,
        );
      }
    }
  }

  /**
   * Ends a 10-day contract: his 10-day pay stays on that season's books
   * (it counts against the cap and tax), and he returns to free agency on
   * the minimum track. 'released' is the team ending it early to open the
   * roster spot.
   */
  async endTenDay(
    clock: LeagueClock,
    contractId: number,
    now: Date,
    reason: 'expired' | 'released',
  ) {
    const contract = await this.prisma.contract.findFirst({
      where: {
        id: contractId,
        leagueId: clock.leagueId,
        contractType: ContractType.tenDay,
        isActive: true,
      },
      include: {
        years: { orderBy: { seasonStartYear: 'asc' } },
        leaguePlayer: {
          select: {
            id: true,
            playerId: true,
            player: { select: { name: true } },
          },
        },
      },
    });
    if (!contract) {
      throw new AppError(
        HttpStatus.NOT_FOUND,
        'No active 10-day contract found.',
      );
    }
    const year = contract.years[0];
    const name = contract.leaguePlayer.player.name;
    const marketRow = await this.ctx.market(
      clock.leagueId,
      clock.seasonStartYear,
    );
    await this.prisma.$transaction(async (tx) => {
      await tx.contract.update({
        where: { id: contract.id },
        data: {
          isActive: false,
          endsAt: reason === 'released' ? now : contract.endsAt,
          // V8 item 4: released is a waiver; otherwise his 10 days ran out.
          endedHow:
            reason === 'released' ? ContractEnd.waived : ContractEnd.expired,
          endedAt: now,
        },
      });
      if (year && year.capHit > 0) {
        // One dead money row per player, team and season: a second 10-day
        // deal with the same team adds to it.
        await tx.deadMoney.upsert({
          where: {
            leagueId_teamId_playerId_seasonStartYear: {
              leagueId: contract.leagueId,
              teamId: contract.teamId,
              playerId: contract.leaguePlayer.playerId,
              seasonStartYear: year.seasonStartYear,
            },
          },
          create: {
            leagueId: contract.leagueId,
            teamId: contract.teamId,
            playerId: contract.leaguePlayer.playerId,
            seasonStartYear: year.seasonStartYear,
            amount: year.capHit,
            kind: DeadMoneyKind.tenDay,
          },
          update: { amount: { increment: year.capHit } },
        });
      }
      await tx.leaguePlayer.update({
        where: { id: contract.leaguePlayerId },
        data: {
          status: LeaguePlayerStatus.freeAgent,
          teamId: null,
          slotType: RosterSlotType.standard,
          tradeBlockedUntil: null,
          tradeBlockReason: null,
        },
      });
      // Back on this season's market: fresh clocks, and every team (his
      // 10-day team included) can make him a new offer.
      const profile = await tx.dfaProfile.findUnique({
        where: {
          marketId_leaguePlayerId: {
            marketId: marketRow.id,
            leaguePlayerId: contract.leaguePlayerId,
          },
        },
        select: { id: true },
      });
      if (profile) {
        await tx.dfaProfile.update({
          where: { id: profile.id },
          data: {
            status: DfaProfileStatus.onMarket,
            chosenOfferId: null,
            decidedAt: null,
            decisionNote: null,
            decisionAt: null,
            nearingAlertAt: null,
            clockEndsAt: null,
          },
        });
        await tx.dfaOffer.updateMany({
          where: {
            profileId: profile.id,
            kind: DfaOfferKind.freeAgency,
            status: { notIn: LIVE_STATUSES },
          },
          data: { offersUsed: 0, finalUsed: false },
        });
        await tx.dfaOffer.updateMany({
          where: { profileId: profile.id, contractId: contract.id },
          data: {
            status: DfaOfferStatus.voided,
            closedReason:
              reason === 'released'
                ? '10-day contract ended early by the team.'
                : '10-day contract ended.',
          },
        });
      }
    });
    const profileRow = await this.prisma.dfaProfile.findUnique({
      where: {
        marketId_leaguePlayerId: {
          marketId: marketRow.id,
          leaguePlayerId: contract.leaguePlayerId,
        },
      },
      select: { id: true },
    });
    if (profileRow) await this.market.toMinimumTrack(profileRow.id);
    await this.notify.teams(
      clock.leagueId,
      [contract.teamId],
      reason === 'released' ? '10-day contract ended' : '10-day contract over',
      reason === 'released'
        ? `You ended ${name}'s 10-day contract. He is a free agent again.`
        : `${name}'s 10-day contract is over. He is a free agent again.`,
      '/my-team/contracts',
    );
    return { ended: true, leaguePlayerId: contract.leaguePlayerId };
  }

  // -------------------------------------------------------------------------
  // Day 7: sign what's legal, void what isn't (§7)
  // -------------------------------------------------------------------------

  async runDeadlines(clock: LeagueClock, now = new Date()) {
    if (clock.paused) return { signed: 0, voided: 0 };
    const due = await this.prisma.dfaOffer.findMany({
      where: {
        leagueId: clock.leagueId,
        status: DfaOfferStatus.agreed,
        isSignAndTrade: false,
        kind: { not: DfaOfferKind.extension },
        confirmDeadline: { lte: now },
      },
      include: AGREED_INCLUDE,
    });
    // Suggested order within a team, so cap space is used before Bird rights.
    due.sort(
      (a, b) => a.teamId - b.teamId || ORDER[a.funding] - ORDER[b.funding],
    );
    let signed = 0;
    let voided = 0;
    for (const offer of due) {
      const position = await this.ctx.teamPosition(
        clock.leagueId,
        offer.teamId,
        clock.seasonStartYear,
      );
      const problem = this.signProblem(offer, position);
      if (!problem) {
        try {
          await this.sign(clock, offer, now, { auto: true });
          signed += 1;
          continue;
        } catch (error) {
          this.logger.warn(
            `Auto-sign of offer ${offer.id} failed: ${(error as Error).message}`,
          );
        }
      }
      await this.voidDeal(offer, problem ?? 'It could no longer be signed.');
      voided += 1;
    }
    return { signed, voided };
  }

  /**
   * A deal the team's own moves made impossible: he returns to free agency,
   * that team is barred from him, and other teams' offer limits reset.
   */
  async voidDeal(offer: AgreedOffer, reason: string) {
    await this.prisma.$transaction(async (tx) => {
      await tx.dfaOffer.update({
        where: { id: offer.id },
        data: {
          status: DfaOfferStatus.voided,
          closedReason: `Voided: ${reason}`,
        },
      });
      if (offer.profileId) {
        const p = await tx.dfaProfile.findUniqueOrThrow({
          where: { id: offer.profileId },
        });
        await tx.dfaProfile.update({
          where: { id: p.id },
          data: {
            status: DfaProfileStatus.onMarket,
            chosenOfferId: null,
            decidedAt: null,
            nearingAlertAt: null,
            decisionAt: null,
            clockEndsAt: null,
            barredTeamIds: [...new Set([...p.barredTeamIds, offer.teamId])],
          },
        });
        await tx.dfaOffer.updateMany({
          where: { profileId: p.id, teamId: { not: offer.teamId } },
          data: { offersUsed: 0, cooldownUntil: null },
        });
      }
    });
    await this.notify.teams(
      offer.leagueId,
      [offer.teamId],
      'Agreed deal voided',
      `${offer.leaguePlayer.player.name} couldn’t be signed (${reason}). He returns to free agency and your team is barred from him for the rest of this free agency.`,
      '/league/free-agency?tab=accepted',
    );
    await this.notify.league(
      offer.leagueId,
      'Back on the market',
      `${offer.leaguePlayer.player.name} is a free agent again.`,
    );
  }

  /** §9 / appendix: confirm deadline for a fresh agreement. */
  confirmDeadlineFor(clock: LeagueClock, now: Date) {
    const from = now < clock.openAt ? clock.openAt : now;
    return new Date(from.getTime() + CONFIRM_DAYS * DAY);
  }

  /** §9: a matched restricted free agent can't be traded for one year. */
  readonly matchedBlockMonths = MATCHED_RFA_TRADE_BLOCK_MONTHS;
}

/** The team's position as if this offer were signed now (for the §7 block). */
export function simulateSigned(
  p: TeamPosition,
  offer: {
    id: number;
    funding: DfaFunding;
    salaries: number[];
    twoWay: boolean;
  },
): TeamPosition {
  const deal = p.agreedDeals.find((d) => d.id === offer.id);
  const y1 = offer.twoWay ? 0 : (offer.salaries[0] ?? 0);
  const usedRoom =
    p.usedCapRoomThisSeason || offer.funding === DfaFunding.capSpace;
  return {
    ...p,
    contractsAndDead: p.contractsAndDead + y1,
    agreedDeals: p.agreedDeals.filter((d) => d.id !== offer.id),
    usedCapRoomThisSeason: usedRoom,
    exceptions: usedRoom
      ? {
          nonTaxpayerMle: null,
          taxpayerMle: null,
          biAnnual: null,
          roomMle: p.exceptions.roomMle ?? p.cap.roomException,
        }
      : p.exceptions,
    agreed: p.agreed - (deal?.year1 ?? 0),
    rosterCount: p.rosterCount + (offer.twoWay ? 0 : 1),
    agreedStandard: p.agreedStandard - (offer.twoWay ? 0 : 1),
    twoWayCount: p.twoWayCount + (offer.twoWay ? 1 : 0),
    agreedTwoWay: p.agreedTwoWay - (offer.twoWay ? 1 : 0),
  };
}
