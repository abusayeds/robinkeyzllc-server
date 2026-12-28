import { HttpStatus, Injectable } from '@nestjs/common';
import {
  DfaOfferKind,
  DfaOfferStatus,
  DfaProfileStatus,
  Role,
} from '@prisma/client';
import { AppError } from '../../common/errors/appError';
import { PrismaService } from '../../prisma/prisma.service';
import { TIER_LABEL } from '../cap/cap.tiers';
import { cityOf } from '../draft/pick-terms';
import { DfaContextService, type LeagueClock } from './dfa-context.service';
import { DfaOffersService, FUNDING_LABEL } from './dfa-offers.service';
import { DfaTradesService } from './dfa-trades.service';

/**
 * V8 item 1: the free agency mode and why, for the page header:
 * "Offseason free agency" before the league's Start of Regular Season,
 * "In-season rules since Jan 8" from it. Null once free agency has closed.
 */
export function modeLabel(clock: LeagueClock): string | null {
  if (clock.phase === 'closed') return null;
  if (clock.phase === 'inSeason') {
    const since = clock.inSeasonAt.toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      timeZone: 'America/New_York',
    });
    return `In-season rules since ${since}`;
  }
  return 'Offseason free agency';
}

/**
 * §15 visibility. While a player is on the market every owner sees his asking
 * range and breakdown card, and each team its own offers; nobody (not even the
 * commissioner or Super Admin) sees anything else live. After he signs, the
 * Signed Players tab shows his deal and a View: owners see every team's final
 * offer sorted best to worst for him (without scores) and the "why he chose"
 * note; the commissioner and Super Admin see everything.
 */
