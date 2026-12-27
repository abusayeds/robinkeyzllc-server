import { HttpStatus, Injectable } from '@nestjs/common';
import { assertAuctionStyle } from '../dynamic-fa/style';
import { Cron, CronExpression } from '@nestjs/schedule';
import {
  CalendarPhase,
  ContractSource,
  ContractType,
  FreeAgencyOfferStatus,
  GuaranteeType,
  LeaguePlayerStatus,
  NewsItemSource,
  NewsItemType,
  NotificationType,
  OfferSheetDecision,
  Prisma,
  QualifyingOfferStatus,
  RosterSlotType,
  SignedVia,
} from '@prisma/client';
import { AppError } from '../../common/errors/appError';
import { PrismaService } from '../../prisma/prisma.service';
import { parseSeasonLabel } from '../../utils/season';
import { CapService } from '../cap/cap.service';
import { CapHoldService } from '../cap/cap-hold.service';
import { DpeService } from '../dpe/dpe.service';
import { NotificationService } from '../notification/notification.service';
import { TaxHistoryService } from '../cap/tax-history.service';
import { TIER_LABEL, tierFor, toolsFor } from '../cap/cap.tiers';
import {
  PlayerStatsService,
  type SeasonAverage,
} from '../nba/player-stats.service';
import { NewsPublisher } from '../news/news.publisher';
import { SubmitOfferDto } from './dto/submit-offer.dto';
import {
  birdRightsOf,
  checkOffer,
  OfferCheck,
  offerIsLegal,
  offerSeasons,
  offerTotalValue,
  OfferTerms,
} from './free-agency.rules';
import {
  leagueYearsOfService,
  SERVICE_SELECT,
  serviceYearsFor,
} from '../league/service-years';

const OFFER_SELECT = {
  id: true,
  teamId: true,
  leaguePlayerId: true,
  years: true,
  firstYearSalary: true,
  raisePct: true,
  contractType: true,
  signedVia: true,
  rank: true,
  finalYearOption: true,
  guaranteedAmounts: true,
  status: true,
  checks: true,
  expiresAt: true,
  respondedAt: true,
  isOfferSheet: true,
  matchTeamId: true,
  sheetSignedAt: true,
  matchDeadline: true,
  matchDecision: true,
  createdAt: true,
  team: {
    select: { id: true, name: true, abbr: true, color: true, logo: true },
  },
  offeredBy: { select: { id: true, name: true } },
  leaguePlayer: {
    select: {
      id: true,
      status: true,
      birdYears: true,
      teamId: true,
      team: { select: { id: true, name: true, abbr: true } },
      player: {
        select: { id: true, name: true, position: true, headshot: true },
      },
    },
  },
} satisfies Prisma.FreeAgencyOfferSelect;

/** V6 3.11 — the original team's match window on a signed offer sheet. */
const MATCH_WINDOW_HOURS = 48;

type OfferRow = Prisma.FreeAgencyOfferGetPayload<{
  select: typeof OFFER_SELECT;
}>;

const money = (value: number) => `${Math.round(value).toLocaleString('en-US')}`;

/**
 * What a signed season is guaranteed for.
 *
 * Rule 10.1 lets a contract be non-guaranteed, and Rule 10.14 reads exactly
 * this field to work out what releasing the player costs. Writing `full` for
 * every signing — which is what happened before — made a non-guaranteed deal
 * cost its whole remaining value to walk away from.
 */
function guaranteeFor(contractType: ContractType): GuaranteeType {
  return contractType === ContractType.nonGuaranteed
    ? GuaranteeType.none
    : GuaranteeType.full;
}

/**
 * What one signed season is guaranteed for.
 *
 * A partial guarantee names a figure per season, so the year carries both the
 * type and the amount; everything else is decided by the contract type alone
 * and stores no amount. A season of a partial deal guaranteed for its whole
 * salary is written as `full`, and one guaranteed for nothing as `none`:
 * `owedFor` in the waive service reads the type first, and a `partial` year
 * carrying its own salary would be the same obligation described two ways.
 */
function guaranteeForSeason(
  offer: { contractType: ContractType; guaranteedAmounts: number[] },
  index: number,
): { guaranteeType: GuaranteeType; guaranteedAmount: number | null } {
  if (offer.contractType !== ContractType.partiallyGuaranteed) {
    return {
      guaranteeType: guaranteeFor(offer.contractType),
      guaranteedAmount: null,
    };
  }

  const amount = offer.guaranteedAmounts[index] ?? 0;
  if (amount <= 0) {
    return { guaranteeType: GuaranteeType.none, guaranteedAmount: null };
  }

  return {
    guaranteeType: GuaranteeType.partial,
    guaranteedAmount: amount,
  };
}

/**
 * Checks a partial guarantee against the salaries it is attached to.
 *
 * Returns an empty list for every other contract type, so the column says
 * "nothing was named" rather than repeating what the type already decides.
 */
function partialGuarantees(
  terms: OfferTerms,
  input: number[] | undefined,
  startSeasonStartYear: number,
): number[] {
  if (terms.contractType !== ContractType.partiallyGuaranteed) return [];

  if (!input || input.length !== terms.years) {
    throw new AppError(
      HttpStatus.BAD_REQUEST,
      `A partially guaranteed offer needs one guaranteed amount per season — ${terms.years} of them.`,
    );
  }

  const seasons = offerSeasons(terms, startSeasonStartYear);

  for (const [index, amount] of input.entries()) {
    const season = seasons[index];
    if (amount > season.salary) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        `The ${season.seasonStartYear} guarantee of ${money(amount)} is more than that season's salary of ${money(season.salary)}.`,
      );
    }
  }

  // Guaranteeing every season in full is a standard contract wearing another
  // name, and the two would then behave identically on a release.
  if (input.every((amount, index) => amount === seasons[index].salary)) {
    throw new AppError(
      HttpStatus.BAD_REQUEST,
      'Every season is guaranteed in full, which is a standard contract. Offer it as standard instead.',
    );
  }

  return input;
}

