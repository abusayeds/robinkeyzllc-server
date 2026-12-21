import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import {
  ContractType,
  DfaGroupMode,
  DfaOfferKind,
  DfaOfferStatus,
  DfaProfileStatus,
  DfaReply,
  NewsItemSource,
  NewsItemType,
  Prisma,
} from '@prisma/client';
import { AppError } from '../../common/errors/appError';
import { PrismaService } from '../../prisma/prisma.service';
import { ContractActionsService } from '../contract-actions/contract-actions.service';
import { NewsPublisher } from '../news/news.publisher';
import {
  DfaContextService,
  HOUR,
  LeagueClock,
  LIVE_STATUSES,
} from './dfa-context.service';
import { DfaMarketService } from './dfa-market.service';
import { DfaNotifyService } from './dfa-notify.service';
import { DfaOffersService } from './dfa-offers.service';
import { DfaSigningService } from './dfa-signing.service';
import { DfaStrengthService } from './dfa-strength.service';
import { tieBreakScore, type Motivation } from './engine/agent';
import { interestBumpPct } from './engine/ask';
import {
  homeAnswer,
  MATCH_WINDOW_HOURS,
  NEARING_DECISION_HOURS,
  PRIORITY_WINDOW_HOURS,
  replyToOffer,
} from './engine/negotiation';
import { money, shortMoney } from './engine/salary';
import {
  isHot,
  offerValue,
  pickBest,
  whyHeChose,
  type Candidate,
  type Tier,
} from './engine/scoring';

type Profile = Prisma.DfaProfileGetPayload<object>;

/** The standing qualifying offer is a candidate with this id (no row). */
const QO_OFFER_ID = -1;

const yearsText = (n: number) => `${n}-year`;

/**
 * The player agent's answers and decisions (spec §5–§7, §9, §11, §12).
 * Players are only ever decided by the agent; there is no "force" button.
 */
@Injectable()
export class DfaDecisionsService {
  private readonly logger = new Logger(DfaDecisionsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly ctx: DfaContextService,
    private readonly market: DfaMarketService,
    private readonly offers: DfaOffersService,
    private readonly signing: DfaSigningService,
    private readonly strength: DfaStrengthService,
    private readonly notify: DfaNotifyService,
    private readonly news: NewsPublisher,
    private readonly contractActions: ContractActionsService,
  ) {}

  // -------------------------------------------------------------------------
  // Agent replies, 2–6 hours after each offer (§4, §5, §8)
  // -------------------------------------------------------------------------

  async processReplies(clock: LeagueClock, now = new Date()) {
    if (clock.paused) return 0;
    const due = await this.prisma.dfaOffer.findMany({
      where: {
        leagueId: clock.leagueId,
        kind: { in: [DfaOfferKind.freeAgency, DfaOfferKind.ownWindow] },
        status: { in: [DfaOfferStatus.sent, DfaOfferStatus.final] },
        reply: null,
        replyDueAt: { lte: now },
      },
      include: {
        profile: true,
        leaguePlayer: { select: { player: { select: { name: true } } } },
      },
      orderBy: { replyDueAt: 'asc' },
    });
    const touched = new Set<number>();
    const tuning = due.length
      ? (await this.market.agentSettings()).tuning
      : null;
    for (const offer of due) {
      const p = offer.profile;
      if (!p || p.status !== DfaProfileStatus.onMarket) continue;
      const name = offer.leaguePlayer.player.name;
      touched.add(p.id);

      if (offer.kind === DfaOfferKind.ownWindow) {
        // §8: no counters; agreed at his ask (hometown discount via value).
        const answer = homeAnswer({
          value: offer.value,
          ask: p.ask,
          franchiseIcon: p.franchiseIcon && offer.teamId === p.homeTeamId,
          kind: 'ownWindow',
        });
        if (answer.agreed) {
          await this.agree(clock, offer.id, now, {
            note: `${name} agreed in the own free agent window.`,
          });
        } else {
          await this.prisma.$transaction(async (tx) => {
            const row = await tx.dfaOffer.update({
              where: { id: offer.id },
              data: {
                status: DfaOfferStatus.declined,
                reply: DfaReply.notEnough,
                repliedAt: now,
                message: answer.message,
              },
            });
            await this.offers.logRevision(
              tx,
              row.id,
              'declined',
              row.status,
              row,
              answer.message,
            );
          });
          await this.notify.teams(
            clock.leagueId,
            [offer.teamId],
            `Agent reply: ${name}`,
            answer.message,
          );
        }
        continue;
      }

      // V6: the reply reads only what the owner can see (length, options,
      // home team); motivation and team tier count when he decides.
      const seen = this.offers.visible(
        { profile: p, tuning: tuning! },
        {
          teamId: offer.teamId,
          salaries: offer.salaries,
          twoWay: offer.twoWay,
          playerOption: offer.playerOption,
          teamOption: offer.teamOption,
          contractType: offer.contractType,
          guaranteedAmounts: offer.guaranteedAmounts,
        },
      );
      const reply = replyToOffer({
        value: seen.value,
        ask: p.ask,
        rangeLow: p.rangeLow,
        minimumTrack: p.minimumTrack,
      });
      let status = offer.status;
      let message: string;
      let counterAsk: number | null = null;
      let replyKind: DfaReply;
      if (reply.kind === 'meetsAsk') {
        replyKind = DfaReply.meetsAsk;
        message = p.minimumTrack
          ? 'Offer received. He decides on minimum-track offers when his clock ends.'
          : 'At or above his ask: no counter needed. He’ll decide when he’s ready.';
      } else if (reply.kind === 'counter') {
        replyKind = DfaReply.counter;
        counterAsk = reply.ask;
        message = `Counter: he’s asking for ${money(reply.ask)} a year in value.`;
        if (status !== DfaOfferStatus.final) status = DfaOfferStatus.countered;
      } else {
        replyKind = DfaReply.declined;
        status = DfaOfferStatus.declined;
        message = reply.reason;
      }
      await this.prisma.$transaction(async (tx) => {
        const row = await tx.dfaOffer.update({
          where: { id: offer.id },
          data: {
            status,
            reply: replyKind,
            repliedAt: now,
            message,
            counterAsk,
          },
        });
        await this.offers.logRevision(
          tx,
          row.id,
          replyKind,
          row.status,
          row,
          message,
        );
      });
      await this.notify.teams(
        clock.leagueId,
        [offer.teamId],
        `Agent reply: ${name}`,
        message,
      );
    }

    // §3 interest bump, moratorium only: 3 teams at/above his ask → +5%, 5+ → +10%.
    if (clock.phase === 'moratorium') {
      for (const profileId of touched) await this.interestBump(profileId);
    }
    return due.length;
  }

