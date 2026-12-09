import { HttpStatus, Injectable, OnModuleInit } from '@nestjs/common';
import {
  ContractType,
  DfaFunding,
  DfaOfferKind,
  DfaOfferStatus,
  DfaProfileStatus,
  DfaReply,
  DfaWithdrawnBy,
  FreeAgencyStyle,
  HardCapTrigger,
  LeaguePlayerStatus,
  Prisma,
  TradeAssetKind,
} from '@prisma/client';
import { AppError } from '../../common/errors/appError';
import { PrismaService } from '../../prisma/prisma.service';
import { HardCapService } from '../cap/hard-cap.service';
import { TradeAssetDto } from '../trade/dto/propose-trade.dto';
import { TradeHooks, type TradeAssetLike } from '../trade/trade.hooks';
import { TradeService } from '../trade/trade.service';
import {
  AGREED_STATUSES,
  DfaContextService,
  HOUR,
  LIVE_STATUSES,
  TeamPosition,
} from './dfa-context.service';
import { DfaNotifyService } from './dfa-notify.service';
import {
  DfaOffersService,
  FUNDING_LABEL,
  type OfferInput,
} from './dfa-offers.service';
import { DfaSigningService } from './dfa-signing.service';
import { replyDelayHours } from './engine/agent';
import { checkFunding } from './engine/funding';
import { offerLimit, WITHDRAW_COOLDOWN_HOURS } from './engine/negotiation';
import { money } from './engine/salary';

const LIVE_SNT: DfaOfferStatus[] = [
  DfaOfferStatus.awaitingApproval,
  DfaOfferStatus.sent,
  DfaOfferStatus.countered,
  DfaOfferStatus.final,
  DfaOfferStatus.agreed,
];

/**
 * §10 sign-and-trades and §13 trades during free agency.
 */