@Injectable()
export class FreeAgencyService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly capService: CapService,
    private readonly taxHistory: TaxHistoryService,
    private readonly news: NewsPublisher,
    private readonly playerStats: PlayerStatsService,
    private readonly capHolds: CapHoldService,
    private readonly dpe: DpeService,
    private readonly notifications: NotificationService,
  ) {}

  /**
   * V6 (client notes page 6) — a veteran minimum contract.
   *
   * It lasts 1 or 2 seasons. Each season pays the minimum for his years of
   * service that season at that season's cap: the first at his service
   * today, the second at one more year against the next season's cap. The
   * raise is whatever gets from one to the other, so the offer stores the
   * same two salaries the contract will.
   */
  private async veteranMinimumTerms(
    leagueId: number,
    seasonStartYear: number,
    years: number,
    yearsOfService: number | null,
  ) {
    if (years < 1 || years > 2) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'A veteran minimum contract is 1 or 2 seasons.',
      );
    }
    const yos = Math.max(0, yearsOfService ?? 0);
    const [thisCap, nextCap] = await Promise.all([
      this.capService.forLeague(leagueId, seasonStartYear),
      this.capService.forLeague(leagueId, seasonStartYear + 1),
    ]);
    const first = await this.capService.minimumSalary(
      thisCap.salaryCap,
      Math.min(yos, 10),
    );
    if (years === 1 || first <= 0) {
      return { firstYearSalary: first, raisePct: 0 };
    }
    const second = await this.capService.minimumSalary(
      nextCap.salaryCap || thisCap.salaryCap,
      Math.min(yos + 1, 10),
    );
    return {
      firstYearSalary: first,
      raisePct: ((second - first) / first) * 100,
    };
  }

  /**
   * V6 — a team that declined a rookie-scale option on this player can't
   * re-sign him for a starting salary above the option amount. Other teams
   * can offer more, so this only ever stops the team holding his hold.
   */
  private async assertUnderReSignCeiling(
    leagueId: number,
    teamId: number,
    leaguePlayerId: number,
    firstYearSalary: number,
  ) {
    const ceiling = await this.capHolds.reSignCeiling(
      leagueId,
      teamId,
      leaguePlayerId,
    );
    if (ceiling !== null && firstYearSalary > ceiling) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        `Your team declined his rookie-scale option, so it can't re-sign him for more than $${ceiling.toLocaleString('en-US')} in the first season. Other teams can offer more.`,
      );
    }
  }

  async list(leagueId: number, status?: FreeAgencyOfferStatus) {
    await assertAuctionStyle(this.prisma, leagueId);
    const [league, offers] = await Promise.all([
      this.leagueState(leagueId),
      this.prisma.freeAgencyOffer.findMany({
        where: { leagueId, ...(status ? { status } : {}) },
        select: OFFER_SELECT,
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    // Counted across the whole league rather than per row, so a board with
    // forty offers on it is still one query.
    const pendingPerPlayer = new Map<number, number>();
    for (const offer of offers) {
      if (offer.status !== FreeAgencyOfferStatus.pending) continue;
      pendingPerPlayer.set(
        offer.leaguePlayerId,
        (pendingPerPlayer.get(offer.leaguePlayerId) ?? 0) + 1,
      );
    }

    const averages = await this.playerStats.seasonAverages(
      [...new Set(offers.map((offer) => offer.leaguePlayer.player.id))],
      league.seasonStartYear,
    );

    return {
      seasonStartYear: league.seasonStartYear,
      windowOpen: league.windowOpen,
      window: league.window,
      freeAgencyStyle: league.freeAgencyStyle,
      offers: offers.map((offer) =>
        this.toOffer(
          offer,
          // His own offer is not competition for himself.
          Math.max(
            0,
            (pendingPerPlayer.get(offer.leaguePlayerId) ?? 0) -
              (offer.status === FreeAgencyOfferStatus.pending ? 1 : 0),
          ),
          averages.get(offer.leaguePlayer.player.id) ?? null,
        ),
      ),
    };
  }

  /**
   * Puts an offer on a free agent, or replaces the one this team already has.
   *
   * An illegal offer is stored rather than refused. The commissioner is the
   * one who decides what to do about it, and an offer that silently never
   * appeared would be harder to argue about than one marked as failing.
   */
  async submit(
    leagueId: number,
    teamId: number,
    userId: number,
    payload: SubmitOfferDto,
  ) {
    await assertAuctionStyle(this.prisma, leagueId);
    const league = await this.leagueState(leagueId);

    const target = await this.prisma.leaguePlayer.findFirst({
      where: { id: payload.leaguePlayerId, leagueId },
      select: {
        id: true,
        status: true,
        teamId: true,
        player: { select: { name: true, ...SERVICE_SELECT } },
      },
    });
    if (!target) {
      throw new AppError(
        HttpStatus.NOT_FOUND,
        'That player is not in this league.',
      );
    }

    const team = await this.prisma.team.findFirst({
      where: { id: teamId, leagueId },
      select: { id: true, name: true },
    });
    if (!team) {
      throw new AppError(HttpStatus.NOT_FOUND, 'Team not found');
    }

    const terms: OfferTerms = {
      years: payload.years,
      firstYearSalary: payload.firstYearSalary,
      raisePct: payload.raisePct ?? 0,
      contractType: payload.contractType ?? ContractType.standard,
      signedVia: payload.signedVia ?? SignedVia.capSpace,
    };

    // V6 (client notes page 6) — a veteran minimum contract is 1 or 2
    // seasons and pays the minimum, worked out for him rather than typed.
    if (terms.contractType === ContractType.veteranMinimum) {
      Object.assign(
        terms,
        await this.veteranMinimumTerms(
          leagueId,
          league.seasonStartYear,
          terms.years,
          leagueYearsOfService(
            target.player,
            await serviceYearsFor(this.prisma, leagueId),
          ),
        ),
      );
    }

    // Rule 10.1 — a partial guarantee is named season by season, and Rule
    // 10.14 pays out exactly what is named here when the player is released.
    const guaranteedAmounts = partialGuarantees(
      terms,
      payload.guaranteedAmounts,
      league.seasonStartYear,
    );

    // Rule 10.6 — an option sits on the final year of a contract, so there
    // has to be a year before it. A two-way deal carries no salary and so
    // carries no option either.
    const finalYearOption = payload.finalYearOption ?? null;
    if (finalYearOption !== null) {
      if (terms.years < 2) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          'An option goes on the final year of a contract, so the offer needs at least two years.',
        );
      }
      if (terms.contractType === ContractType.twoWay) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          'A two-way contract carries no option.',
        );
      }
    }

    await this.assertUnderReSignCeiling(
      leagueId,
      teamId,
      target.id,
      terms.firstYearSalary,
    );

    // V6 3.11 — an offer to another team's restricted free agent is an offer
    // sheet, which that team may match.
    const rfaTeamId = await this.restrictedTeamOf(target.id);
    const isOfferSheet = rfaTeamId !== null && rfaTeamId !== teamId;
    const matchTeamId = isOfferSheet ? rfaTeamId : null;

    if (target.status === LeaguePlayerStatus.waived) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'He is on waivers. Claim him on the Waiver Wire, or sign him once he clears.',
      );
    }

    const context = await this.contextFor(leagueId, teamId, league);
    const checks = checkOffer(terms, {
      ...context,
      // Rule 10.13 — a player on waivers can only be claimed. He is signable
      // once he clears and becomes a free agent.
      playerIsFree:
        target.status === LeaguePlayerStatus.freeAgent ||
        target.status === LeaguePlayerStatus.rightsHeld,
    });

    // V6 Part 4 / Rule 9.10 — a signing named as a Disabled Player Exception
    // needs an approved one that covers it: one year, within its amount,
    // before it expires, not used.
    if (terms.signedVia === SignedVia.disabledPlayerException) {
      const pick = await this.dpe.pickForSigning(leagueId, teamId, terms);
      checks.push({
        label: 'Disabled Player Exception covers it',
        pass: pick.id !== null,
        detail: pick.problem ?? undefined,
      });
    }

    const offer = await this.prisma.freeAgencyOffer.upsert({
      where: {
        leaguePlayerId_teamId: { leaguePlayerId: target.id, teamId },
      },
      create: {
        leagueId,
        leaguePlayerId: target.id,
        teamId,
        offeredById: userId,
        years: terms.years,
        firstYearSalary: terms.firstYearSalary,
        raisePct: terms.raisePct,
        contractType: terms.contractType,
        signedVia: terms.signedVia,
        rank: payload.rank ?? null,
        finalYearOption,
        guaranteedAmounts,
        checks: checks as unknown as Prisma.InputJsonValue,
        expiresAt: payload.expiresAt ? new Date(payload.expiresAt) : null,
        isOfferSheet,
        matchTeamId,
      },
      update: {
        offeredById: userId,
        years: terms.years,
        firstYearSalary: terms.firstYearSalary,
        raisePct: terms.raisePct,
        contractType: terms.contractType,
        signedVia: terms.signedVia,
        rank: payload.rank ?? null,
        finalYearOption,
        // Replaced outright rather than merged: a re-bid over fewer years
        // would otherwise keep guarantees for seasons that no longer exist.
        guaranteedAmounts: { set: guaranteedAmounts },
        // Raising a bid revives a withdrawn offer rather than leaving a dead
        // row beside a live one.
        status: FreeAgencyOfferStatus.pending,
        respondedAt: null,
        checks: checks as unknown as Prisma.InputJsonValue,
        expiresAt: payload.expiresAt ? new Date(payload.expiresAt) : null,
        isOfferSheet,
        matchTeamId,
      },
      select: OFFER_SELECT,
    });

    return this.toOffer(offer);
  }

  async withdraw(leagueId: number, offerId: number) {
    await assertAuctionStyle(this.prisma, leagueId);
    const offer = await this.findOffer(leagueId, offerId);
    if (offer.status !== FreeAgencyOfferStatus.pending) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'Only an offer that is still pending can be withdrawn.',
      );
    }

    const updated = await this.prisma.freeAgencyOffer.update({
      where: { id: offerId },
      data: {
        status: FreeAgencyOfferStatus.withdrawn,
        respondedAt: new Date(),
      },
      select: OFFER_SELECT,
    });
    return this.toOffer(updated);
  }

  async decline(leagueId: number, offerId: number) {
    await assertAuctionStyle(this.prisma, leagueId);
    const offer = await this.findOffer(leagueId, offerId);
    if (offer.status !== FreeAgencyOfferStatus.pending) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'Only a pending offer can be declined.',
      );
    }

    const updated = await this.prisma.freeAgencyOffer.update({
      where: { id: offerId },
      data: {
        status: FreeAgencyOfferStatus.declined,
        respondedAt: new Date(),
      },
      select: OFFER_SELECT,
    });
    return this.toOffer(updated);
  }

  /**
   * Signs the player. This is the only place in free agency that writes a
   * contract, so it is the only place that has to be a transaction: the
   * contract, the roster move and every rival offer settle together or not at
   * all.
   */
  async accept(
    leagueId: number,
    offerId: number,
    // V6 3.11 — how an offer sheet's match window ended. Set only by the
    // offer sheet paths; a plain accept leaves it out.
    sheet?: { decision: OfferSheetDecision },
  ) {
    await assertAuctionStyle(this.prisma, leagueId);
    const offer = await this.findOffer(leagueId, offerId);
    const expected = sheet
      ? FreeAgencyOfferStatus.awaitingMatch
      : FreeAgencyOfferStatus.pending;
    if (offer.status !== expected) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        sheet
          ? 'This offer sheet is not waiting on a match.'
          : 'Only a pending offer can be accepted.',
      );
    }

    // V6 3.11 — the player signing an offer sheet does not sign the contract.
    // His team has 48 hours to match it.
    if (!sheet && offer.isOfferSheet && offer.matchTeamId) {
      return this.startMatchWindow(leagueId, offer);
    }

    // Matching keeps him with his team on the offer sheet's terms, signed on
    // his Bird rights rather than an exception.
    const matched = sheet?.decision === OfferSheetDecision.matched;
    const signingTeamId = matched ? offer.matchTeamId! : offer.teamId;
    const signedVia = matched ? SignedVia.capSpace : offer.signedVia;
    const signingTeam = matched
      ? await this.prisma.team.findUniqueOrThrow({
          where: { id: signingTeamId },
          select: { id: true, name: true, abbr: true, logo: true },
        })
      : offer.team;

    const league = await this.leagueState(leagueId);
    const terms: OfferTerms = {
      years: offer.years,
      firstYearSalary: offer.firstYearSalary,
      raisePct: offer.raisePct,
      contractType: offer.contractType,
      signedVia,
    };
    const isTwoWay = offer.contractType === ContractType.twoWay;
    const seasons = offerSeasons(terms, league.seasonStartYear);

    await this.assertUnderReSignCeiling(
      leagueId,
      signingTeamId,
      offer.leaguePlayerId,
      offer.firstYearSalary,
    );

    await this.prisma.$transaction(async (tx) => {
      // V6 Part 4 — an exception is used once. Checked inside the transaction
      // so two signings cannot spend the same one.
      const dpe =
        signedVia === SignedVia.disabledPlayerException
          ? await this.dpe.pickForSigning(leagueId, signingTeamId, terms, tx)
          : null;
      if (dpe && dpe.id === null) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          dpe.problem ?? 'No Disabled Player Exception covers this signing.',
        );
      }

      // A free agent can hold an old, finished contract. It is marked inactive
      // rather than deleted, because the Previous Contracts tab reads it.
      await tx.contract.updateMany({
        where: { leaguePlayerId: offer.leaguePlayerId, isActive: true },
        data: { isActive: false },
      });

      const signed = await tx.contract.create({
        data: {
          leagueId,
          leaguePlayerId: offer.leaguePlayerId,
          teamId: signingTeamId,
          contractType: offer.contractType,
          signedVia,
          source: ContractSource.signing,
          signedSeasonStartYear: league.seasonStartYear,
          startSeasonStartYear: seasons[0].seasonStartYear,
          endSeasonStartYear: seasons[seasons.length - 1].seasonStartYear,
          years: {
            create: seasons.map((season, index) => ({
              seasonStartYear: season.seasonStartYear,
              salary: isTwoWay ? 0 : season.salary,
              capHit: isTwoWay ? 0 : season.salary,
              // Rule 10.6 — the option the offer carried, on the final year
              // and nowhere else.
              optionType:
                index === seasons.length - 1 ? offer.finalYearOption : null,
              ...guaranteeForSeason(offer, index),
            })),
          },
        },
      });

      if (dpe?.id) {
        await this.dpe.markUsed(
          tx,
          dpe.id,
          signed.id,
          `Signed ${offer.leaguePlayer.player.name}, 1 year at $${offer.firstYearSalary.toLocaleString('en-US')}`,
        );
      }

      await tx.leaguePlayer.update({
        where: { id: offer.leaguePlayerId },
        data: {
          teamId: signingTeamId,
          status: LeaguePlayerStatus.rostered,
          slotType: isTwoWay ? RosterSlotType.twoWay : RosterSlotType.standard,
        },
      });

      // Signing elsewhere ends the cap hold the old team was carrying.
      await tx.capHold.deleteMany({
        where: { leaguePlayerId: offer.leaguePlayerId },
      });

      await tx.freeAgencyOffer.update({
        where: { id: offerId },
        data: {
          status: FreeAgencyOfferStatus.accepted,
          respondedAt: new Date(),
          ...(sheet ? { matchDecision: sheet.decision } : {}),
        },
      });

      // Everyone else who bid has lost. Leaving them pending would let a
      // second offer be accepted on a player who is no longer available.
      await tx.freeAgencyOffer.updateMany({
        where: {
          leaguePlayerId: offer.leaguePlayerId,
          status: FreeAgencyOfferStatus.pending,
          id: { not: offerId },
        },
        data: {
          status: FreeAgencyOfferStatus.declined,
          respondedAt: new Date(),
        },
      });

      // League News, in the same transaction: a signing that rolls back must
      // not leave a post announcing it.
      await this.news.publishPlayerMove(tx, {
        leagueId,
        type: NewsItemType.signing,
        sourceType: NewsItemSource.freeAgencyOffer,
        sourceId: offer.id,
        team: {
          teamId: signingTeam.id,
          name: signingTeam.name,
          abbr: signingTeam.abbr,
          logo: signingTeam.logo,
          // The payroll either side of a signing is not read here, so the
          // card hides that section rather than printing zeros.
          capBefore: null,
          capAfter: null,
          salaryCap: null,
        },
        player: {
          name: offer.leaguePlayer.player.name,
          position: offer.leaguePlayer.player.position,
          salary: isTwoWay ? 0 : offer.firstYearSalary,
          throughSeasonStartYear:
            seasons[seasons.length - 1]?.seasonStartYear ?? null,
        },
        summary: matched
          ? `${offer.years} ${offer.years === 1 ? 'year' : 'years'}, offer sheet matched.`
          : `${offer.years} ${offer.years === 1 ? 'year' : 'years'}, signed via ${signedVia}.`,
      });
    });

    const updated = await this.prisma.freeAgencyOffer.findUniqueOrThrow({
      where: { id: offerId },
      select: OFFER_SELECT,
    });
    return this.toOffer(updated);
  }

  // ------------------------------------------------------------------
  // V6 3.11 — offer sheets.
  // ------------------------------------------------------------------

  /**
   * The team holding a restricted free agent: one whose rights it holds and
   * whose qualifying offer stands. Null for anyone else.
   */
  async restrictedTeamOf(leaguePlayerId: number) {
    const lp = await this.prisma.leaguePlayer.findUnique({
      where: { id: leaguePlayerId },
      select: { status: true, teamId: true },
    });
    if (!lp || lp.status !== LeaguePlayerStatus.rightsHeld || !lp.teamId) {
      return null;
    }
    const last = await this.prisma.contract.findFirst({
      where: { leaguePlayerId, teamId: lp.teamId, isActive: true },
      orderBy: { endSeasonStartYear: 'desc' },
      select: { rfaOnExpiry: true, qualifyingOfferStatus: true },
    });
    const restricted =
      !!last &&
      (last.qualifyingOfferStatus === QualifyingOfferStatus.extended ||
        (last.qualifyingOfferStatus === null && last.rfaOnExpiry));
    return restricted ? lp.teamId : null;
  }

  /** The player signed the offer sheet: his team now has 48 hours. */
  private async startMatchWindow(leagueId: number, offer: OfferRow) {
    const now = new Date();
    const deadline = new Date(now.getTime() + MATCH_WINDOW_HOURS * 3_600_000);

    await this.prisma.$transaction(async (tx) => {
      await tx.freeAgencyOffer.update({
        where: { id: offer.id },
        data: {
          status: FreeAgencyOfferStatus.awaitingMatch,
          sheetSignedAt: now,
          matchDeadline: deadline,
          respondedAt: now,
        },
      });
      // He signed this one, so no other offer can be accepted on him.
      await tx.freeAgencyOffer.updateMany({
        where: {
          leaguePlayerId: offer.leaguePlayerId,
          status: FreeAgencyOfferStatus.pending,
          id: { not: offer.id },
        },
        data: { status: FreeAgencyOfferStatus.declined, respondedAt: now },
      });
    });

    const holders = await this.prisma.teamMember.findMany({
      where: { teamId: offer.matchTeamId!, leagueId },
      select: { userId: true },
    });
    await this.notifications.notifyMany(
      holders.map((h) => ({
        userId: h.userId,
        leagueId,
        type: NotificationType.freeAgency,
        title: 'Offer sheet to match',
        detail: `${offer.leaguePlayer.player.name} signed an offer sheet with ${offer.team.name}: ${offer.years} year${offer.years === 1 ? '' : 's'} from $${offer.firstYearSalary.toLocaleString('en-US')}. You have 48 hours to match it.`,
        link: '/my-team/contracts',
      })),
    );

    const updated = await this.prisma.freeAgencyOffer.findUniqueOrThrow({
      where: { id: offer.id },
      select: OFFER_SELECT,
    });
    return this.toOffer(updated);
  }

  /**
   * What would stop the original team matching: the hard cap. Matching puts
   * the offer sheet's first-year salary on its books in place of his hold,
   * and cap holds do not count toward a hard cap. Null when it may match.
   */
  async matchProblem(leagueId: number, offerId: number) {
    const offer = await this.findOffer(leagueId, offerId);
    if (!offer.matchTeamId) return null;
    const league = await this.leagueState(leagueId);
    const context = await this.contextFor(leagueId, offer.matchTeamId, league);
    if (!context.hardCapEnabled || context.hardCapThreshold === null) {
      return null;
    }
    const after = context.committed - context.capHolds + offer.firstYearSalary;
    return after > context.hardCapThreshold
      ? `Matching puts the team $${(after - context.hardCapThreshold).toLocaleString('en-US')} over the $${context.hardCapThreshold.toLocaleString('en-US')} hard cap.`
      : null;
  }

  /** The offer sheet waiting on a team's answer, with its cap impact. */
  async offerSheetDetail(leagueId: number, offerId: number) {
    await assertAuctionStyle(this.prisma, leagueId);
    const offer = await this.findOffer(leagueId, offerId);
    if (
      offer.status !== FreeAgencyOfferStatus.awaitingMatch ||
      !offer.matchTeamId
    ) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'This offer sheet is not waiting on a match.',
      );
    }
    const league = await this.leagueState(leagueId);
    const context = await this.contextFor(leagueId, offer.matchTeamId, league);
    const hold = await this.prisma.capHold.findFirst({
      where: {
        leaguePlayerId: offer.leaguePlayerId,
        teamId: offer.matchTeamId,
        seasonStartYear: league.seasonStartYear,
      },
      select: { amount: true },
    });
    const holdAmount = hold?.amount ?? 0;
    const terms: OfferTerms = {
      years: offer.years,
      firstYearSalary: offer.firstYearSalary,
      raisePct: offer.raisePct,
      contractType: offer.contractType,
      signedVia: offer.signedVia,
    };
    const capRoomBefore = context.salaryCap - context.committed;
    // Matching replaces his cap hold with the contract.
    const capRoomAfter = capRoomBefore + holdAmount - offer.firstYearSalary;
    return {
      offer: this.toOffer(offer),
      seasons: offerSeasons(terms, league.seasonStartYear),
      capHold: holdAmount,
      capRoomBefore,
      capRoomAfter,
      hardCapProblem: await this.matchProblem(leagueId, offerId),
    };
  }

  /** Match or Decline, from the original team's owner. */
  async respondToOfferSheet(
    leagueId: number,
    offerId: number,
    userId: number,
    match: boolean,
  ) {
    await assertAuctionStyle(this.prisma, leagueId);
    const offer = await this.findOffer(leagueId, offerId);
    if (
      offer.status !== FreeAgencyOfferStatus.awaitingMatch ||
      !offer.matchTeamId
    ) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'This offer sheet is not waiting on a match.',
      );
    }
    const holder = await this.prisma.teamMember.findFirst({
      where: { teamId: offer.matchTeamId, userId, leagueId },
      select: { id: true },
    });
    if (!holder) {
      throw new AppError(
        HttpStatus.FORBIDDEN,
        "Only the owner or co-owner of the player's team can answer an offer sheet.",
      );
    }
    if (offer.matchDeadline && offer.matchDeadline <= new Date()) {
      await this.lapseOfferSheets(leagueId);
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'The 48-hour match window has closed.',
      );
    }
    if (match) {
      const problem = await this.matchProblem(leagueId, offerId);
      if (problem) throw new AppError(HttpStatus.BAD_REQUEST, problem);
    }
    return this.accept(leagueId, offerId, {
      decision: match
        ? OfferSheetDecision.matched
        : OfferSheetDecision.declined,
    });
  }

  /**
   * V6 3.7 — Convert to Standard Contract. The team offers its own two-way
   * player a standard contract on the free agency offer form; the same rules
   * as any signing apply (cap room or an exception, the minimum and maximum,
   * a standard roster spot, the hard cap), and it takes effect at once.
   */
  async convertTwoWay(
    leagueId: number,
    teamId: number,
    leaguePlayerId: number,
    payload: SubmitOfferDto,
  ) {
    const league = await this.leagueState(leagueId);
    const lp = await this.prisma.leaguePlayer.findFirst({
      where: { id: leaguePlayerId, leagueId, teamId },
      select: {
        id: true,
        status: true,
        slotType: true,
        player: { select: { name: true, position: true } },
        contracts: {
          where: { isActive: true },
          select: { id: true, contractType: true },
        },
      },
    });
    const twoWay =
      lp?.slotType === RosterSlotType.twoWay ||
      lp?.contracts.some((c) => c.contractType === ContractType.twoWay);
    if (!lp || lp.status !== LeaguePlayerStatus.rostered || !twoWay) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'Only a two-way player on your roster can be converted.',
      );
    }

    const contractType =
      payload.contractType && payload.contractType !== ContractType.twoWay
        ? payload.contractType
        : ContractType.standard;
    const terms: OfferTerms = {
      years: payload.years,
      firstYearSalary: payload.firstYearSalary,
      raisePct: payload.raisePct ?? 0,
      contractType,
      signedVia: payload.signedVia ?? SignedVia.capSpace,
    };
    const context = await this.contextFor(leagueId, teamId, league);
    const checks = checkOffer(terms, {
      ...context,
      // He is this team's already, so availability and the free agency
      // window do not apply to converting him.
      playerIsFree: true,
      windowOpen: true,
    });
    if (terms.signedVia === SignedVia.disabledPlayerException) {
      const pick = await this.dpe.pickForSigning(leagueId, teamId, terms);
      checks.push({
        label: 'Disabled Player Exception covers it',
        pass: pick.id !== null,
        detail: pick.problem ?? undefined,
      });
    }
    const failed = checks.filter((check) => !check.pass);
    if (failed.length > 0) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        `${failed[0].label}: ${failed[0].detail ?? 'not met'}`,
      );
    }

    const seasons = offerSeasons(terms, league.seasonStartYear);
    const team = await this.prisma.team.findUniqueOrThrow({
      where: { id: teamId },
      select: { id: true, name: true, abbr: true, logo: true },
    });
    const finalYearOption = payload.finalYearOption ?? null;
    const guaranteedAmounts = partialGuarantees(
      terms,
      payload.guaranteedAmounts,
      league.seasonStartYear,
    );

    await this.prisma.$transaction(async (tx) => {
      const dpe =
        terms.signedVia === SignedVia.disabledPlayerException
          ? await this.dpe.pickForSigning(leagueId, teamId, terms, tx)
          : null;
      await tx.contract.updateMany({
        where: { leaguePlayerId, isActive: true },
        data: { isActive: false },
      });
      const signed = await tx.contract.create({
        data: {
          leagueId,
          leaguePlayerId,
          teamId,
          contractType,
          signedVia: terms.signedVia,
          source: ContractSource.signing,
          signedSeasonStartYear: league.seasonStartYear,
          startSeasonStartYear: seasons[0].seasonStartYear,
          endSeasonStartYear: seasons[seasons.length - 1].seasonStartYear,
          years: {
            create: seasons.map((season, index) => ({
              seasonStartYear: season.seasonStartYear,
              salary: season.salary,
              capHit: season.salary,
              optionType: index === seasons.length - 1 ? finalYearOption : null,
              ...guaranteeForSeason({ contractType, guaranteedAmounts }, index),
            })),
          },
        },
      });
      if (dpe?.id) {
        await this.dpe.markUsed(
          tx,
          dpe.id,
          signed.id,
          `Converted ${lp.player.name} to a standard contract`,
        );
      }
      await tx.leaguePlayer.update({
        where: { id: leaguePlayerId },
        data: { slotType: RosterSlotType.standard },
      });
      await this.news.publishPlayerMove(tx, {
        leagueId,
        type: NewsItemType.signing,
        sourceType: NewsItemSource.freeAgencyOffer,
        sourceId: signed.id,
        team: {
          teamId: team.id,
          name: team.name,
          abbr: team.abbr,
          logo: team.logo,
          capBefore: null,
          capAfter: null,
          salaryCap: null,
        },
        player: {
          name: lp.player.name,
          position: lp.player.position,
          salary: terms.firstYearSalary,
          throughSeasonStartYear: seasons[seasons.length - 1].seasonStartYear,
        },
        summary: `Converted from a two-way to a standard contract, ${terms.years} ${terms.years === 1 ? 'year' : 'years'}.`,
      });
    });

    return { converted: true, checks };
  }

  /**
   * With no answer inside 48 hours the player joins the team that made the
   * offer. Run hourly, and whenever a league's menu or offers are read.
   */
  @Cron(CronExpression.EVERY_10_MINUTES, { name: 'offer-sheet-lapse' })
  async lapseOfferSheets(leagueId?: number) {
    const due = await this.prisma.freeAgencyOffer.findMany({
      where: {
        ...(leagueId ? { leagueId } : {}),
        status: FreeAgencyOfferStatus.awaitingMatch,
        matchDeadline: { lte: new Date() },
      },
      select: { id: true, leagueId: true },
    });
    for (const row of due) {
      await this.accept(row.leagueId, row.id, {
        decision: OfferSheetDecision.lapsed,
      }).catch(() => undefined);
    }
    return { lapsed: due.length };
  }

  /**
   * Who a team can sign, and what it has to spend.
   *
   * Free agency holds two kinds of player: one nobody has a claim on, and one
   * whose former team still holds his rights. They are listed together because
   * a team shopping does not care about the difference until it bids, but the
   * list says which is which, because bidding on the second makes him a
   * restricted free agent.
   */
  async pool(leagueId: number, teamId?: number) {
    const league = await this.leagueState(leagueId);
    const service = await serviceYearsFor(this.prisma, leagueId);

    const players = await this.prisma.leaguePlayer.findMany({
      where: {
        leagueId,
        status: {
          in: [LeaguePlayerStatus.freeAgent, LeaguePlayerStatus.rightsHeld],
        },
      },
      select: {
        id: true,
        status: true,
        birdYears: true,
        teamId: true,
        team: { select: { id: true, name: true, abbr: true } },
        birdRightsTeam: { select: { id: true, name: true, abbr: true } },
        player: {
          select: {
            id: true,
            name: true,
            position: true,
            // The board draws a headshot beside every name.
            headshot: true,
            yearsOfService: true,
            yearsOfServiceEstimated: true,
            yearsOfServiceOverride: true,
            draftYear: true,
            nbaTeam: { select: { abbreviation: true } },
          },
        },
        contracts: {
          select: {
            endSeasonStartYear: true,
            years: { select: { salary: true, seasonStartYear: true } },
          },
          orderBy: { endSeasonStartYear: 'desc' },
          take: 1,
        },
        faOffers: {
          where: { status: FreeAgencyOfferStatus.pending },
          select: {
            id: true,
            teamId: true,
            years: true,
            firstYearSalary: true,
            raisePct: true,
            contractType: true,
            signedVia: true,
            rank: true,
            guaranteedAmounts: true,
            expiresAt: true,
            createdAt: true,
            team: { select: { id: true, name: true, abbr: true, color: true } },
          },
          orderBy: { firstYearSalary: 'desc' },
        },
      },
      orderBy: { player: { lastName: 'asc' } },
    });

    const team = teamId ? await this.teamState(leagueId, teamId, league) : null;

    // The same figures the player card shows, from the same service: a board
    // that worked them out for itself would drift from the card the moment
    // either changed.
    const averages = await this.playerStats.seasonAverages(
      players.map((row) => row.player.id),
      league.seasonStartYear,
    );

    return {
      seasonStartYear: league.seasonStartYear,
      windowOpen: league.windowOpen,
      window: league.window,
      freeAgencyStyle: league.freeAgencyStyle,
      team,
      players: players.map((row) => {
        const last = row.contracts[0] ?? null;
        const lastSalary =
          last?.years.find((y) => y.seasonStartYear === last.endSeasonStartYear)
            ?.salary ?? null;
        const line = averages.get(row.player.id) ?? null;

        return {
          leaguePlayerId: row.id,
          playerId: row.player.id,
          name: row.player.name,
          position: row.player.position,
          headshot: row.player.headshot,
          nbaTeam: row.player.nbaTeam?.abbreviation ?? null,
          experience: leagueYearsOfService(row.player, service),
          experienceIsEstimated: row.player.yearsOfServiceEstimated,
          experienceIsOverride: row.player.yearsOfServiceOverride,
          birdYears: row.birdYears,
          birdRights: birdRightsOf(row.birdYears),
          // Rule 9.1 — who holds them. Falls back to the team still listed
          // against him, which is the answer for a player whose rights are
          // held but who has not been given an explicit owner.
          birdRightsTeam: row.birdRightsTeam ?? row.team,
          // Null where the feed has published nothing for him this season,
          // which a board shows as a dash rather than as a zero: a man who
          // has not played is not a man averaging nothing.
          age: line?.age ?? null,
          stats: line
            ? {
                gamesPlayed: line.gamesPlayed,
                pts: line.pts,
                reb: line.reb,
                ast: line.ast,
                stl: line.stl,
                blk: line.blk,
                to: line.to,
                threes: line.threes,
                fgPct: line.fgPct,
                ftPct: line.ftPct,
              }
            : null,
          status: row.status,
          // A player whose rights are held becomes restricted the moment
          // somebody bids, which is the whole difference on this screen.
          faType: row.status === LeaguePlayerStatus.rightsHeld ? 'RFA' : 'UFA',
          rightsTeam: row.team,
          previousSalary: lastSalary,
          // §15: in a Dynamic Free Agency league nobody sees another team's live offers.
          offers: (league.freeAgencyStyle === 'dynamic'
            ? []
            : row.faOffers
          ).map((offer) => ({
            id: offer.id,
            team: offer.team,
            years: offer.years,
            firstYearSalary: offer.firstYearSalary,
            raisePct: offer.raisePct,
            contractType: offer.contractType,
            signedVia: offer.signedVia,
            rank: offer.rank,
            // The offer sheet reopens on an existing bid, so a partial
            // guarantee has to come back the way it was entered.
            guaranteedAmounts: offer.guaranteedAmounts,
            totalValue: offerTotalValue({
              years: offer.years,
              firstYearSalary: offer.firstYearSalary,
              raisePct: offer.raisePct,
              contractType: offer.contractType,
              signedVia: offer.signedVia,
            }),
            expiresAt: offer.expiresAt,
            createdAt: offer.createdAt,
            isMine: teamId ? offer.teamId === teamId : false,
          })),
        };
      }),
    };
  }

  /** What one team has to spend, for the offer sheet to budget against. */
  private async teamState(
    leagueId: number,
    teamId: number,
    league: Awaited<ReturnType<FreeAgencyService['leagueState']>>,
  ) {
    const team = await this.prisma.team.findFirst({
      where: { id: teamId, leagueId },
      select: { id: true, name: true, abbr: true, color: true, logo: true },
    });
    if (!team) return null;

    const context = await this.contextFor(leagueId, teamId, league);

    // Room under a line, signed: negative means the team is over it. A dash
    // is only ever shown for a league year nobody has entered figures for.
    const roomUnder = (line: number) =>
      context.capIsSet ? line - context.committed : null;
    // V6 — cap holds count toward cap room only, never the tax or aprons.
    const roomUnderTax = (line: number) =>
      context.capIsSet ? line - (context.committed - context.capHolds) : null;

    return {
      ...team,
      salaryCap: context.salaryCap,
      capIsSet: context.capIsSet,
      minPlayerSalary: context.minPlayerSalary,
      maxPlayerSalary: context.maxPlayerSalary,
      // Rule 10.2 — the three ceilings, so an offer sheet can apply the one
      // that belongs to this player rather than the highest of them.
      maxSalary0to6: context.maxSalary0to6,
      maxSalary7to9: context.maxSalary7to9,
      maxSalary10Plus: context.maxSalary10Plus,
      committed: context.committed,
      capSpace: roomUnder(context.salaryCap),
      luxuryTax: context.luxuryTax,
      luxuryTaxRoom: roomUnderTax(context.luxuryTax),
      firstApron: context.firstApron,
      firstApronRoom: roomUnderTax(context.firstApron),
      secondApron: context.secondApron,
      secondApronRoom: roomUnderTax(context.secondApron),
      tier: context.tier,
      tierLabel: context.tierLabel,
      exceptions: context.exceptions,
      rosterCount: context.rosterCount,
      maxRosterSize: context.maxRosterSize,
      rosterSpotsFree: Math.max(0, context.maxRosterSize - context.rosterCount),
      twoWayCount: context.twoWayCount,
      maxTwoWay: context.maxTwoWay,
      hardCapEnabled: context.hardCapEnabled,
      hardCapThreshold: context.hardCapThreshold,
    };
  }

  /**
   * Rule 10.13 — what a team can spend this season, for a waiver claim. The
   * same figures an offer is judged against, so a claim and a signing can
   * never disagree about a team's room or its exceptions.
   */
  async capContextFor(leagueId: number, teamId: number) {
    const league = await this.leagueState(leagueId);
    const context = await this.contextFor(leagueId, teamId, league);
    return { ...context, seasonStartYear: league.seasonStartYear };
  }

  private async findOffer(leagueId: number, offerId: number) {
    const offer = await this.prisma.freeAgencyOffer.findFirst({
      where: { id: offerId, leagueId },
      select: OFFER_SELECT,
    });
    if (!offer) {
      throw new AppError(HttpStatus.NOT_FOUND, 'Offer not found');
    }
    return offer;
  }

  /** The league's season, cap settings and whether free agency is open today. */
  private async leagueState(leagueId: number) {
    const league = await this.prisma.league.findFirst({
      where: { id: leagueId, isDeleted: false },
      select: {
        season: true,
        settings: {
          select: {
            salaryCap: true,
            minPlayerSalary: true,
            hardCapEnabled: true,
            hardCapThreshold: true,
            maxRosterSize: true,
            maxTwoWay: true,
            freeAgencyStyle: true,
          },
        },
      },
    });
    if (!league) {
      throw new AppError(HttpStatus.NOT_FOUND, 'League not found');
    }

    const seasonStartYear =
      parseSeasonLabel(league.season) ?? new Date().getUTCFullYear();

    const windows = await this.prisma.leagueCalendarEvent.findMany({
      where: {
        leagueId,
        season: league.season,
        phase: CalendarPhase.freeAgency,
      },
      select: { title: true, startDate: true, endDate: true },
      orderBy: { startDate: 'asc' },
    });

    const now = new Date();
    const open = windows.find(
      (event) =>
        event.startDate <= now && (event.endDate ?? event.startDate) >= now,
    );

    // Article 2 — LeagueSettings.salaryCap predates the CapYear table and is
    // 0 on every league, which is why this page said the league had no cap set.
    const effective = await this.capService.forLeague(
      leagueId,
      seasonStartYear,
    );

    return {
      season: league.season,
      seasonStartYear,
      settings: league.settings
        ? { ...league.settings, salaryCap: effective.salaryCap }
        : null,
      freeAgencyStyle: league.settings?.freeAgencyStyle ?? null,
      windowOpen: Boolean(open),
      window: open ?? windows[0] ?? null,
    };
  }

  private async contextFor(
    leagueId: number,
    teamId: number,
    league: Awaited<ReturnType<FreeAgencyService['leagueState']>>,
  ) {
    const [years, dead, holds, roster] = await Promise.all([
      this.prisma.contractYear.findMany({
        where: {
          seasonStartYear: league.seasonStartYear,
          contract: { leagueId, teamId, isActive: true },
        },
        select: { capHit: true },
      }),
      this.prisma.deadMoney.aggregate({
        where: { leagueId, teamId, seasonStartYear: league.seasonStartYear },
        _sum: { amount: true },
      }),
      this.prisma.capHold.aggregate({
        where: { leagueId, teamId, seasonStartYear: league.seasonStartYear },
        _sum: { amount: true },
      }),
      this.prisma.leaguePlayer.findMany({
        where: { leagueId, teamId, status: LeaguePlayerStatus.rostered },
        select: { slotType: true },
      }),
    ]);

    const capHolds = holds._sum.amount ?? 0;
    const committed =
      years.reduce((total, year) => total + year.capHit, 0) +
      (dead._sum.amount ?? 0) +
      capHolds;

    const effective = await this.capService.forLeague(
      leagueId,
      league.seasonStartYear,
    );

    const hardCapThreshold = league.settings?.hardCapEnabled
      ? this.thresholdFor(effective, league.settings.hardCapThreshold)
      : null;

    // Rule 3.4 — every line is read against where the team lands, which on
    // this screen is where it stands before it offers anything.
    const tier = tierFor(committed, effective, capHolds);
    // V5 — a Repeat Taxpayer over the tax line loses every MLE and the
    // Bi-Annual while it stays over.
    const history = await this.taxHistory.forTeam(
      leagueId,
      teamId,
      league.seasonStartYear,
    );
    const tools = toolsFor(tier, history.isRepeater);

    return {
      // Article 2 — the league year's own figure. `LeagueSettings.salaryCap`
      // is the column Article 2 replaced and is 0 on every league, which is
      // why this page showed a dash where the cap belonged.
      salaryCap: effective.salaryCap,
      capIsSet: effective.isSet,
      luxuryTax: effective.luxuryTax,
      firstApron: effective.firstApron,
      secondApron: effective.secondApron,
      tier,
      tierLabel: TIER_LABEL[tier],
      // Article 6 — what this payroll may still sign with, and for how much.
      // Nothing is deducted for an exception already spent this year: the
      // ledger for that is Article 9, which is not built.
      exceptions: [
        {
          key: 'nonTaxpayerMle',
          label: 'Non-Taxpayer MLE',
          amount: effective.nonTaxpayerMle,
          available: tools.canUseNonTaxpayerMle,
        },
        {
          key: 'taxpayerMle',
          label: 'Taxpayer MLE',
          amount: effective.taxpayerMle,
          available: tools.canUseTaxpayerMle,
        },
        {
          key: 'biAnnual',
          label: 'Bi-Annual Exception',
          amount: effective.biAnnualException,
          available: tools.canUseBiAnnual,
        },
        {
          key: 'roomException',
          label: 'Room Exception',
          amount: effective.roomException,
          available: tools.canUseRoomException,
        },
      ],
      minPlayerSalary: league.settings?.minPlayerSalary ?? 0,
      // Rule 10.2 — the maximum depends on years of service. Until a
      // signing knows whose it is, the screen budgets against the highest of
      // the three; the offer check uses the player's own.
      maxPlayerSalary: effective.maxSalary10Plus,
      maxSalary0to6: effective.maxSalary0to6,
      maxSalary7to9: effective.maxSalary7to9,
      maxSalary10Plus: effective.maxSalary10Plus,
      hardCapEnabled: league.settings?.hardCapEnabled ?? false,
      hardCapThreshold,
      committed,
      capHolds,
      rosterCount: roster.filter(
        (row) => row.slotType === RosterSlotType.standard,
      ).length,
      maxRosterSize: league.settings?.maxRosterSize ?? 15,
      twoWayCount: roster.filter(
        (row) => row.slotType === RosterSlotType.twoWay,
      ).length,
      maxTwoWay: league.settings?.maxTwoWay ?? 0,
      windowOpen: league.windowOpen,
    };
  }

  /**
   * Which threshold a league's hard cap setting points at.
   *
   * Reads the entered figures rather than a multiplier: Article 2 says the
   * aprons are entered each league year, not derived.
   */
  private thresholdFor(
    cap: Awaited<ReturnType<CapService['forLeague']>>,
    threshold: string | null | undefined,
  ) {
    if (!threshold || threshold === 'none' || !cap.isSet) return null;
    if (threshold === 'luxuryTax') return cap.luxuryTax;
    if (threshold === 'firstApron') return cap.firstApron;
    if (threshold === 'secondApron') return cap.secondApron;
    return null;
  }

  private toOffer(
    row: OfferRow,
    competingOffers = 0,
    /** His season line, where the caller has fetched one. */
    line: SeasonAverage | null = null,
  ) {
    const terms: OfferTerms = {
      years: row.years,
      firstYearSalary: row.firstYearSalary,
      raisePct: row.raisePct,
      contractType: row.contractType,
      signedVia: row.signedVia,
    };
    const checks = (row.checks as unknown as OfferCheck[]) ?? [];

    return {
      id: row.id,
      status: row.status,
      years: row.years,
      firstYearSalary: row.firstYearSalary,
      raisePct: row.raisePct,
      contractType: row.contractType,
      signedVia: row.signedVia,
      rank: row.rank,
      // V6 3.11 — an offer sheet and its match window.
      isOfferSheet: row.isOfferSheet,
      matchTeamId: row.matchTeamId,
      sheetSignedAt: row.sheetSignedAt,
      matchDeadline: row.matchDeadline,
      matchDecision: row.matchDecision,
      totalValue: offerTotalValue(terms),
      // The per-season figures the offer works out to, so the screen never has
      // to repeat the raise arithmetic and get a different answer.
      schedule: offerSeasons(terms, 0).map((season, index) => ({
        yearIndex: index,
        salary: season.salary,
      })),
      // Empty unless the offer is partially guaranteed, so the modal can show
      // back exactly what was named rather than guessing at it.
      finalYearOption: row.finalYearOption,
      guaranteedAmounts: row.guaranteedAmounts,
      checks,
      isLegal: offerIsLegal(checks),
      competingOffers,
      expiresAt: row.expiresAt,
      respondedAt: row.respondedAt,
      createdAt: row.createdAt,
      team: row.team,
      offeredBy: row.offeredBy,
      player: {
        leaguePlayerId: row.leaguePlayer.id,
        id: row.leaguePlayer.player.id,
        name: row.leaguePlayer.player.name,
        position: row.leaguePlayer.player.position,
        headshot: row.leaguePlayer.player.headshot,
        birdYears: row.leaguePlayer.birdYears,
        status: row.leaguePlayer.status,
        currentTeam: row.leaguePlayer.team,
        // The card carries the same line the board shows, so an owner can
        // judge an offer without leaving the page he made it on.
        age: line?.age ?? null,
        stats: line
          ? {
              gamesPlayed: line.gamesPlayed,
              pts: line.pts,
              reb: line.reb,
              ast: line.ast,
              stl: line.stl,
              blk: line.blk,
              to: line.to,
              threes: line.threes,
              fgPct: line.fgPct,
              ftPct: line.ftPct,
            }
          : null,
      },
    };
  }
}