  async interestBump(profileId: number) {
    const p = await this.prisma.dfaProfile.findUniqueOrThrow({
      where: { id: profileId },
    });
    if (p.isTop15 || p.minimumTrack || p.status !== DfaProfileStatus.onMarket)
      return;
    const live = await this.prisma.dfaOffer.findMany({
      where: {
        profileId,
        status: { in: LIVE_STATUSES },
        kind: DfaOfferKind.freeAgency,
      },
      select: { teamId: true, value: true },
    });
    const teams = new Set(
      live.filter((o) => o.value >= p.baseAsk).map((o) => o.teamId),
    ).size;
    const pct = interestBumpPct(teams);
    if (pct > p.bumpPct) await this.market.applyBump(profileId, pct);
  }

  // -------------------------------------------------------------------------
  // Candidates and the pick
  // -------------------------------------------------------------------------

  /** Every offer on the table now, freshly scored with today's tiers. */
  async candidates(clock: LeagueClock, p: Profile, now: Date) {
    const strengths = await this.strength.forToday(
      clock.leagueId,
      clock.seasonStartYear,
      now,
    );
    const { tuning } = await this.market.agentSettings();
    const live = await this.prisma.dfaOffer.findMany({
      where: {
        profileId: p.id,
        kind: DfaOfferKind.freeAgency,
        status: {
          in: [
            DfaOfferStatus.sent,
            DfaOfferStatus.countered,
            DfaOfferStatus.final,
          ],
        },
      },
      include: { team: { select: { name: true } } },
    });
    const scored = live.map((o) => {
      const tier: Tier = strengths.get(o.teamId)?.tier ?? 'middle';
      const v = this.offers.score(
        { profile: p, tuning },
        {
          teamId: o.teamId,
          salaries: o.salaries,
          twoWay: o.twoWay,
          playerOption: o.playerOption,
          teamOption: o.teamOption,
          contractType: o.contractType,
          guaranteedAmounts: o.guaranteedAmounts,
        },
        tier,
        o.burnedBridge,
      );
      return {
        offer: o,
        tier,
        value: v.value,
        adjustments: v.adjustments,
        teamName: o.team.name,
      };
    });

    // §9: the qualifying offer stands as his team's one-year offer until Oct 6.
    let qo: {
      teamId: number;
      amount: number;
      value: number;
      tier: Tier;
      teamName: string;
      adjustments: { label: string; pct: number }[];
    } | null = null;
    if (p.isRestricted && p.homeTeamId && now < clock.complianceAt) {
      const facts = (await this.market.facts([p.leaguePlayerId])).get(
        p.leaguePlayerId,
      );
      const amount = facts?.lastContract?.qualifyingOfferAmount ?? null;
      if (amount) {
        const tier: Tier = strengths.get(p.homeTeamId)?.tier ?? 'middle';
        const v = offerValue(
          {
            teamId: p.homeTeamId,
            salaries: [amount],
            twoWay: false,
            hasPlayerOption: false,
            hasTeamOptionOrPartial: false,
            isHomeTeam: true,
            tier,
            burnedBridge: false,
          },
          {
            yearsWanted: p.yearsWanted,
            wantsPlayerOption: p.wantsOption,
            isTop15: p.isTop15,
            motivation: p.motivation as Motivation,
            yearsWithTeam: p.yearsWithTeam,
          },
          tuning.scoring,
        );
        const team = await this.prisma.team.findUnique({
          where: { id: p.homeTeamId },
          select: { name: true },
        });
        qo = {
          teamId: p.homeTeamId,
          amount,
          value: v.value,
          tier,
          teamName: team?.name ?? 'his team',
          adjustments: v.adjustments,
        };
      }
    }

    const candidates: Candidate[] = scored.map((s) => ({
      offerId: s.offer.id,
      teamId: s.offer.teamId,
      value: s.value,
      // A two-way offer only clears the floor of a minimum-track player.
      twoWay: s.offer.twoWay,
      tenDay: s.offer.contractType === ContractType.tenDay,
      tier: s.tier,
      strength: strengths.get(s.offer.teamId)?.strength ?? 0,
      tieBreak: tieBreakScore(p.seed, s.offer.teamId),
    }));
    if (qo) {
      candidates.push({
        offerId: QO_OFFER_ID,
        teamId: qo.teamId,
        value: qo.value,
        twoWay: false,
        tier: qo.tier,
        strength: strengths.get(qo.teamId)?.strength ?? 0,
        tieBreak: tieBreakScore(p.seed, qo.teamId),
      });
    }
    return { scored, qo, candidates };
  }