@Injectable()
export class DfaTradesService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ctx: DfaContextService,
    private readonly offers: DfaOffersService,
    private readonly signing: DfaSigningService,
    private readonly notify: DfaNotifyService,
    private readonly trades: TradeService,
    private readonly hooks: TradeHooks,
    private readonly hardCaps: HardCapService,
  ) {}

  onModuleInit() {
    this.hooks.dfa = {
      playerBlockedReason: (leagueId, lpId, fromTeamId, tradeId) =>
        this.playerBlockedReason(leagueId, lpId, fromTeamId, tradeId),
      assertNoConflicts: (leagueId, assets, teamIds) =>
        this.assertNoConflicts(leagueId, assets, teamIds),
      onAllAccepted: (leagueId, tradeId) => this.onApproved(leagueId, tradeId),
      onClosed: (leagueId, tradeId, how) =>
        this.onTradeClosed(leagueId, tradeId, how),
    };
  }

  private async isDynamic(leagueId: number) {
    const s = await this.prisma.leagueSettings.findUnique({
      where: { leagueId },
      select: { freeAgencyStyle: true },
    });
    return (
      (s?.freeAgencyStyle ?? FreeAgencyStyle.dynamic) ===
      FreeAgencyStyle.dynamic
    );
  }

  // -------------------------------------------------------------------------
  // §13 Not tradeable
  // -------------------------------------------------------------------------

  async playerBlockedReason(
    leagueId: number,
    leaguePlayerId: number,
    _fromTeamId: number,
    tradeId: number | null,
  ) {
    const lp = await this.prisma.leaguePlayer.findUnique({
      where: { id: leaguePlayerId },
      select: { status: true },
    });
    if (
      lp &&
      (lp.status === LeaguePlayerStatus.freeAgent ||
        lp.status === LeaguePlayerStatus.rightsHeld)
    ) {
      return 'Free agents, a team’s own free agent rights and agreed-but-unsigned players can’t be traded.';
    }
    // Players in a live sign-and-trade package are locked from other trades.
    const locked = await this.prisma.tradeAsset.findFirst({
      where: {
        leaguePlayerId,
        trade: { leagueId, ...(tradeId ? { id: { not: tradeId } } : {}) },
      },
      select: { tradeId: true },
    });
    if (locked) {
      const live = await this.prisma.dfaOffer.findFirst({
        where: {
          sntTradeId: locked.tradeId,
          isSignAndTrade: true,
          status: { in: LIVE_SNT },
        },
        select: { id: true },
      });
      if (live)
        return 'He is in a pending sign-and-trade package and is locked from other trades until it ends.';
    }
    return null;
  }

  // -------------------------------------------------------------------------
  // §13 Conflicts with live offers, and agreed deals
  // -------------------------------------------------------------------------

  /** A team's position as it would be after the trade (this season). */
  afterTrade(
    p: TeamPosition,
    assets: TradeAssetLike[],
    teamId: number,
    apronRules = true,
  ): TeamPosition {
    const players = assets.filter((a) => a.kind === TradeAssetKind.player);
    const incoming = players
      .filter((a) => a.toTeamId === teamId)
      .reduce((s, a) => s + a.salary, 0);
    const outgoingList = players.filter((a) => a.fromTeamId === teamId);
    const outgoing = outgoingList.reduce((s, a) => s + a.salary, 0);
    const delta = incoming - outgoing;
    const rosterDelta =
      players.filter((a) => a.toTeamId === teamId).length - outgoingList.length;
    let hardCap = p.hardCap;
    if (apronRules) {
      const trig: number[] = [];
      if (incoming > outgoing) trig.push(p.cap.firstApron);
      if (outgoingList.length > 1) trig.push(p.cap.secondApron);
      if (trig.length) {
        const amount = Math.min(...trig, p.hardCap?.amount ?? Infinity);
        hardCap = {
          apron: amount === p.cap.firstApron ? 'firstApron' : 'secondApron',
          amount,
        };
      }
    }
    const payroll = p.payroll + delta;
    return {
      ...p,
      payroll,
      taxPayroll: p.taxPayroll + delta,
      committed: p.committed + delta,
      contractsAndDead: p.contractsAndDead + delta,
      capRoom: Math.max(0, p.cap.salaryCap - payroll),
      rosterCount: p.rosterCount + rosterDelta,
      hardCap,
    };
  }

  async conflicts(leagueId: number, assets: TradeAssetLike[], teamId: number) {
    const clock = await this.ctx.clock(leagueId);
    const before = await this.ctx.teamPosition(
      leagueId,
      teamId,
      clock.seasonStartYear,
    );
    const after = this.afterTrade(before, assets, teamId);
    const holds = await this.offers.holdsFor(leagueId, teamId);
    const live = await this.prisma.dfaOffer.findMany({
      where: {
        leagueId,
        teamId,
        status: { in: LIVE_STATUSES },
        kind: { not: DfaOfferKind.extension },
        isSignAndTrade: false,
      },
      include: {
        leaguePlayer: { select: { player: { select: { name: true } } } },
      },
    });
    const fp = this.offers.fundingPosition(after);
    const fpBefore = this.offers.fundingPosition(before);
    const conflicts: {
      offerId: number;
      player: string;
      reason: string;
      groupId: number | null;
    }[] = [];
    for (const o of live) {
      const hold = holds.find((h) => h.offerId === o.id)!;
      const was = checkFunding({
        position: fpBefore,
        holds,
        offer: hold,
        replacing: o.id,
      });
      const now = checkFunding({
        position: fp,
        holds,
        offer: hold,
        replacing: o.id,
      });
      if (
        now.problems.length > 0 &&
        now.problems.length > was.problems.length
      ) {
        conflicts.push({
          offerId: o.id,
          player: o.leaguePlayer.player.name,
          reason: now.problems[0],
          groupId: o.groupId,
        });
      }
    }
    const agreed = await this.prisma.dfaOffer.findMany({
      where: {
        leagueId,
        teamId,
        status: { in: AGREED_STATUSES },
        kind: { not: DfaOfferKind.extension },
      },
      include: {
        leaguePlayer: { select: { player: { select: { name: true } } } },
      },
    });
    const blocking: { offerId: number; player: string; reason: string }[] = [];
    for (const a of agreed) {
      const was = this.signing.signProblem(a, before);
      const now = this.signing.signProblem(a, after);
      if (now && !was)
        blocking.push({
          offerId: a.id,
          player: a.leaguePlayer.player.name,
          reason: now,
        });
    }
    return { teamId, conflicts, blocking };
  }

  async assertNoConflicts(
    leagueId: number,
    assets: TradeAssetLike[],
    teamIds: number[],
  ) {
    if (!(await this.isDynamic(leagueId))) return;
    for (const teamId of teamIds) {
      const r = await this.conflicts(leagueId, assets, teamId);
      if (r.blocking.length > 0) {
        const team = await this.prisma.team.findUnique({
          where: { id: teamId },
          select: { name: true },
        });
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          `${team?.name ?? 'A team'}: this trade would make the agreed deal with ${r.blocking[0].player} impossible to sign (${r.blocking[0].reason}).`,
        );
      }
      if (r.conflicts.length > 0) {
        const team = await this.prisma.team.findUnique({
          where: { id: teamId },
          select: { name: true },
        });
        throw new AppError(
          HttpStatus.CONFLICT,
          `${team?.name ?? 'A team'}: this trade would break ${r.conflicts.length} live free agency offer(s) (${r.conflicts.map((c) => `${c.player}: ${c.reason}`).join('; ')}). Choose which offers to withdraw (no penalty) in the conflict panel, then try again.`,
        );
      }
    }
  }

  /** The trade screen's conflict panel: what this team would have to withdraw. */
  async conflictPanel(
    leagueId: number,
    teamId: number,
    userId: number,
    assets: TradeAssetDto[],
    tradeId?: number,
  ) {
    await this.offers.assertTeamMember(leagueId, teamId, userId);
    if (!(await this.isDynamic(leagueId)))
      return { teamId, conflicts: [], blocking: [] };
    let resolved: TradeAssetLike[];
    if (tradeId) {
      resolved = (await this.prisma.tradeAsset.findMany({
        where: { tradeId, trade: { leagueId } },
        select: {
          kind: true,
          fromTeamId: true,
          toTeamId: true,
          leaguePlayerId: true,
          salary: true,
        },
      })) as TradeAssetLike[];
    } else {
      const year = await this.ctx.leagueYear(leagueId);
      resolved = [];
      for (const a of assets) {
        let salary = 0;
        if (a.kind === TradeAssetKind.player && a.leaguePlayerId) {
          const y = await this.prisma.contractYear.findFirst({
            where: {
              seasonStartYear: year,
              contract: { leaguePlayerId: a.leaguePlayerId, isActive: true },
            },
            select: { capHit: true },
          });
          salary = y?.capHit ?? 0;
        }
        resolved.push({
          kind: a.kind,
          fromTeamId: a.fromTeamId,
          toTeamId: a.toTeamId,
          leaguePlayerId: a.leaguePlayerId ?? null,
          salary,
        });
      }
    }
    return this.conflicts(leagueId, resolved, teamId);
  }

  /** Withdraws the offers the owner picked in the conflict panel (no penalty). */
  async resolveConflicts(
    leagueId: number,
    teamId: number,
    userId: number,
    offerIds: number[],
  ) {
    await this.offers.assertTeamMember(leagueId, teamId, userId);
    const mine = await this.prisma.dfaOffer.findMany({
      where: {
        id: { in: offerIds },
        leagueId,
        teamId,
        status: { in: LIVE_STATUSES },
      },
      select: { id: true },
    });
    await this.prisma.$transaction(async (tx) => {
      await this.offers.systemWithdraw(
        tx,
        mine.map((m) => m.id),
        'Withdrawn to make room for a trade (no penalty).',
      );
    });
    return { withdrawn: mine.length };
  }

  // -------------------------------------------------------------------------
  // §10 Sign-and-trades
  // -------------------------------------------------------------------------

  async propose(
    leagueId: number,
    teamId: number,
    userId: number,
    input: { offer: OfferInput; package: TradeAssetDto[] },
    now = new Date(),
  ) {
    await this.offers.assertTeamMember(leagueId, teamId, userId);
    const s = await this.offers.situation(
      leagueId,
      teamId,
      input.offer.leaguePlayerId,
      now,
    );
    if (s.clock.paused)
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'Free agency is paused by the commissioner.',
      );
    if (s.mode === 'inSeason')
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'No sign-and-trades after the regular season starts.',
      );
    if (s.kind !== DfaOfferKind.freeAgency)
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'Sign-and-trades open with the moratorium.',
      );
    const rightsTeamId = s.profile.homeTeamId;
    if (
      !rightsTeamId ||
      s.isHome ||
      s.facts.status !== LeaguePlayerStatus.rightsHeld
    ) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'A sign-and-trade needs another team that holds his rights.',
      );
    }
    if (s.profile.status !== DfaProfileStatus.onMarket)
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'He has already agreed to terms.',
      );
    if (s.profile.barredTeamIds.includes(teamId))
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'Your team is barred from him for the rest of this free agency.',
      );
    if (s.existing && LIVE_STATUSES.includes(s.existing.status)) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'You already have a live offer for him. Withdraw it first to send a sign-and-trade.',
      );
    }
    if (s.existing?.cooldownUntil && s.existing.cooldownUntil > now) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'You withdrew an offer to him in the last 24 hours.',
      );
    }
    const limit = offerLimit({
      mode: s.mode,
      minimumTrack: s.profile.minimumTrack,
    });
    if ((s.existing?.offersUsed ?? 0) >= limit)
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        `You have used all ${limit} offers for him.`,
      );
    const pending = await this.prisma.dfaOffer.count({
      where: {
        leagueId,
        teamId,
        isSignAndTrade: true,
        status: { in: LIVE_SNT.filter((x) => x !== DfaOfferStatus.agreed) },
      },
    });
    if (pending > 0)
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'One pending sign-and-trade per team at a time.',
      );

    const offer: OfferInput = {
      ...input.offer,
      funding: DfaFunding.signAndTrade,
      contractType: ContractType.standard,
      groupId: null,
      newGroup: null,
    };
    const { problems } = await this.offers.check(s, offer);
    // Team B must finish under the first apron.
    const out = await this.packageSalary(
      leagueId,
      s.clock.seasonStartYear,
      input.package,
      teamId,
    );
    const after = s.position.taxPayroll + (offer.salaries[0] ?? 0) - out;
    if (after > s.position.cap.firstApron) {
      problems.push(
        `Your team must finish under the first apron (${money(s.position.cap.firstApron)}); this would leave it ${money(after - s.position.cap.firstApron)} over.`,
      );
    }
    if (problems.length)
      throw new AppError(HttpStatus.BAD_REQUEST, problems.join(' '));

    const value = this.offers.score(
      s,
      {
        teamId,
        salaries: offer.salaries,
        twoWay: false,
        playerOption: !!offer.playerOption,
        teamOption: !!offer.teamOption,
        contractType: ContractType.standard,
      },
      s.tier,
      !!s.existing?.burnedBridge ||
        s.existing?.withdrawnBy === DfaWithdrawnBy.team,
    );
    const total = offer.salaries.reduce((a, b) => a + b, 0);
    const trade = await this.trades.proposeSignAndTrade(leagueId, userId, {
      leaguePlayerId: offer.leaguePlayerId,
      rightsTeamId,
      teamId,
      year1: offer.salaries[0] ?? 0,
      package: input.package,
      message: `SIGN-AND-TRADE: ${s.facts.name}, ${offer.salaries.length} years, ${money(total)} (Year 1 ${money(offer.salaries[0] ?? 0)}${offer.playerOption ? ', player option' : offer.teamOption ? ', team option' : ''}). Accepting sends the contract to the player; the trade goes through only if he picks it.`,
    });
    const data = {
      status: DfaOfferStatus.awaitingApproval,
      funding: DfaFunding.signAndTrade,
      contractType: ContractType.standard,
      salaries: offer.salaries,
      shape: 'custom',
      changePct: offer.changePct ?? 0,
      playerOption: !!offer.playerOption,
      teamOption: !!offer.teamOption,
      guarantees: offer.salaries.map(() => 'full'),
      guaranteedAmounts: [],
      twoWay: false,
      value: value.value,
      aav: Math.round(value.aav),
      adjustments: value.adjustments as unknown as Prisma.InputJsonValue,
      burnedBridge:
        s.existing?.burnedBridge ||
        s.existing?.withdrawnBy === DfaWithdrawnBy.team ||
        false,
      isSignAndTrade: true,
      sntTradeId: trade.tradeId,
      sntRightsTeamId: rightsTeamId,
      sntApprovedAt: null,
      sentAt: now,
      replyDueAt: null,
      reply: null,
      repliedAt: null,
      message: null,
      withdrawnAt: null,
      withdrawnBy: null,
      closedReason: null,
      groupId: null,
      profileId: s.profile.id,
      createdById: userId,
    };
    const row = await this.prisma.$transaction(async (tx) => {
      const saved = s.existing
        ? await tx.dfaOffer.update({
            where: { id: s.existing.id },
            data: { ...data, offersUsed: s.existing.offersUsed + 1 },
          })
        : await tx.dfaOffer.create({
            data: {
              ...data,
              leagueId,
              leaguePlayerId: offer.leaguePlayerId,
              teamId,
              kind: DfaOfferKind.freeAgency,
              seasonStartYear: s.clock.seasonStartYear,
              offersUsed: 1,
            },
          });
      await this.offers.logRevision(
        tx,
        saved.id,
        'sign-and-trade sent to the rights team',
        saved.status,
        saved,
      );
      return saved;
    });
    await this.notify.teams(
      leagueId,
      [rightsTeamId],
      `Sign-and-trade request: ${s.facts.name}`,
      `A team wants to sign-and-trade ${s.facts.name} (${offer.salaries.length} years, ${money(total)}). Review the package on the trade screen; nothing reaches the player unless you accept.`,
      '/my-team/trade-center',
    );
    return {
      offer: this.offers.ownView(row),
      tradeId: trade.tradeId,
      tradeLegal: trade.legal,
    };
  }

  async packageSalary(
    leagueId: number,
    year: number,
    pkg: TradeAssetDto[],
    teamId: number,
  ) {
    let sum = 0;
    for (const a of pkg) {
      if (
        a.kind !== TradeAssetKind.player ||
        !a.leaguePlayerId ||
        a.fromTeamId !== teamId
      )
        continue;
      const y = await this.prisma.contractYear.findFirst({
        where: {
          seasonStartYear: year,
          contract: { leaguePlayerId: a.leaguePlayerId, isActive: true },
        },
        select: { capHit: true },
      });
      sum += y?.capHit ?? 0;
    }
    return sum;
  }

  /** Team A accepted the package: the contract goes to the player (step 5). */
  async onApproved(leagueId: number, tradeId: number) {
    const offer = await this.prisma.dfaOffer.findFirst({
      where: { leagueId, sntTradeId: tradeId, isSignAndTrade: true },
      include: {
        profile: true,
        leaguePlayer: { select: { player: { select: { name: true } } } },
      },
    });
    if (!offer) return false;
    if (offer.status !== DfaOfferStatus.awaitingApproval) return true;
    const now = new Date();
    const seed = offer.profile?.seed ?? 'snt';
    const due = new Date(
      now.getTime() +
        replyDelayHours(seed, `snt:${offer.id}:${offer.offersUsed}`) * HOUR,
    );
    await this.prisma.$transaction(async (tx) => {
      await tx.trade.update({
        where: { id: tradeId },
        data: { status: 'accepted' },
      });
      const row = await tx.dfaOffer.update({
        where: { id: offer.id },
        data: {
          status: DfaOfferStatus.sent,
          sntApprovedAt: now,
          replyDueAt: due,
          reply: null,
          repliedAt: null,
        },
      });
      await this.offers.logRevision(
        tx,
        row.id,
        'approved by the rights team; sent to the player',
        row.status,
        row,
      );
    });
    await this.notify.teams(
      leagueId,
      [offer.teamId],
      `Sign-and-trade approved: ${offer.leaguePlayer.player.name}`,
      'The team holding his rights accepted your package. Your offer is now with the player.',
    );
    return true;
  }

  async onTradeClosed(
    leagueId: number,
    tradeId: number,
    how: 'declined' | 'withdrawn',
  ) {
    const offer = await this.prisma.dfaOffer.findFirst({
      where: {
        leagueId,
        sntTradeId: tradeId,
        isSignAndTrade: true,
        status: { in: LIVE_SNT.filter((s) => s !== DfaOfferStatus.agreed) },
      },
    });
    if (!offer) return;
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      const row = await tx.dfaOffer.update({
        where: { id: offer.id },
        data:
          how === 'declined'
            ? // Rejected by Team A: counts as one of Team B's 3 offers.
              {
                status: DfaOfferStatus.rejected,
                closedReason: 'The rights team declined the package.',
                replyDueAt: null,
              }
            : {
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
      await this.offers.logRevision(
        tx,
        row.id,
        how === 'declined' ? 'rejected by the rights team' : 'withdrawn',
        row.status,
        row,
      );
    });
    await this.notify.teams(
      leagueId,
      [offer.teamId],
      'Sign-and-trade closed',
      how === 'declined'
        ? 'The team holding his rights declined your sign-and-trade package.'
        : 'Your sign-and-trade was withdrawn.',
    );
  }

  /** Team A pulls its approval before he decides: no penalty to Team B (step 7). */
  async pullApproval(
    leagueId: number,
    rightsTeamId: number,
    userId: number,
    offerId: number,
  ) {
    await this.offers.assertTeamMember(leagueId, rightsTeamId, userId);
    const offer = await this.prisma.dfaOffer.findFirst({
      where: {
        id: offerId,
        leagueId,
        sntRightsTeamId: rightsTeamId,
        isSignAndTrade: true,
        status: {
          in: [
            DfaOfferStatus.sent,
            DfaOfferStatus.countered,
            DfaOfferStatus.final,
          ],
        },
      },
      include: {
        leaguePlayer: { select: { player: { select: { name: true } } } },
      },
    });
    if (!offer)
      throw new AppError(
        HttpStatus.NOT_FOUND,
        'No approved sign-and-trade to pull.',
      );
    await this.prisma.$transaction(async (tx) => {
      const row = await tx.dfaOffer.update({
        where: { id: offer.id },
        data: {
          status: DfaOfferStatus.withdrawn,
          withdrawnAt: new Date(),
          withdrawnBy: DfaWithdrawnBy.rightsTeam,
          closedReason: 'The rights team pulled its approval (no penalty).',
          offersUsed: Math.max(0, offer.offersUsed - 1),
          replyDueAt: null,
        },
      });
      await this.offers.logRevision(
        tx,
        row.id,
        'approval pulled by the rights team',
        row.status,
        row,
      );
    });
    if (offer.sntTradeId) await this.trades.closeSignAndTrade(offer.sntTradeId);
    await this.notify.teams(
      leagueId,
      [offer.teamId],
      `Sign-and-trade pulled: ${offer.leaguePlayer.player.name}`,
      'The team holding his rights pulled its approval. The offer ended with no penalty to your team.',
    );
    return { pulled: true };
  }

  /** Team B revises after a counter: salary matching is checked again (step 6). */
  async revise(
    leagueId: number,
    teamId: number,
    userId: number,
    offerId: number,
    offer: OfferInput,
    now = new Date(),
  ) {
    await this.offers.assertTeamMember(leagueId, teamId, userId);
    const row = await this.prisma.dfaOffer.findFirst({
      where: {
        id: offerId,
        leagueId,
        teamId,
        isSignAndTrade: true,
        status: { in: [DfaOfferStatus.sent, DfaOfferStatus.countered] },
      },
    });
    if (!row || !row.sntTradeId || !row.sntRightsTeamId)
      throw new AppError(
        HttpStatus.NOT_FOUND,
        'No live sign-and-trade to revise.',
      );
    const s = await this.offers.situation(
      leagueId,
      teamId,
      row.leaguePlayerId,
      now,
    );
    if (this.offers.lockedFor(s))
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'He is nearing a decision: offers are locked.',
      );
    const limit = offerLimit({
      mode: s.mode,
      minimumTrack: s.profile.minimumTrack,
    });
    if (row.offersUsed >= limit)
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        `You have used all ${limit} offers for him.`,
      );
    const input: OfferInput = {
      ...offer,
      leaguePlayerId: row.leaguePlayerId,
      funding: DfaFunding.signAndTrade,
      contractType: ContractType.standard,
      groupId: null,
      newGroup: null,
    };
    const { problems } = await this.offers.check(s, input);
    if (problems.length)
      throw new AppError(HttpStatus.BAD_REQUEST, problems.join(' '));
    const value = this.offers.score(
      s,
      {
        teamId,
        salaries: input.salaries,
        twoWay: false,
        playerOption: !!input.playerOption,
        teamOption: !!input.teamOption,
        contractType: ContractType.standard,
      },
      s.tier,
      row.burnedBridge,
    );
    const judged = await this.trades.rejudgeSignAndTrade(
      leagueId,
      row.sntTradeId,
      row.leaguePlayerId,
      input.salaries[0] ?? 0,
    );
    const due = new Date(
      now.getTime() +
        replyDelayHours(s.profile.seed, `snt:${row.id}:${row.offersUsed + 1}`) *
          HOUR,
    );
    const updated = await this.prisma.$transaction(async (tx) => {
      const saved = await tx.dfaOffer.update({
        where: { id: row.id },
        data: {
          salaries: input.salaries,
          playerOption: !!input.playerOption,
          teamOption: !!input.teamOption,
          value: value.value,
          aav: Math.round(value.aav),
          adjustments: value.adjustments as unknown as Prisma.InputJsonValue,
          offersUsed: row.offersUsed + 1,
          sentAt: now,
          reply: null,
          repliedAt: null,
          counterAsk: null,
          message: null,
          ...(judged.legal
            ? { status: DfaOfferStatus.sent, replyDueAt: due }
            : {
                status: DfaOfferStatus.awaitingApproval,
                replyDueAt: null,
                sntApprovedAt: null,
              }),
        },
      });
      await this.offers.logRevision(
        tx,
        saved.id,
        judged.legal
          ? 'revised (salary matching still works)'
          : 'revised: back to the rights team (salary matching changed)',
        saved.status,
        saved,
      );
      return saved;
    });
    if (!judged.legal) {
      await this.trades.reopenSignAndTrade(row.sntTradeId, row.sntRightsTeamId);
      await this.notify.teams(
        leagueId,
        [row.sntRightsTeamId],
        'Sign-and-trade revised',
        'The revised contract no longer matches the package: the teams need to rework it. Review it on the trade screen.',
        '/my-team/trade-center',
      );
    }
    return this.offers.ownView(updated);
  }

  /** He picked it: Team A signs him and the trade executes (step 8). */
  async complete(
    leagueId: number,
    teamId: number,
    userId: number | null,
    offerId: number,
    now = new Date(),
  ) {
    if (userId !== null)
      await this.offers.assertTeamMember(leagueId, teamId, userId);
    const clock = await this.ctx.requireDynamic(leagueId, now);
    const offer = await this.prisma.dfaOffer.findFirst({
      where: {
        id: offerId,
        leagueId,
        teamId,
        isSignAndTrade: true,
        status: DfaOfferStatus.agreed,
      },
      include: {
        team: { select: { id: true, name: true, abbr: true, logo: true } },
        leaguePlayer: {
          select: { player: { select: { name: true, position: true } } },
        },
      },
    });
    if (!offer || !offer.sntTradeId || !offer.sntRightsTeamId)
      throw new AppError(
        HttpStatus.NOT_FOUND,
        'No agreed sign-and-trade to complete.',
      );
    const rightsTeamId = offer.sntRightsTeamId;
    const contractId = await this.prisma.$transaction((tx) =>
      this.signing.createContract(tx, clock, offer, rightsTeamId, now),
    );
    try {
      await this.trades.processSignAndTrade(leagueId, offer.sntTradeId);
    } catch (error) {
      // Undo Team A's signing: the trade didn't go through.
      await this.prisma.$transaction(async (tx) => {
        await tx.contractYear.deleteMany({ where: { contractId } });
        await tx.contract.delete({ where: { id: contractId } });
        await tx.leaguePlayer.update({
          where: { id: offer.leaguePlayerId },
          data: {
            status: LeaguePlayerStatus.rightsHeld,
            teamId: rightsTeamId,
            tradeBlockedUntil: null,
            tradeBlockReason: null,
          },
        });
      });
      throw error;
    }
    await this.prisma.$transaction(async (tx) => {
      const row = await tx.dfaOffer.update({
        where: { id: offer.id },
        data: {
          status: DfaOfferStatus.signedAndTraded,
          signedAt: now,
          contractId,
          reply: DfaReply.agreed,
        },
      });
      await this.offers.logRevision(
        tx,
        row.id,
        'signed and traded',
        row.status,
        row,
      );
      if (offer.profileId)
        await tx.dfaProfile.update({
          where: { id: offer.profileId },
          data: { status: DfaProfileStatus.signed },
        });
    });
    const cap = await this.ctx.capFor(leagueId, clock.seasonStartYear);
    await this.hardCaps.apply({
      leagueId,
      teamId,
      seasonStartYear: clock.seasonStartYear,
      trigger: HardCapTrigger.signAndTradeAcquisition,
      cap,
      sourceTradeId: offer.sntTradeId,
      note: 'Dynamic Free Agency sign-and-trade (received).',
    });
    const tookBack = await this.prisma.tradeAsset.count({
      where: {
        tradeId: offer.sntTradeId,
        toTeamId: rightsTeamId,
        kind: TradeAssetKind.player,
        salary: { gt: 0 },
      },
    });
    if (tookBack > 0) {
      await this.hardCaps.apply({
        leagueId,
        teamId: rightsTeamId,
        seasonStartYear: clock.seasonStartYear,
        trigger: HardCapTrigger.signAndTradeSendOut,
        cap,
        sourceTradeId: offer.sntTradeId,
        note: 'Dynamic Free Agency sign-and-trade (sent out, took back salary).',
      });
    }
    await this.notify.teams(
      leagueId,
      [teamId, rightsTeamId],
      `Sign-and-trade complete: ${offer.leaguePlayer.player.name}`,
      `${offer.leaguePlayer.player.name} was signed and traded to ${offer.team.name}.`,
    );
    return { signedAndTraded: true, contractId };
  }

  /** Day 7 for agreed sign-and-trades: complete it if legal, else void. */
  async runDeadlines(leagueId: number, now = new Date()) {
    const due = await this.prisma.dfaOffer.findMany({
      where: {
        leagueId,
        isSignAndTrade: true,
        status: DfaOfferStatus.agreed,
        confirmDeadline: { lte: now },
      },
      include: {
        team: { select: { id: true, name: true, abbr: true, logo: true } },
        leaguePlayer: {
          select: {
            id: true,
            status: true,
            teamId: true,
            player: { select: { name: true, position: true } },
          },
        },
        profile: true,
      },
    });
    for (const o of due) {
      try {
        await this.complete(leagueId, o.teamId, null, o.id, now);
      } catch (error) {
        await this.signing.voidDeal(o, (error as Error).message);
        if (o.sntTradeId) await this.trades.closeSignAndTrade(o.sntTradeId);
      }
    }
  }

  /** Sign-and-trade requests waiting on this team (Team A), for its screen. */
  async requestsFor(leagueId: number, teamId: number) {
    const rows = await this.prisma.dfaOffer.findMany({
      where: {
        leagueId,
        sntRightsTeamId: teamId,
        isSignAndTrade: true,
        status: { in: LIVE_SNT },
      },
      include: {
        team: { select: { name: true } },
        leaguePlayer: { select: { player: { select: { name: true } } } },
      },
    });
    return rows.map((r) => ({
      offerId: r.id,
      tradeId: r.sntTradeId,
      status: r.status,
      player: r.leaguePlayer.player.name,
      team: r.team.name,
      salaries: r.salaries,
      fundingLabel: FUNDING_LABEL[r.funding],
      canPull: (
        [
          DfaOfferStatus.sent,
          DfaOfferStatus.countered,
          DfaOfferStatus.final,
        ] as DfaOfferStatus[]
      ).includes(r.status),
    }));
  }
}