@Injectable()
export class DfaViewsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ctx: DfaContextService,
    private readonly offers: DfaOffersService,
    private readonly trades: DfaTradesService,
  ) {}

  /** Status of the league's free agency, for every page's header. */
  async status(leagueId: number, now = new Date()) {
    const clock = await this.ctx.clock(leagueId, now);
    const market = await this.prisma.dfaMarket.findUnique({
      where: {
        leagueId_seasonStartYear: {
          leagueId,
          seasonStartYear: clock.seasonStartYear,
        },
      },
      select: {
        temperature: true,
        temperaturePct: true,
        pausedAt: true,
        openedAt: true,
        inSeasonAt: true,
        closedAt: true,
      },
    });
    const mode = await this.offers.modeFor(clock);
    return {
      style: clock.style,
      seasonStartYear: clock.seasonStartYear,
      phase: clock.phase,
      mode,
      paused: clock.paused,
      pausedAt: clock.pausedAt,
      // The temperature is announced in the news when the moratorium opens.
      temperature: market?.temperature ?? null,
      temperaturePct: market?.temperature ? market.temperaturePct : null,
      // V8 item 1: the current mode and why, from the league's calendar.
      modeLabel: modeLabel(clock),
      dates: {
        ownWindowAt: clock.ownWindowAt,
        moratoriumAt: clock.moratoriumAt,
        openAt: clock.openAt,
        inSeasonAt: clock.inSeasonAt,
        closesAt: clock.closesAt,
        complianceAt: clock.complianceAt,
        optionDeadlineAt: clock.optionDeadlineAt,
        qoDeadlineAt: clock.qoDeadlineAt,
      },
      moratoriumHours: clock.moratoriumHours,
      faCloses: clock.faCloses,
    };
  }

  /**
   * The free agency page: every player on the market with his asking range
   * and breakdown card, his rank (read-only, from the Super Admin import) and,
   * when a team is given, that team's own offer.
   */
  async board(
    leagueId: number,
    userId: number,
    teamId: number | null,
    now = new Date(),
  ) {
    const clock = await this.ctx.requireDynamic(leagueId, now);
    if (teamId) await this.offers.assertTeamMember(leagueId, teamId, userId);
    const market = await this.prisma.dfaMarket.findUnique({
      where: {
        leagueId_seasonStartYear: {
          leagueId,
          seasonStartYear: clock.seasonStartYear,
        },
      },
      select: { id: true },
    });
    const status = await this.status(leagueId, now);
    const teamFinances = teamId
      ? await this.teamFinances(leagueId, teamId, clock.seasonStartYear)
      : null;
    if (!market) return { status, teamFinances, players: [] };

    const profiles = await this.prisma.dfaProfile.findMany({
      where: {
        marketId: market.id,
        status: { in: [DfaProfileStatus.onMarket, DfaProfileStatus.agreed] },
      },
      orderBy: [{ rank: { sort: 'asc', nulls: 'last' } }, { ask: 'desc' }],
      select: {
        id: true,
        leaguePlayerId: true,
        status: true,
        rank: true,
        age: true,
        isTop15: true,
        minimumTrack: true,
        isRestricted: true,
        homeTeamId: true,
        yearsWanted: true,
        wantsOption: true,
        rangeLow: true,
        rangeHigh: true,
        ask: true,
        minSalary: true,
        yearsWithTeam: true,
        homeHasBird: true,
        nearingAlertAt: true,
        decisionAt: true,
        chosenOfferId: true,
        leaguePlayer: {
          select: {
            player: {
              select: { id: true, name: true, position: true, headshot: true },
            },
          },
        },
      },
    });

    const own = teamId
      ? await this.prisma.dfaOffer.findMany({
          where: {
            leagueId,
            teamId,
            seasonStartYear: clock.seasonStartYear,
            kind: { in: [DfaOfferKind.freeAgency, DfaOfferKind.ownWindow] },
          },
          orderBy: { id: 'desc' },
        })
      : [];
    const ownByPlayer = new Map<number, (typeof own)[number]>();
    for (const o of own) {
      // The free agency row wins over the own-window one it carried over.
      const cur = ownByPlayer.get(o.leaguePlayerId);
      if (!cur || o.kind === DfaOfferKind.freeAgency)
        ownByPlayer.set(o.leaguePlayerId, o);
    }

    // Agreed deals are announced in the news, so their team is public.
    const chosenIds = profiles
      .map((p) => p.chosenOfferId)
      .filter((x): x is number => !!x);
    const chosen = chosenIds.length
      ? await this.prisma.dfaOffer.findMany({
          where: { id: { in: chosenIds } },
          select: {
            id: true,
            team: { select: { id: true, name: true, abbr: true, logo: true } },
          },
        })
      : [];
    const chosenTeam = new Map(chosen.map((c) => [c.id, c.team]));
    const teams = await this.prisma.team.findMany({
      where: { leagueId },
      select: { id: true, name: true, abbr: true, logo: true },
    });
    const teamById = new Map(teams.map((t) => [t.id, t]));

    // V8 item 6: a team's own free agents get their own section, with the
    // exact ask, during the own window and the moratorium. Once free agency
    // opens they join everyone else (still marked as the team's own).
    const ownSection =
      clock.phase === 'ownWindow' || clock.phase === 'moratorium';
    const ownAsks =
      teamId && ownSection
        ? await this.offers.homeAsks(
            teamId,
            profiles.filter((p) => p.homeTeamId === teamId),
          )
        : new Map<number, number>();

    const players = profiles.map((p) => {
      const o = ownByPlayer.get(p.leaguePlayerId);
      const home = p.homeTeamId ? (teamById.get(p.homeTeamId) ?? null) : null;
      const isOwn = !!teamId && p.homeTeamId === teamId;
      return {
        profileId: p.id,
        leaguePlayerId: p.leaguePlayerId,
        player: p.leaguePlayer.player,
        status: p.status,
        rank: p.rank,
        age: p.age,
        minimumTrack: p.minimumTrack,
        isRestricted: p.isRestricted,
        homeTeam: home,
        askingRange: { low: p.rangeLow, high: p.rangeHigh },
        // The 5th year is only his own team's to offer, so only it sees "4–5".
        wants: wantsView(p, isOwn && home ? cityOf(home.name) : null),
        isOwn,
        // Only his own team ever sees the exact ask (what it pays to meet
        // it, as Re-sign fills it); everyone else, the range.
        exactAsk: isOwn ? (ownAsks.get(p.id) ?? null) : null,
        birdYears: isOwn && p.homeHasBird ? p.yearsWithTeam : null,
        // A nearing alert is sent to the teams in talks only; each team sees
        // it on its own offer, never on the board.
        agreedWith:
          p.status === DfaProfileStatus.agreed && p.chosenOfferId
            ? (chosenTeam.get(p.chosenOfferId) ?? null)
            : null,
        myOffer: o
          ? {
              ...this.offers.ownView(o),
              fundingLabel: FUNDING_LABEL[o.funding],
              nearingDecision:
                !!p.nearingAlertAt && !!p.decisionAt && p.decisionAt > now,
              decisionAt:
                !!p.nearingAlertAt && p.decisionAt && p.decisionAt > now
                  ? p.decisionAt
                  : null,
            }
          : null,
      };
    });
    return { status, teamFinances, players };
  }

  /**
   * V6 (page 16, screen fix 6): the team's money on the free agency page,
   * as the Trade Center card shows it: cap space, room under the tax and
   * each apron, and the roster. Agreed-but-unsigned deals count (§5).
   */
  async teamFinances(
    leagueId: number,
    teamId: number,
    seasonStartYear: number,
  ) {
    const pos = await this.ctx.teamPosition(leagueId, teamId, seasonStartYear);
    const team = await this.prisma.team.findUnique({
      where: { id: teamId },
      select: { name: true, abbr: true, logo: true },
    });
    const line = (label: string, limit: number, salary: number) => ({
      label,
      limit,
      room: limit - salary,
    });
    return {
      teamId,
      name: team?.name ?? '',
      abbr: team?.abbr ?? '',
      logo: team?.logo ?? null,
      tier: pos.tier,
      tierLabel: TIER_LABEL[pos.tier],
      payroll: pos.payroll,
      capSpace: Math.max(0, pos.cap.salaryCap - pos.payroll),
      // Cap holds count against the cap only; the tax and aprons read the
      // payroll without them.
      lines: [
        line('Salary cap', pos.cap.salaryCap, pos.payroll),
        line('Luxury tax', pos.cap.luxuryTax, pos.taxPayroll),
        line('First apron', pos.cap.firstApron, pos.taxPayroll),
        line('Second apron', pos.cap.secondApron, pos.taxPayroll),
      ],
      roster: {
        count: pos.rosterCount + pos.agreedStandard,
        max: pos.maxRoster,
      },
      twoWay: { count: pos.twoWayCount + pos.agreedTwoWay, max: pos.maxTwoWay },
      hardCap: pos.hardCap,
    };
  }

  /** One team's offers across the market, for its "My offers" list. */
  async myOffers(
    leagueId: number,
    teamId: number,
    userId: number,
    now = new Date(),
  ) {
    const clock = await this.ctx.requireDynamic(leagueId, now);
    await this.offers.assertTeamMember(leagueId, teamId, userId);
    const rows = await this.prisma.dfaOffer.findMany({
      where: {
        leagueId,
        teamId,
        seasonStartYear: {
          in: [clock.seasonStartYear, clock.seasonStartYear - 1],
        },
      },
      orderBy: { updatedAt: 'desc' },
      include: {
        leaguePlayer: {
          select: {
            player: { select: { id: true, name: true, position: true } },
          },
        },
        profile: { select: { nearingAlertAt: true, decisionAt: true } },
      },
    });
    return rows.map((o) => ({
      ...this.offers.ownView(o),
      fundingLabel: FUNDING_LABEL[o.funding],
      isSignAndTrade: o.isSignAndTrade,
      sntTradeId: o.sntTradeId,
      leaguePlayerId: o.leaguePlayerId,
      player: o.leaguePlayer.player,
      seasonStartYear: o.seasonStartYear,
      nearingDecision:
        !!o.profile?.nearingAlertAt &&
        !!o.profile.decisionAt &&
        o.profile.decisionAt > now,
    }));
  }

  /** Signed Players tab: every player signed through this free agency. */
  async signed(leagueId: number, now = new Date()) {
    const clock = await this.ctx.requireDynamic(leagueId, now);
    const markets = await this.prisma.dfaMarket.findMany({
      where: { leagueId, seasonStartYear: { lte: clock.seasonStartYear } },
      orderBy: { seasonStartYear: 'desc' },
      select: { id: true, seasonStartYear: true },
    });
    const profiles = await this.prisma.dfaProfile.findMany({
      where: {
        marketId: { in: markets.map((m) => m.id) },
        status: DfaProfileStatus.signed,
      },
      orderBy: { decidedAt: 'desc' },
      select: {
        id: true,
        marketId: true,
        leaguePlayerId: true,
        decidedAt: true,
        chosenOfferId: true,
        leaguePlayer: {
          select: {
            player: {
              select: { id: true, name: true, position: true, headshot: true },
            },
          },
        },
      },
    });
    const season = new Map(markets.map((m) => [m.id, m.seasonStartYear]));
    const deals = await Promise.all(
      profiles.map((p) =>
        this.dealOf(leagueId, p.leaguePlayerId, p.chosenOfferId),
      ),
    );
    return profiles.map((p, i) => ({
      profileId: p.id,
      seasonStartYear: season.get(p.marketId),
      leaguePlayerId: p.leaguePlayerId,
      player: p.leaguePlayer.player,
      decidedAt: p.decidedAt,
      deal: deals[i],
    }));
  }

  /** The contract he signed: the chosen offer's, or his qualifying offer. */
  private async dealOf(
    leagueId: number,
    leaguePlayerId: number,
    chosenOfferId: number | null,
  ) {
    const offer = chosenOfferId
      ? await this.prisma.dfaOffer.findUnique({
          where: { id: chosenOfferId },
          select: {
            contractId: true,
            isSignAndTrade: true,
            funding: true,
            sntRightsTeamId: true,
          },
        })
      : null;
    const contract = await this.prisma.contract.findFirst({
      where: offer?.contractId
        ? { id: offer.contractId }
        : { leagueId, leaguePlayerId },
      orderBy: { id: 'desc' },
      select: {
        id: true,
        contractType: true,
        signedVia: true,
        startSeasonStartYear: true,
        endSeasonStartYear: true,
        team: { select: { id: true, name: true, abbr: true, logo: true } },
        years: {
          orderBy: { seasonStartYear: 'asc' },
          select: {
            seasonStartYear: true,
            salary: true,
            optionType: true,
            guaranteeType: true,
            guaranteedAmount: true,
          },
        },
      },
    });
    if (!contract) return null;
    // A sign-and-trade lands with Team B; the contract follows him.
    const current = await this.prisma.leaguePlayer.findUnique({
      where: { id: leaguePlayerId },
      select: {
        team: { select: { id: true, name: true, abbr: true, logo: true } },
      },
    });
    const total = contract.years.reduce((s, y) => s + y.salary, 0);
    return {
      contractId: contract.id,
      team: offer?.isSignAndTrade
        ? (current?.team ?? contract.team)
        : contract.team,
      contractType: contract.contractType,
      signedVia: contract.signedVia,
      fundingLabel: offer ? FUNDING_LABEL[offer.funding] : 'Qualifying offer',
      isSignAndTrade: offer?.isSignAndTrade ?? false,
      years: contract.years,
      total,
      length: contract.endSeasonStartYear - contract.startSeasonStartYear + 1,
    };
  }

  /** The View button. Owners: every final offer, best to worst; commissioner and Super Admin: everything. */
  async view(
    leagueId: number,
    profileId: number,
    userId: number,
    now = new Date(),
  ) {
    await this.ctx.requireDynamic(leagueId, now);
    const profile = await this.prisma.dfaProfile.findFirst({
      where: { id: profileId, leagueId },
      include: {
        leaguePlayer: {
          select: {
            player: {
              select: { id: true, name: true, position: true, birthdate: true },
            },
          },
        },
      },
    });
    if (!profile) throw new AppError(HttpStatus.NOT_FOUND, 'Player not found.');
    if (profile.status !== DfaProfileStatus.signed) {
      throw new AppError(
        HttpStatus.FORBIDDEN,
        'Offers are shown only after he signs.',
      );
    }
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { role: true },
    });
    const full =
      user?.role === Role.superAdmin ||
      (await this.offers.isCommissioner(leagueId, userId));

    const offers = await this.prisma.dfaOffer.findMany({
      where: { profileId },
      include: {
        team: { select: { id: true, name: true, abbr: true, logo: true } },
        revisions: full ? { orderBy: { seq: 'asc' } } : false,
      },
    });
    const deal = await this.dealOf(
      leagueId,
      profile.leaguePlayerId,
      profile.chosenOfferId,
    );
    const head = {
      profileId: profile.id,
      player: profile.leaguePlayer.player,
      age: profile.age,
      rank: profile.rank,
      deal,
      // The "why he chose" note.
      whyHeChose: profile.decisionNote,
      decidedAt: profile.decidedAt,
    };

    const NEVER_SHOWN: DfaOfferStatus[] = [DfaOfferStatus.withdrawn];
    if (!full) {
      // Each team's final terms (earlier revisions, counters, withdrawn offers
      // and scores are never shown to owners), best to worst for him.
      const finals = offers
        .filter(
          (o) => !NEVER_SHOWN.includes(o.status) && o.withdrawnBy !== 'team',
        )
        .sort((a, b) => b.value - a.value || a.id - b.id)
        .map((o, i) => ({
          place: i + 1,
          team: o.team,
          chosen: o.id === profile.chosenOfferId,
          funding: o.funding,
          fundingLabel: FUNDING_LABEL[o.funding],
          contractType: o.contractType,
          salaries: o.salaries,
          total: o.salaries.reduce((s, x) => s + x, 0),
          playerOption: o.playerOption,
          teamOption: o.teamOption,
          isSignAndTrade: o.isSignAndTrade,
          isOfferSheet: o.isOfferSheet,
        }));
      return { ...head, access: 'owner' as const, offers: finals };
    }

    // Commissioner and Super Admin: every offer, revision, counter, score and the full reason.
    const all = offers
      .sort((a, b) => b.value - a.value || a.id - b.id)
      .map((o) => ({
        id: o.id,
        team: o.team,
        kind: o.kind,
        status: o.status,
        chosen: o.id === profile.chosenOfferId,
        funding: o.funding,
        fundingLabel: FUNDING_LABEL[o.funding],
        contractType: o.contractType,
        salaries: o.salaries,
        total: o.salaries.reduce((s, x) => s + x, 0),
        playerOption: o.playerOption,
        teamOption: o.teamOption,
        twoWay: o.twoWay,
        value: o.value,
        aav: o.aav,
        adjustments: o.adjustments,
        offersUsed: o.offersUsed,
        burnedBridge: o.burnedBridge,
        isFinal: o.isFinal,
        reply: o.reply,
        counterAsk: o.counterAsk,
        message: o.message,
        withdrawnAt: o.withdrawnAt,
        withdrawnBy: o.withdrawnBy,
        closedReason: o.closedReason,
        isOfferSheet: o.isOfferSheet,
        isSignAndTrade: o.isSignAndTrade,
        sentAt: o.sentAt,
        agreedAt: o.agreedAt,
        signedAt: o.signedAt,
        revisions: (o.revisions ?? []).map((r) => ({
          seq: r.seq,
          event: r.event,
          status: r.status,
          salaries: r.salaries,
          playerOption: r.playerOption,
          teamOption: r.teamOption,
          funding: r.funding,
          value: r.value,
          adjustments: r.adjustments,
          counterAsk: r.counterAsk,
          note: r.note,
          at: r.createdAt,
        })),
      }));
    const trait = await this.prisma.dfaAgentTrait.findUnique({
      where: { leaguePlayerId: profile.leaguePlayerId },
      select: { odds: true },
    });
    return {
      ...head,
      access: 'full' as const,
      agent: {
        motivation: profile.motivation,
        motivationOdds: trait?.odds ?? null,
        floorPct: profile.floorPct,
        floor: profile.floor,
        ask: profile.ask,
        baseAsk: profile.baseAsk,
        patienceDays: profile.patienceDays,
        rangePosition: profile.rangePosition,
        rangeLow: profile.rangeLow,
        rangeHigh: profile.rangeHigh,
        tieBreak: profile.tieBreak,
        franchiseIcon: profile.franchiseIcon,
        yearsWanted: profile.yearsWanted,
        wantsOption: profile.wantsOption,
        marketValue: profile.marketValue,
        marketBasis: profile.marketBasis,
        agePct: profile.agePct,
        temperaturePct: profile.temperaturePct,
        bumpPct: profile.bumpPct,
        dropsApplied: profile.dropsApplied,
        isRestricted: profile.isRestricted,
        homeTeamId: profile.homeTeamId,
        homeHasBird: profile.homeHasBird,
        yearsWithTeam: profile.yearsWithTeam,
        seed: profile.seed,
      },
      offers: all,
    };
  }

  /** Accepted offers, offer sheets to match and sign-and-trade requests, in one call. */
  async inbox(
    leagueId: number,
    teamId: number,
    userId: number,
    now = new Date(),
  ) {
    const clock = await this.ctx.requireDynamic(leagueId, now);
    await this.offers.assertTeamMember(leagueId, teamId, userId);
    const sheets = await this.prisma.dfaOffer.findMany({
      where: {
        leagueId,
        matchTeamId: teamId,
        status: DfaOfferStatus.matchWindow,
      },
      select: { id: true },
    });
    const pending = await this.prisma.dfaOfferGroup.findMany({
      where: {
        leagueId,
        teamId,
        seasonStartYear: clock.seasonStartYear,
        pendingOfferId: { not: null },
      },
      select: {
        id: true,
        pendingOfferId: true,
        pendingDeadline: true,
        timeoutDefault: true,
      },
    });
    return {
      offerSheetIds: sheets.map((s) => s.id),
      priorityPending: pending,
      signAndTradeRequests: await this.trades.requestsFor(leagueId, teamId),
    };
  }
}

/**
 * V8 item 6 — the years he wants as the board shows them, by age (DFA spec):
 * 4 at 26 and under, 4–5 at 27–30 (the 5th only from his own team with Bird
 * rights, shown to that team only), 3 at 31–33, 2 at 34–36, 1–2 at 37 and up. A 37+ player's own draw
 * stays hidden, so the board shows 1–2. Minimum track: 1–2 years.
 */
export function wantsView(
  p: {
    age: number;
    minimumTrack: boolean;
    homeHasBird: boolean;
    wantsOption: boolean;
  },
  homeCity: string | null,
) {
  const range = (
    min: number,
    max: number,
    fifthOnlyFrom: string | null = null,
  ) => ({
    min,
    max,
    playerOption: p.wantsOption,
    fifthOnlyFrom,
  });
  if (p.minimumTrack) return { ...range(1, 2), playerOption: false };
  if (p.age <= 26) return range(4, 4);
  if (p.age <= 30)
    return p.homeHasBird && homeCity ? range(4, 5, homeCity) : range(4, 4);
  if (p.age <= 33) return range(3, 3);
  if (p.age <= 36) return range(2, 2);
  return range(1, 2);
}