  pick(p: Profile, candidates: Candidate[]) {
    // Two-way offers only count for a minimum-track player.
    const usable = p.minimumTrack
      ? candidates
      : candidates.filter((c) => !c.twoWay);
    const floor = p.minimumTrack ? 0 : p.floor;
    return pickBest(usable, floor, {
      titleChaser: p.motivation === 'titleChaser',
      contenderFloor: p.minSalary,
    });
  }

  // -------------------------------------------------------------------------
  // Deciding
  // -------------------------------------------------------------------------

  /**
   * He decides now among every offer on the table (final offers included).
   * Returns what happened; 'none' when nothing clears his floor.
   */
  async decide(
    clock: LeagueClock,
    profileId: number,
    now: Date,
    opts: { wave?: boolean } = {},
  ): Promise<'agreed' | 'offerSheet' | 'pending' | 'qo' | 'none'> {
    const p = await this.prisma.dfaProfile.findUniqueOrThrow({
      where: { id: profileId },
    });
    if (p.status !== DfaProfileStatus.onMarket) return 'none';
    const { scored, qo, candidates } = await this.candidates(clock, p, now);
    const best = this.pick(p, candidates);
    if (!best) {
      await this.prisma.dfaProfile.update({
        where: { id: p.id },
        data: { nearingAlertAt: null, decisionAt: null, clockEndsAt: null },
      });
      return 'none';
    }

    // Why he chose: runner-up and what broke the tie.
    const sorted = [...candidates].sort((a, b) => b.value - a.value);
    const runnerUp = sorted.find((c) => c.offerId !== best.offerId) ?? null;
    const tieBrokenBy: 'value' | 'strength' | 'random' =
      runnerUp && runnerUp.value === best.value
        ? runnerUp.strength === best.strength
          ? 'random'
          : 'strength'
        : 'value';
    const facts = (await this.market.facts([p.leaguePlayerId])).get(
      p.leaguePlayerId,
    )!;
    const chosen =
      best.offerId === QO_OFFER_ID
        ? null
        : scored.find((s) => s.offer.id === best.offerId)!;
    const note = whyHeChose({
      playerName: facts.name,
      teamName: chosen?.teamName ?? qo?.teamName ?? 'his team',
      motivation: p.motivation as Motivation,
      value: best.value,
      runnerUpValue: runnerUp?.value ?? null,
      adjustments: chosen?.adjustments ?? qo?.adjustments ?? [],
      tieBrokenBy,
    });

    if (best.offerId === QO_OFFER_ID) {
      // He takes his qualifying offer: one year with his team.
      await this.contractActions.acceptQualifyingOffer(
        clock.leagueId,
        p.leaguePlayerId,
      );
      await this.closeOthers(
        clock,
        p,
        null,
        now,
        'He accepted his qualifying offer.',
      );
      await this.prisma.dfaProfile.update({
        where: { id: p.id },
        data: {
          status: DfaProfileStatus.signed,
          decidedAt: now,
          decisionNote: note,
        },
      });
      return 'qo';
    }

    const offer = chosen!.offer;
    // Persist the fresh scores so the commissioner's View shows what he saw.
    for (const s of scored) {
      await this.prisma.dfaOffer.update({
        where: { id: s.offer.id },
        data: {
          value: s.value,
          adjustments: s.adjustments as unknown as Prisma.InputJsonValue,
        },
      });
    }

    // §5 Priority mode: a lower-ranked player in the group is ready first.
    if (offer.groupId) {
      const group = await this.prisma.dfaOfferGroup.findUnique({
        where: { id: offer.groupId },
        include: { offers: { where: { status: { in: LIVE_STATUSES } } } },
      });
      if (
        group &&
        group.mode === DfaGroupMode.priority &&
        group.pendingOfferId !== offer.id
      ) {
        const higher = group.offers.filter(
          (o) =>
            o.id !== offer.id && (o.groupRank ?? 99) < (offer.groupRank ?? 99),
        );
        if (higher.length > 0) {
          const deadline = new Date(
            now.getTime() + PRIORITY_WINDOW_HOURS * HOUR,
          );
          await this.prisma.$transaction([
            this.prisma.dfaOfferGroup.update({
              where: { id: group.id },
              data: { pendingOfferId: offer.id, pendingDeadline: deadline },
            }),
            this.prisma.dfaProfile.update({
              where: { id: p.id },
              data: { decisionAt: deadline },
            }),
          ]);
          await this.notify.teams(
            clock.leagueId,
            [offer.teamId],
            `Priority group: ${facts.name} is ready`,
            `${facts.name} is ready to sign your offer before the higher-ranked players in its group. Confirm or pass within 12 hours (if you don’t answer: ${group.timeoutDefault === 'pass' ? 'pass' : 'confirm'}).`,
            '/league/free-agency?tab=groups',
          );
          return 'pending';
        }
      }
    }

    // §9: another team's best offer becomes an offer sheet his team can match.
    // A sign-and-trade: Team A's acceptance was its decision (no match window).
    if (
      p.isRestricted &&
      p.homeTeamId &&
      offer.teamId !== p.homeTeamId &&
      !offer.isSignAndTrade
    ) {
      await this.startMatchWindow(clock, p, offer.id, now, note);
      return 'offerSheet';
    }

    await this.agree(clock, offer.id, now, { note, wave: opts.wave });
    return 'agreed';
  }

  /** Declines every other live offer for him (he chose another offer). */
  async closeOthers(
    clock: LeagueClock,
    p: Profile,
    keepOfferId: number | null,
    now: Date,
    reason: string,
  ) {
    const others = await this.prisma.dfaOffer.findMany({
      where: {
        profileId: p.id,
        status: { in: LIVE_STATUSES },
        kind: { not: DfaOfferKind.extension },
        ...(keepOfferId ? { id: { not: keepOfferId } } : {}),
      },
      include: {
        leaguePlayer: { select: { player: { select: { name: true } } } },
      },
    });
    for (const o of others) {
      await this.prisma.$transaction(async (tx) => {
        const row = await tx.dfaOffer.update({
          where: { id: o.id },
          data: {
            status: DfaOfferStatus.declined,
            closedReason: reason,
            replyDueAt: null,
          },
        });
        await this.offers.logRevision(
          tx,
          row.id,
          'declined',
          row.status,
          row,
          reason,
        );
      });
    }
    const teams = [...new Set(others.map((o) => o.teamId))];
    if (teams.length > 0) {
      await this.notify.teams(
        clock.leagueId,
        teams,
        `Decision: ${others[0].leaguePlayer.player.name}`,
        reason,
      );
    }
  }

  /**
   * He agrees to terms (§7): binding, on the Accepted Offers screen, counts
   * against cap and roster; 7 days to confirm (early deals: until 7 days
   * after free agency opens). Group partners are withdrawn without penalty.
   */
  async agree(
    clock: LeagueClock,
    offerId: number,
    now: Date,
    opts: { note?: string; wave?: boolean } = {},
  ) {
    const offer = await this.prisma.dfaOffer.findUniqueOrThrow({
      where: { id: offerId },
      include: {
        profile: true,
        team: { select: { id: true, name: true, abbr: true, logo: true } },
        leaguePlayer: {
          select: { player: { select: { name: true, position: true } } },
        },
      },
    });
    const name = offer.leaguePlayer.player.name;
    const confirmDeadline = this.signing.confirmDeadlineFor(clock, now);
    await this.prisma.$transaction(async (tx) => {
      const row = await tx.dfaOffer.update({
        where: { id: offer.id },
        data: {
          status: DfaOfferStatus.agreed,
          reply: DfaReply.agreed,
          repliedAt: offer.repliedAt ?? now,
          agreedAt: now,
          confirmDeadline,
          replyDueAt: null,
        },
      });
      await this.offers.logRevision(
        tx,
        row.id,
        'agreed',
        row.status,
        row,
        opts.note ?? null,
      );
      if (offer.profileId) {
        await tx.dfaProfile.update({
          where: { id: offer.profileId },
          data: {
            status: DfaProfileStatus.agreed,
            chosenOfferId: offer.id,
            decidedAt: now,
            decisionNote: opts.note ?? null,
            nearingAlertAt: null,
            decisionAt: null,
            clockEndsAt: null,
          },
        });
      }
      if (offer.groupId) {
        const partners = await tx.dfaOffer.findMany({
          where: {
            groupId: offer.groupId,
            id: { not: offer.id },
            status: { in: LIVE_STATUSES },
          },
          select: { id: true },
        });
        await this.offers.systemWithdraw(
          tx,
          partners.map((x) => x.id),
          'A player in this either/or group agreed.',
          now,
        );
        await tx.dfaOfferGroup.update({
          where: { id: offer.groupId },
          data: { pendingOfferId: null, pendingDeadline: null },
        });
      }
      // §7 news: agreed deals are always real. Opening-day deals go out
      // together as the opening wave (the caller posts them at once).
      if (!opts.wave) {
        await this.news.publishSentence(tx, {
          leagueId: clock.leagueId,
          type: NewsItemType.signing,
          sourceType: NewsItemSource.dfaOffer,
          sourceId: offer.id,
          sentence: `Julian Cross: ${name} agrees to a ${yearsText(offer.salaries.length)} deal with ${offer.team.name}.`,
          team: {
            teamId: offer.team.id,
            name: offer.team.name,
            abbr: offer.team.abbr,
            logo: offer.team.logo,
          },
          player: {
            name,
            position: offer.leaguePlayer.player.position,
            salary: null,
            throughSeasonStartYear: null,
          },
        });
      }
    });
    if (offer.profile) {
      await this.closeOthers(
        clock,
        offer.profile,
        offer.id,
        now,
        `${name} chose another offer.`,
      );
    }
    await this.notify.teams(
      clock.leagueId,
      [offer.teamId],
      `Agreed: ${name}`,
      `${name} agreed to terms with your team. Confirm the deal on Accepted Offers by ${confirmDeadline.toISOString().slice(0, 16).replace('T', ' ')} UTC (it signs itself at Day 7 if still legal).`,
      '/league/free-agency?tab=accepted',
    );
    if (offer.groupId) {
      await this.notify.teams(
        clock.leagueId,
        [offer.teamId],
        'Group offers withdrawn',
        `${name} agreed, so the other offers in that either/or group were withdrawn automatically (no penalty).`,
      );
    }
    // The deal now counts as committed: drop groups that no longer fit.
    await this.offers.releaseOffersThatNoLongerFit(clock, offer.teamId, now);
    return offer;
  }

  /** Posts the opening-day deals together (§7 opening news wave). */
  async publishWave(clock: LeagueClock, offerIds: number[]) {
    if (offerIds.length === 0) return;
    const rows = await this.prisma.dfaOffer.findMany({
      where: { id: { in: offerIds } },
      include: {
        team: { select: { id: true, name: true, abbr: true, logo: true } },
        leaguePlayer: {
          select: { player: { select: { name: true, position: true } } },
        },
      },
    });
    await this.prisma.$transaction(async (tx) => {
      for (const o of rows) {
        await this.news.publishSentence(tx, {
          leagueId: clock.leagueId,
          type: NewsItemType.signing,
          sourceType: NewsItemSource.dfaOffer,
          sourceId: o.id,
          sentence: `Julian Cross: ${o.leaguePlayer.player.name} agrees to a ${yearsText(o.salaries.length)} deal with ${o.team.name}.`,
          team: {
            teamId: o.team.id,
            name: o.team.name,
            abbr: o.team.abbr,
            logo: o.team.logo,
          },
          player: {
            name: o.leaguePlayer.player.name,
            position: o.leaguePlayer.player.position,
            salary: null,
            throughSeasonStartYear: null,
          },
        });
      }
    });
  }

  // -------------------------------------------------------------------------
  // "Nearing a decision" (§5): 12 hours' notice and one sealed final offer
  // -------------------------------------------------------------------------

  async alertNearing(
    clock: LeagueClock,
    p: Profile,
    decisionAt: Date,
    now: Date,
  ) {
    const live = await this.prisma.dfaOffer.findMany({
      where: {
        profileId: p.id,
        status: { in: LIVE_STATUSES },
        kind: DfaOfferKind.freeAgency,
      },
      select: { teamId: true },
    });
    await this.prisma.dfaProfile.update({
      where: { id: p.id },
      data: { nearingAlertAt: now, decisionAt },
    });
    const facts = (await this.market.facts([p.leaguePlayerId])).get(
      p.leaguePlayerId,
    );
    await this.notify.teams(
      clock.leagueId,
      live.map((l) => l.teamId),
      `Nearing a decision: ${facts?.name ?? 'a free agent'}`,
      `${facts?.name ?? 'He'} is nearing a decision (in about ${Math.max(1, Math.round((decisionAt.getTime() - now.getTime()) / HOUR))} hours). Offers are locked; you may send one sealed, raise-only final offer.`,
    );
  }

  // -------------------------------------------------------------------------
  // Restricted free agents (§9)
  // -------------------------------------------------------------------------

  async startMatchWindow(
    clock: LeagueClock,
    p: Profile,
    offerId: number,
    now: Date,
    note: string,
  ) {
    const deadline = new Date(now.getTime() + MATCH_WINDOW_HOURS * HOUR);
    const offer = await this.prisma.dfaOffer.findUniqueOrThrow({
      where: { id: offerId },
      include: {
        team: { select: { id: true, name: true, abbr: true, logo: true } },
        leaguePlayer: {
          select: { player: { select: { name: true, position: true } } },
        },
      },
    });
    const home = await this.prisma.team.findUniqueOrThrow({
      where: { id: p.homeTeamId! },
      select: { id: true, name: true },
    });
    const name = offer.leaguePlayer.player.name;
    const total = offer.salaries.reduce((s, v) => s + v, 0);
    await this.prisma.$transaction(async (tx) => {
      const row = await tx.dfaOffer.update({
        where: { id: offer.id },
        data: {
          status: DfaOfferStatus.matchWindow,
          isOfferSheet: true,
          matchTeamId: home.id,
          matchDeadline: deadline,
          matchReminderAt: new Date(
            now.getTime() + (MATCH_WINDOW_HOURS / 2) * HOUR,
          ),
          replyDueAt: null,
        },
      });
      await this.offers.logRevision(
        tx,
        row.id,
        'offer sheet signed',
        row.status,
        row,
        note,
      );
      await tx.dfaProfile.update({
        where: { id: p.id },
        data: {
          status: DfaProfileStatus.agreed,
          chosenOfferId: offer.id,
          decidedAt: now,
          decisionNote: note,
          nearingAlertAt: null,
          decisionAt: null,
          clockEndsAt: null,
        },
      });
      // Its other offers in the same group are withdrawn (no penalty).
      if (offer.groupId) {
        const partners = await tx.dfaOffer.findMany({
          where: {
            groupId: offer.groupId,
            id: { not: offer.id },
            status: { in: LIVE_STATUSES },
          },
          select: { id: true },
        });
        await this.offers.systemWithdraw(
          tx,
          partners.map((x) => x.id),
          'Offer sheet signed: the rest of the group was withdrawn.',
          now,
        );
      }
      await this.news.publishSentence(tx, {
        leagueId: clock.leagueId,
        type: NewsItemType.signing,
        sourceType: NewsItemSource.dfaOffer,
        sourceId: offer.id,
        sentence: `${name} signs a ${yearsText(offer.salaries.length)}, ${shortMoney(total)} offer sheet with ${offer.team.name}; ${home.name} has 48 hours to match.`,
        team: {
          teamId: offer.team.id,
          name: offer.team.name,
          abbr: offer.team.abbr,
          logo: offer.team.logo,
        },
        player: {
          name,
          position: offer.leaguePlayer.player.position,
          salary: offer.salaries[0] ?? null,
          throughSeasonStartYear:
            clock.seasonStartYear + offer.salaries.length - 1,
        },
      });
    });
    await this.closeOthers(
      clock,
      p,
      offer.id,
      now,
      `${name} signed an offer sheet with another team.`,
    );
    await this.notify.teams(
      clock.leagueId,
      [home.id],
      `Offer sheet to match: ${name}`,
      `${name} signed a ${yearsText(offer.salaries.length)}, ${money(total)} offer sheet with ${offer.team.name}. You have 48 hours to match it exactly (Bird rights allowed). If you do nothing, he goes to ${offer.team.name}.`,
      '/league/free-agency?tab=my-offers',
    );
    await this.notify.teams(
      clock.leagueId,
      [offer.teamId],
      `Offer sheet signed: ${name}`,
      `${name} signed your offer sheet. ${home.name} has 48 hours to match; your cap space or exception stays held until then.`,
    );
  }

  async offerSheet(leagueId: number, teamId: number, offerId: number) {
    const offer = await this.prisma.dfaOffer.findFirst({
      where: {
        id: offerId,
        leagueId,
        status: DfaOfferStatus.matchWindow,
        OR: [{ matchTeamId: teamId }, { teamId }],
      },
      include: {
        team: { select: { name: true } },
        leaguePlayer: { select: { player: { select: { name: true } } } },
      },
    });
    if (!offer)
      throw new AppError(HttpStatus.NOT_FOUND, 'No offer sheet waiting.');
    const clock = await this.ctx.clock(leagueId);
    const problem =
      offer.matchTeamId === teamId
        ? await this.matchProblem(clock, offer)
        : null;
    return {
      offerId: offer.id,
      player: offer.leaguePlayer.player.name,
      offeringTeam: offer.team.name,
      salaries: offer.salaries,
      playerOption: offer.playerOption,
      teamOption: offer.teamOption,
      matchDeadline: offer.matchDeadline,
      canMatch: offer.matchTeamId === teamId && problem === null,
      problem,
    };
  }

  /** Matching: hard caps still apply; a roster spot is needed. */
  async matchProblem(
    clock: LeagueClock,
    offer: {
      matchTeamId: number | null;
      leaguePlayerId: number;
      salaries: number[];
      twoWay: boolean;
    },
  ) {
    if (!offer.matchTeamId) return 'No team can match this offer.';
    const pos = await this.ctx.teamPosition(
      clock.leagueId,
      offer.matchTeamId,
      clock.seasonStartYear,
    );
    const y1 = offer.salaries[0] ?? 0;
    if (pos.hardCap && pos.taxPayroll + y1 > pos.hardCap.amount) {
      return `Matching would put your team ${money(pos.taxPayroll + y1 - pos.hardCap.amount)} over its hard cap.`;
    }
    if (pos.rosterCount + pos.agreedStandard >= pos.maxRoster)
      return 'No open roster spot to match into.';
    return null;
  }

  async respondToSheet(
    leagueId: number,
    teamId: number,
    userId: number,
    offerId: number,
    match: boolean,
    now = new Date(),
  ) {
    await this.offers.assertTeamMember(leagueId, teamId, userId);
    const clock = await this.ctx.requireDynamic(leagueId, now);
    if (clock.paused)
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'Free agency is paused by the commissioner.',
      );
    const offer = await this.prisma.dfaOffer.findFirst({
      where: {
        id: offerId,
        leagueId,
        status: DfaOfferStatus.matchWindow,
        matchTeamId: teamId,
      },
      include: {
        profile: true,
        team: { select: { id: true, name: true, abbr: true, logo: true } },
        leaguePlayer: {
          select: { player: { select: { name: true, position: true } } },
        },
      },
    });
    if (!offer)
      throw new AppError(
        HttpStatus.NOT_FOUND,
        'No offer sheet waiting on your answer.',
      );
    if (offer.matchDeadline && offer.matchDeadline <= now) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'The 48-hour match window has closed.',
      );
    }
    if (!match) return this.notMatched(clock, offer.id, now);
    const problem = await this.matchProblem(clock, offer);
    if (problem) throw new AppError(HttpStatus.BAD_REQUEST, problem);

    const name = offer.leaguePlayer.player.name;
    const home = await this.prisma.team.findUniqueOrThrow({
      where: { id: teamId },
      select: { id: true, name: true, abbr: true, logo: true },
    });
    await this.prisma.$transaction(async (tx) => {
      // His team signs him on the same terms, with Bird rights.
      const contractId = await this.signing.createContract(
        tx,
        clock,
        { ...offer, funding: 'birdRights' },
        teamId,
        now,
        { tradeBlockMonths: this.signing.matchedBlockMonths },
      );
      const row = await tx.dfaOffer.update({
        where: { id: offer.id },
        data: {
          status: DfaOfferStatus.matched,
          closedReason: `Matched by ${home.name}.`,
          contractId,
        },
      });
      await this.offers.logRevision(tx, row.id, 'matched', row.status, row);
      if (offer.profileId) {
        await tx.dfaProfile.update({
          where: { id: offer.profileId },
          data: { status: DfaProfileStatus.signed },
        });
      }
      await this.news.publishPlayerMove(tx, {
        leagueId,
        type: NewsItemType.offerSheet,
        sourceType: NewsItemSource.contract,
        sourceId: contractId,
        team: {
          teamId: home.id,
          name: home.name,
          abbr: home.abbr,
          logo: home.logo,
          capBefore: null,
          capAfter: null,
          salaryCap: null,
        },
        player: {
          name,
          position: offer.leaguePlayer.player.position,
          salary: offer.salaries[0] ?? 0,
          throughSeasonStartYear:
            clock.seasonStartYear + offer.salaries.length - 1,
        },
        summary: `${home.name} match ${offer.team.name}’s offer sheet: ${offer.salaries.length} years, ${shortMoney(offer.salaries.reduce((s, v) => s + v, 0))}.`,
      });
    });
    await this.notify.teams(
      leagueId,
      [offer.teamId],
      `Offer sheet matched: ${name}`,
      `${home.name} matched your offer sheet. Your cap space or exception is released.`,
    );
    return { matched: true };
  }

  /** No match (or no answer in 48 hours): he goes to the offering team. */
  async notMatched(clock: LeagueClock, offerId: number, now: Date) {
    const offer = await this.prisma.dfaOffer.findUniqueOrThrow({
      where: { id: offerId },
    });
    await this.prisma.dfaOffer.update({
      where: { id: offerId },
      data: { status: DfaOfferStatus.sent },
    });
    await this.agree(clock, offerId, now, { note: 'Offer sheet not matched.' });
    if (offer.matchTeamId) {
      await this.notify.teams(
        clock.leagueId,
        [offer.matchTeamId],
        'Offer sheet not matched',
        'The 48-hour match window ended without a match.',
      );
    }
    return { matched: false };
  }

  // -------------------------------------------------------------------------
  // Priority groups: confirm or pass in 12 hours (§5)
  // -------------------------------------------------------------------------

  async answerPriority(
    leagueId: number,
    teamId: number,
    userId: number,
    groupId: number,
    confirm: boolean,
    now = new Date(),
  ) {
    await this.offers.assertTeamMember(leagueId, teamId, userId);
    const clock = await this.ctx.requireDynamic(leagueId, now);
    const group = await this.prisma.dfaOfferGroup.findFirst({
      where: { id: groupId, leagueId, teamId },
    });
    if (!group?.pendingOfferId)
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'Nothing is waiting on your answer in this group.',
      );
    return this.settlePriority(clock, group.id, confirm, now);
  }

  async settlePriority(
    clock: LeagueClock,
    groupId: number,
    confirm: boolean,
    now: Date,
  ) {
    const group = await this.prisma.dfaOfferGroup.findUniqueOrThrow({
      where: { id: groupId },
    });
    const offerId = group.pendingOfferId!;
    const offer = await this.prisma.dfaOffer.findUniqueOrThrow({
      where: { id: offerId },
      include: { profile: true },
    });
    await this.prisma.dfaOfferGroup.update({
      where: { id: groupId },
      data: { pendingOfferId: null, pendingDeadline: null },
    });
    if (
      !offer.profile ||
      offer.profile.status !== DfaProfileStatus.onMarket ||
      !LIVE_STATUSES.includes(offer.status)
    ) {
      return { settled: false };
    }
    if (confirm) {
      if (
        offer.profile.isRestricted &&
        offer.profile.homeTeamId &&
        offer.teamId !== offer.profile.homeTeamId
      ) {
        await this.startMatchWindow(
          clock,
          offer.profile,
          offer.id,
          now,
          'Priority group: the team confirmed.',
        );
      } else {
        await this.agree(clock, offer.id, now, {
          note: 'Priority group: the team confirmed.',
        });
      }
      return { settled: true, confirmed: true };
    }
    // Pass: this offer is withdrawn without penalty, and he decides again.
    await this.prisma.$transaction(async (tx) => {
      await this.offers.systemWithdraw(
        tx,
        [offer.id],
        'Passed in the priority window.',
        now,
      );
    });
    await this.decide(clock, offer.profile.id, now);
    return { settled: true, confirmed: false };
  }

  async runPriorityTimeouts(clock: LeagueClock, now: Date) {
    const due = await this.prisma.dfaOfferGroup.findMany({
      where: {
        leagueId: clock.leagueId,
        pendingOfferId: { not: null },
        pendingDeadline: { lte: now },
      },
    });
    for (const g of due) {
      await this.settlePriority(clock, g.id, g.timeoutDefault !== 'pass', now);
    }
  }

  async runMatchWindows(clock: LeagueClock, now: Date) {
    const reminders = await this.prisma.dfaOffer.findMany({
      where: {
        leagueId: clock.leagueId,
        status: DfaOfferStatus.matchWindow,
        matchReminderAt: { lte: now },
      },
      include: {
        leaguePlayer: { select: { player: { select: { name: true } } } },
      },
    });
    for (const r of reminders) {
      await this.prisma.dfaOffer.update({
        where: { id: r.id },
        data: { matchReminderAt: null },
      });
      if (r.matchTeamId) {
        await this.notify.teams(
          clock.leagueId,
          [r.matchTeamId],
          `24 hours left to match: ${r.leaguePlayer.player.name}`,
          `Half of the 48-hour match window has passed. Match ${r.leaguePlayer.player.name}’s offer sheet or he goes to the other team.`,
          '/league/free-agency?tab=my-offers',
        );
      }
    }
    const lapsed = await this.prisma.dfaOffer.findMany({
      where: {
        leagueId: clock.leagueId,
        status: DfaOfferStatus.matchWindow,
        matchDeadline: { lte: now },
      },
      select: { id: true },
    });
    for (const l of lapsed) await this.notMatched(clock, l.id, now);
  }

  // -------------------------------------------------------------------------
  // Compliance deadline (Oct 6): unsigned QO players sign their QO (§9)
  // -------------------------------------------------------------------------

  async runCompliance(clock: LeagueClock, now: Date) {
    const market = await this.ctx.market(clock.leagueId, clock.seasonStartYear);
    if (market.complianceDoneAt || now < clock.complianceAt) return;
    const rfas = await this.prisma.dfaProfile.findMany({
      where: {
        marketId: market.id,
        isRestricted: true,
        status: DfaProfileStatus.onMarket,
      },
    });
    for (const p of rfas) {
      try {
        await this.contractActions.acceptQualifyingOffer(
          clock.leagueId,
          p.leaguePlayerId,
        );
        await this.closeOthers(
          clock,
          p,
          null,
          now,
          'He signed his qualifying offer at the compliance deadline.',
        );
        await this.prisma.dfaProfile.update({
          where: { id: p.id },
          data: {
            status: DfaProfileStatus.signed,
            decidedAt: now,
            decisionNote:
              'Signed his qualifying offer at the compliance deadline (Oct 6).',
          },
        });
        if (p.homeTeamId) {
          await this.notify.teams(
            clock.leagueId,
            [p.homeTeamId],
            'Qualifying offer signed',
            'An unsigned restricted free agent signed his qualifying offer at the compliance deadline; he becomes unrestricted next summer.',
          );
        }
      } catch (error) {
        this.logger.warn(
          `QO auto-sign failed for profile ${p.id}: ${(error as Error).message}`,
        );
      }
    }
    await this.prisma.dfaMarket.update({
      where: { id: market.id },
      data: { complianceDoneAt: now },
    });
  }

  /** Open-day alert: for players who will sign at once when FA opens. */
  async openingAlerts(clock: LeagueClock, now: Date) {
    if (
      now < new Date(clock.openAt.getTime() - NEARING_DECISION_HOURS * HOUR) ||
      now >= clock.openAt
    )
      return;
    const market = await this.ctx.market(clock.leagueId, clock.seasonStartYear);
    const profiles = await this.prisma.dfaProfile.findMany({
      where: {
        marketId: market.id,
        status: DfaProfileStatus.onMarket,
        nearingAlertAt: null,
        minimumTrack: false,
      },
    });
    for (const p of profiles) {
      const { candidates } = await this.candidates(clock, p, now);
      if (candidates.length === 0) continue;
      const best = this.pick(p, candidates);
      const hot = isHot(
        candidates.map((c) => ({ teamId: c.teamId, value: c.value })),
        p.floor,
      );
      if (best && best.value >= p.ask && !hot) {
        await this.alertNearing(clock, p, clock.openAt, now);
      }
    }
  }
}
