import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import {
  ContractSource,
  ContractType,
  DeadMoneyKind,
  HardCapTrigger,
  LeaguePlayerStatus,
  LeagueRole,
  NewsItemSource,
  NewsItemType,
  NotificationType,
  RosterSlotType,
  SignedVia,
  WaiverClaimStatus,
  WaiverPriorityMode,
  WaiverStatus,
} from '@prisma/client';
import { AppError } from '../../common/errors/appError';
import { PrismaService } from '../../prisma/prisma.service';
import { CapService } from '../cap/cap.service';
import { HardCapService } from '../cap/hard-cap.service';
import { DpeService } from '../dpe/dpe.service';
import { FreeAgencyService } from '../free-agency/free-agency.service';
import { NewsPublisher } from '../news/news.publisher';
import { NotificationService } from '../notification/notification.service';
import { StandingsService } from '../scoring/standings.service';
import {
  CLAIM_ROUTES,
  ROUTE_LABEL,
  checkClaim,
  claimIsLegal,
  priorityOrder,
  type ClaimCheck,
} from './waivers.rules';
import { leagueYearsOfService, serviceYearsFor } from '../league/service-years';

const money = (value: number) => `$${value.toLocaleString('en-US')}`;

/** Rule 4.2 — the hard cap a claim's route triggers. */
const ROUTE_TRIGGER: Partial<Record<SignedVia, HardCapTrigger>> = {
  nonTaxpayerMle: HardCapTrigger.nonTaxpayerMleTradeOrClaim,
  biAnnualException: HardCapTrigger.biAnnualException,
  taxpayerMle: HardCapTrigger.taxpayerMle,
};

const WAIVER_SELECT = {
  id: true,
  leagueId: true,
  teamId: true,
  playerId: true,
  leaguePlayerId: true,
  seasonStartYear: true,
  status: true,
  clearsAt: true,
  resolvedAt: true,
  createdAt: true,
  contractId: true,
  slotType: true,
  birdYears: true,
  deadMoneyTotal: true,
  isStretched: true,
  claimedByTeamId: true,
  team: { select: { id: true, name: true, abbr: true, logo: true } },
  claimedBy: { select: { id: true, name: true, abbr: true, logo: true } },
  player: {
    select: {
      id: true,
      name: true,
      position: true,
      headshot: true,
      yearsOfService: true,
      yearsOfServiceOverride: true,
      draftYear: true,
    },
  },
} as const;

/**
 * Rule 10.13 — the waiver period, claims and how they are awarded.
 *
 * Waiving (Rules 10.14 and 10.15) is in `WaiveService`; it puts the player on
 * waivers. This takes it from there: teams claim him while he is on waivers,
 * and when the period ends the claim with the highest priority that is still
 * legal wins. The winner takes on his contract and the waiving team's dead
 * money for him is cleared. With no legal claim he clears waivers and becomes
 * a free agent, and his Bird years reset (Rule 9.5).
 */
@Injectable()
export class WaiversService {
  private readonly logger = new Logger(WaiversService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly freeAgency: FreeAgencyService,
    private readonly cap: CapService,
    private readonly hardCap: HardCapService,
    private readonly dpe: DpeService,
    private readonly standings: StandingsService,
    private readonly news: NewsPublisher,
    private readonly notifications: NotificationService,
  ) {}

  // ------------------------------------------------------------------
  // Reading
  // ------------------------------------------------------------------

  /**
   * The waiver wire: everyone on waivers now, what each would cost, and for
   * the viewer's team which routes would work. Claims are private to the
   * team that made them; the commissioner sees how many each player has.
   */
  async wire(leagueId: number, userId: number, teamId?: number) {
    const role = await this.roleOf(leagueId, userId);
    const isCommissioner =
      role === LeagueRole.commissioner || role === LeagueRole.coCommissioner;

    if (teamId) await this.assertMayManage(leagueId, teamId, userId);

    const [open, recent, settings, priority] = await Promise.all([
      this.prisma.waiver.findMany({
        where: { leagueId, status: WaiverStatus.onWaivers },
        select: {
          ...WAIVER_SELECT,
          claims: {
            select: {
              id: true,
              teamId: true,
              signedVia: true,
              status: true,
              createdAt: true,
            },
          },
        },
        orderBy: { clearsAt: 'asc' },
      }),
      this.prisma.waiver.findMany({
        where: {
          leagueId,
          status: { in: [WaiverStatus.claimed, WaiverStatus.cleared] },
          clearsAt: { not: null },
          resolvedAt: { gte: new Date(Date.now() - 14 * 24 * 3600 * 1000) },
        },
        select: WAIVER_SELECT,
        orderBy: { resolvedAt: 'desc' },
        take: 20,
      }),
      this.settingsOf(leagueId),
      this.priority(leagueId),
    ]);

    const players: Record<string, unknown>[] = [];
    for (const waiver of open) {
      const contract = await this.contractOf(
        waiver.contractId,
        waiver.seasonStartYear,
      );
      const mine = teamId
        ? (waiver.claims.find(
            (claim) =>
              claim.teamId === teamId &&
              claim.status === WaiverClaimStatus.pending,
          ) ?? null)
        : null;

      const routes =
        teamId && !mine
          ? await this.routesFor(leagueId, waiver, contract, teamId)
          : null;

      players.push({
        waiverId: waiver.id,
        leaguePlayerId: waiver.leaguePlayerId,
        player: waiver.player,
        waivedBy: waiver.team,
        waivedAt: waiver.createdAt,
        clearsAt: waiver.clearsAt,
        contract,
        deadMoneyTotal: waiver.deadMoneyTotal,
        isStretched: waiver.isStretched,
        claimCount: isCommissioner
          ? waiver.claims.filter((c) => c.status === WaiverClaimStatus.pending)
              .length
          : null,
        myClaim: mine
          ? {
              id: mine.id,
              route: mine.signedVia,
              routeLabel: ROUTE_LABEL[mine.signedVia] ?? mine.signedVia,
              status: mine.status,
              createdAt: mine.createdAt,
            }
          : null,
        routes,
      });
    }

    return {
      periodHours: settings.waiverPeriodHours,
      priorityMode: settings.waiverPriority,
      priority,
      players,
      recent: recent.map((waiver) => ({
        waiverId: waiver.id,
        player: waiver.player,
        waivedBy: waiver.team,
        result: waiver.status,
        claimedBy: waiver.claimedBy,
        resolvedAt: waiver.resolvedAt,
        deadMoneyTotal: waiver.deadMoneyTotal,
      })),
    };
  }

  /** Rule 2.8 — the league's waiver order, highest priority first. */
  async priority(leagueId: number) {
    const settings = await this.settingsOf(leagueId);
    const { seasonStartYear } = await this.standings.seasonOf(leagueId);

    let table = await this.standings.table(leagueId, seasonStartYear);
    // Before anyone has played this season, last season's record decides,
    // as the NBA does before its own season starts.
    const played = table.some((row) => row.w + row.l + row.t > 0);
    if (!played) {
      const last = await this.standings.table(leagueId, seasonStartYear - 1);
      if (last.some((row) => row.w + row.l + row.t > 0)) table = last;
    }

    const order = priorityOrder(
      settings.waiverPriority,
      settings.waiverOrder,
      table.map((row) => row.id),
    );
    const byId = new Map(table.map((row) => [row.id, row]));
    return order.map((id, index) => {
      const row = byId.get(id)!;
      return {
        rank: index + 1,
        teamId: id,
        name: row.team,
        abbr: row.abbr,
        logo: row.logo,
        record: `${row.w}-${row.l}${row.t ? `-${row.t}` : ''}`,
      };
    });
  }

  // ------------------------------------------------------------------
  // Claiming
  // ------------------------------------------------------------------

  async claim(
    leagueId: number,
    waiverId: number,
    teamId: number,
    route: SignedVia,
    userId: number,
  ) {
    await this.assertMayManage(leagueId, teamId, userId);

    if (!CLAIM_ROUTES.includes(route)) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'A claim is paid with cap room or an exception.',
      );
    }

    const waiver = await this.findOpen(leagueId, waiverId);
    const contract = await this.contractOf(
      waiver.contractId,
      waiver.seasonStartYear,
    );
    const checks = await this.evaluate(
      leagueId,
      waiver,
      contract,
      teamId,
      route,
    );
    if (!claimIsLegal(checks)) {
      const failed = checks.filter((check) => !check.pass);
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        failed.map((check) => check.detail ?? check.label).join(' '),
      );
    }

    const existing = await this.prisma.waiverClaim.findUnique({
      where: { waiverId_teamId: { waiverId, teamId } },
      select: { id: true, status: true },
    });
    if (existing?.status === WaiverClaimStatus.pending) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'This team already has a claim on him.',
      );
    }

    const claim = existing
      ? await this.prisma.waiverClaim.update({
          where: { id: existing.id },
          data: {
            signedVia: route,
            status: WaiverClaimStatus.pending,
            reason: null,
            userId,
            resolvedAt: null,
            createdAt: new Date(),
          },
        })
      : await this.prisma.waiverClaim.create({
          data: { leagueId, waiverId, teamId, userId, signedVia: route },
        });

    return {
      id: claim.id,
      playerName: waiver.player.name,
      clearsAt: waiver.clearsAt,
    };
  }

  async withdraw(leagueId: number, claimId: number, userId: number) {
    const claim = await this.prisma.waiverClaim.findFirst({
      where: { id: claimId, leagueId },
      select: {
        id: true,
        teamId: true,
        status: true,
        waiver: {
          select: { status: true, player: { select: { name: true } } },
        },
      },
    });
    if (!claim) throw new AppError(HttpStatus.NOT_FOUND, 'Claim not found');
    await this.assertMayManage(leagueId, claim.teamId, userId);
    if (
      claim.status !== WaiverClaimStatus.pending ||
      claim.waiver.status !== WaiverStatus.onWaivers
    ) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'Only a pending claim can be withdrawn.',
      );
    }
    await this.prisma.waiverClaim.update({
      where: { id: claimId },
      data: { status: WaiverClaimStatus.withdrawn, resolvedAt: new Date() },
    });
    return { playerName: claim.waiver.player.name };
  }

  // ------------------------------------------------------------------
  // Resolving
  // ------------------------------------------------------------------

  /** Every waiver period that has ended, in every league. */
  @Cron(CronExpression.EVERY_5_MINUTES, { name: 'waiver-period' })
  async processDue(leagueId?: number) {
    const due = await this.prisma.waiver.findMany({
      where: {
        status: WaiverStatus.onWaivers,
        clearsAt: { lte: new Date() },
        ...(leagueId ? { leagueId } : {}),
      },
      select: { id: true },
      orderBy: { clearsAt: 'asc' },
    });
    const results: Awaited<ReturnType<WaiversService['resolve']>>[] = [];
    for (const row of due) {
      try {
        results.push(await this.resolve(row.id));
      } catch (error) {
        this.logger.error(
          `Waiver ${row.id} could not be resolved`,
          error as Error,
        );
      }
    }
    return results;
  }

  /**
   * Awards the waiver to the highest-priority claim that is still legal, or
   * clears him to free agency. Each claim is checked again here: a team's
   * room can change between claiming and the end of the period.
   */
  async resolve(waiverId: number) {
    const waiver = await this.prisma.waiver.findUniqueOrThrow({
      where: { id: waiverId },
      select: {
        ...WAIVER_SELECT,
        claims: {
          where: { status: WaiverClaimStatus.pending },
          select: { id: true, teamId: true, signedVia: true },
        },
      },
    });
    if (waiver.status !== WaiverStatus.onWaivers) {
      return {
        waiverId,
        result: waiver.status,
        claimedByTeamId: waiver.claimedByTeamId,
      };
    }

    const contract = await this.contractOf(
      waiver.contractId,
      waiver.seasonStartYear,
    );
    const order = (await this.priority(waiver.leagueId)).map(
      (row) => row.teamId,
    );
    const rankOf = (teamId: number) => {
      const index = order.indexOf(teamId);
      return index === -1 ? Number.MAX_SAFE_INTEGER : index;
    };
    const claims = [...waiver.claims].sort(
      (a, b) => rankOf(a.teamId) - rankOf(b.teamId),
    );

    const losing = new Map<number, string>();
    let winner: (typeof claims)[number] | null = null;
    for (const claim of claims) {
      if (winner) {
        losing.set(claim.id, 'A team with higher waiver priority claimed him.');
        continue;
      }
      const checks = await this.evaluate(
        waiver.leagueId,
        waiver,
        contract,
        claim.teamId,
        claim.signedVia,
      );
      if (claimIsLegal(checks)) {
        winner = claim;
      } else {
        losing.set(
          claim.id,
          'The claim was no longer legal when waivers ended: ' +
            checks
              .filter((check) => !check.pass)
              .map((check) => check.detail ?? check.label)
              .join(' '),
        );
      }
    }

    if (winner) {
      await this.award(waiver, contract, winner, losing);
    } else {
      await this.clear(waiver, losing);
    }

    await this.notifyResult(waiver, winner, losing);

    return {
      waiverId,
      result: winner ? WaiverStatus.claimed : WaiverStatus.cleared,
      claimedByTeamId: winner?.teamId ?? null,
    };
  }

  private async award(
    waiver: WaiverRow,
    contract: ContractView,
    winner: { id: number; teamId: number; signedVia: SignedVia },
    losing: Map<number, string>,
  ) {
    const now = new Date();
    const team = await this.prisma.team.findUniqueOrThrow({
      where: { id: winner.teamId },
      select: { id: true, name: true, abbr: true, logo: true },
    });
    const capYear = await this.cap.forLeague(
      waiver.leagueId,
      waiver.seasonStartYear,
    );

    await this.prisma.$transaction(async (tx) => {
      // Guard against a second run resolving the same waiver.
      const lock = await tx.waiver.updateMany({
        where: { id: waiver.id, status: WaiverStatus.onWaivers },
        data: {
          status: WaiverStatus.claimed,
          claimedByTeamId: winner.teamId,
          resolvedAt: now,
        },
      });
      if (lock.count === 0) return;

      const isTwoWay = contract.contractType === ContractType.twoWay;
      let contractId: number | null = null;
      if (contract.years.length > 0) {
        const created = await tx.contract.create({
          data: {
            leagueId: waiver.leagueId,
            leaguePlayerId: waiver.leaguePlayerId!,
            teamId: winner.teamId,
            contractType: contract.contractType,
            signedVia: winner.signedVia,
            source: ContractSource.waiverClaim,
            signedSeasonStartYear: waiver.seasonStartYear,
            startSeasonStartYear: contract.years[0].seasonStartYear,
            endSeasonStartYear:
              contract.years[contract.years.length - 1].seasonStartYear,
            rfaOnExpiry: contract.rfaOnExpiry,
            draftRound: contract.draftRound,
            draftPick: contract.draftPick,
            years: {
              create: contract.years.map((year) => ({
                seasonStartYear: year.seasonStartYear,
                salary: year.salary,
                capHit: year.capHit,
                optionType: year.optionType,
                guaranteeType: year.guaranteeType,
                guaranteedAmount: year.guaranteedAmount,
                optionDecision: year.optionDecision,
                optionDecidedAt: year.optionDecidedAt,
                optionAutoDecided: year.optionAutoDecided,
              })),
            },
          },
          select: { id: true },
        });
        contractId = created.id;
      }

      // The claim clears the dead cap: the waiving team no longer owes what
      // the claiming team has taken on.
      await tx.deadMoney.deleteMany({
        where: {
          leagueId: waiver.leagueId,
          teamId: waiver.teamId,
          playerId: waiver.playerId,
          kind: DeadMoneyKind.waiver,
          seasonStartYear: { gte: waiver.seasonStartYear },
        },
      });

      // Rule 9.4 — Bird years continue with the claiming team.
      await tx.leaguePlayer.update({
        where: { id: waiver.leaguePlayerId! },
        data: {
          teamId: winner.teamId,
          status: LeaguePlayerStatus.rostered,
          slotType: isTwoWay
            ? RosterSlotType.twoWay
            : waiver.slotType === RosterSlotType.injuredReserve
              ? RosterSlotType.injuredReserve
              : RosterSlotType.standard,
          birdYears: waiver.birdYears ?? undefined,
          birdRightsTeamId: winner.teamId,
          tradeAcquiredAt: null,
        },
      });

      const trigger = ROUTE_TRIGGER[winner.signedVia];
      if (trigger) {
        await this.hardCap.apply({
          leagueId: waiver.leagueId,
          teamId: winner.teamId,
          seasonStartYear: waiver.seasonStartYear,
          trigger,
          cap: capYear,
          note: `Claimed ${waiver.player.name} off waivers`,
          tx,
        });
      }

      if (
        winner.signedVia === SignedVia.disabledPlayerException &&
        contractId
      ) {
        const pick = await this.dpe.pickForSigning(
          waiver.leagueId,
          winner.teamId,
          {
            years: contract.years.length,
            firstYearSalary: contract.salaryThisSeason,
          },
          tx,
        );
        if (pick.id) {
          await this.dpe.markUsed(
            tx,
            pick.id,
            contractId,
            `Claimed ${waiver.player.name} off waivers (${money(contract.salaryThisSeason)})`,
          );
        }
      }

      await tx.waiverClaim.update({
        where: { id: winner.id },
        data: { status: WaiverClaimStatus.awarded, resolvedAt: now },
      });
      for (const [id, reason] of losing) {
        await tx.waiverClaim.update({
          where: { id },
          data: { status: WaiverClaimStatus.lost, reason, resolvedAt: now },
        });
      }

      await this.news.publishPlayerMove(tx, {
        leagueId: waiver.leagueId,
        type: NewsItemType.claim,
        sourceType: NewsItemSource.waiverClaim,
        sourceId: winner.id,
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
          name: waiver.player.name,
          position: waiver.player.position,
          salary: isTwoWay ? 0 : contract.salaryThisSeason,
          throughSeasonStartYear:
            contract.years.at(-1)?.seasonStartYear ?? null,
        },
        summary:
          `Claimed off waivers from ${waiver.team.name} using ${ROUTE_LABEL[winner.signedVia] ?? winner.signedVia}.` +
          (waiver.deadMoneyTotal > 0
            ? ` ${waiver.team.name}'s ${money(waiver.deadMoneyTotal)} of dead cap is cleared.`
            : ''),
      });
    });
  }

  private async clear(waiver: WaiverRow, losing: Map<number, string>) {
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      const lock = await tx.waiver.updateMany({
        where: { id: waiver.id, status: WaiverStatus.onWaivers },
        data: { status: WaiverStatus.cleared, resolvedAt: now },
      });
      if (lock.count === 0) return;

      // Rule 9.5 — clearing waivers unclaimed resets his Bird years.
      if (waiver.leaguePlayerId) {
        await tx.leaguePlayer.update({
          where: { id: waiver.leaguePlayerId },
          data: {
            teamId: null,
            status: LeaguePlayerStatus.freeAgent,
            birdYears: 0,
            birdRightsTeamId: null,
          },
        });
      }
      for (const [id, reason] of losing) {
        await tx.waiverClaim.update({
          where: { id },
          data: { status: WaiverClaimStatus.lost, reason, resolvedAt: now },
        });
      }
    });
  }

  private async notifyResult(
    waiver: WaiverRow,
    winner: { teamId: number } | null,
    losing: Map<number, string>,
  ) {
    const lostClaims = losing.size
      ? await this.prisma.waiverClaim.findMany({
          where: { id: { in: [...losing.keys()] } },
          select: { id: true, teamId: true },
        })
      : [];
    const teamIds = [
      waiver.teamId,
      ...(winner ? [winner.teamId] : []),
      ...lostClaims.map((c) => c.teamId),
    ];
    const members = await this.prisma.teamMember.findMany({
      where: { leagueId: waiver.leagueId, teamId: { in: teamIds } },
      select: { userId: true, teamId: true },
    });
    const winnerName = winner
      ? (
          await this.prisma.team.findUnique({
            where: { id: winner.teamId },
            select: { name: true },
          })
        )?.name
      : null;
    const name = waiver.player.name;
    const messages = members.map((member) => {
      let title: string;
      let detail: string;
      if (member.teamId === waiver.teamId) {
        title = winner ? `${name} was claimed` : `${name} cleared waivers`;
        detail = winner
          ? `${winnerName} claimed ${name} and took on his contract.` +
            (waiver.deadMoneyTotal > 0
              ? ` Your ${money(waiver.deadMoneyTotal)} of dead cap for him is cleared.`
              : '')
          : `Nobody claimed ${name}. He is now a free agent and your dead cap for him stays.`;
      } else if (winner && member.teamId === winner.teamId) {
        title = `You claimed ${name}`;
        detail = `${name} is on your roster with the contract he was waived on.`;
      } else {
        const claim = lostClaims.find((c) => c.teamId === member.teamId);
        title = `Your claim on ${name} did not win`;
        detail = claim ? (losing.get(claim.id) ?? '') : '';
      }
      return {
        userId: member.userId,
        leagueId: waiver.leagueId,
        type: NotificationType.waiverResult,
        title,
        detail,
        link: '/league/waivers',
      };
    });
    try {
      await this.notifications.notifyMany(messages);
    } catch (error) {
      this.logger.warn(
        `Waiver ${waiver.id} notifications failed: ${String(error)}`,
      );
    }
  }

  // ------------------------------------------------------------------
  // Helpers
  // ------------------------------------------------------------------

  /** Every route, judged for one team, so the claim form can grey out the ones that fail. */
  private async routesFor(
    leagueId: number,
    waiver: WaiverRow,
    contract: ContractView,
    teamId: number,
  ) {
    const isTwoWay = contract.contractType === ContractType.twoWay;
    const routes = isTwoWay ? [SignedVia.capSpace] : CLAIM_ROUTES;
    const out: {
      route: SignedVia;
      label: string;
      legal: boolean;
      checks: ClaimCheck[];
    }[] = [];
    for (const route of routes) {
      const checks = await this.evaluate(
        leagueId,
        waiver,
        contract,
        teamId,
        route,
      );
      out.push({
        route,
        label: isTwoWay ? 'Two-way slot' : (ROUTE_LABEL[route] ?? route),
        legal: claimIsLegal(checks),
        checks,
      });
    }
    return out;
  }

  private async evaluate(
    leagueId: number,
    waiver: WaiverRow,
    contract: ContractView,
    teamId: number,
    route: SignedVia,
  ): Promise<ClaimCheck[]> {
    const context = await this.freeAgency.capContextFor(leagueId, teamId);
    const capYear = await this.cap.forLeague(leagueId, context.seasonStartYear);
    const [hard, minimumSalary, dpe] = await Promise.all([
      this.hardCap.forTeam(leagueId, teamId, context.seasonStartYear, capYear),
      this.cap.minimumSalary(
        context.salaryCap,
        leagueYearsOfService(
          waiver.player,
          await serviceYearsFor(this.prisma, leagueId),
        ),
      ),
      route === SignedVia.disabledPlayerException
        ? this.dpe.pickForSigning(leagueId, teamId, {
            years: contract.years.length,
            firstYearSalary: contract.salaryThisSeason,
          })
        : Promise.resolve(null),
    ]);

    return checkClaim(
      {
        route,
        salary: contract.salaryThisSeason,
        yearsLeft: contract.years.length,
        isTwoWay: contract.contractType === ContractType.twoWay,
        ownTeam: teamId === waiver.teamId,
      },
      {
        capIsSet: context.capIsSet,
        salaryCap: context.salaryCap,
        committed: context.committed,
        capHolds: context.capHolds,
        firstApron: context.firstApron,
        secondApron: context.secondApron,
        minimumSalary,
        rosterCount: context.rosterCount,
        maxRosterSize: context.maxRosterSize,
        twoWayCount: context.twoWayCount,
        maxTwoWay: context.maxTwoWay,
        exceptions: context.exceptions,
        hardCap: hard
          ? {
              amount: hard.amount,
              label: `${hard.apron === 'firstApron' ? 'First' : 'Second'} Apron hard cap`,
            }
          : null,
        dpeProblem: dpe
          ? dpe.id
            ? null
            : (dpe.problem ?? 'No Disabled Player Exception covers him.')
          : null,
      },
    );
  }

  /** The contract he was waived from, from this season on. */
  private async contractOf(contractId: number | null, seasonStartYear: number) {
    const contract = contractId
      ? await this.prisma.contract.findUnique({
          where: { id: contractId },
          select: {
            contractType: true,
            rfaOnExpiry: true,
            draftRound: true,
            draftPick: true,
            years: {
              where: { seasonStartYear: { gte: seasonStartYear } },
              orderBy: { seasonStartYear: 'asc' },
              select: {
                seasonStartYear: true,
                salary: true,
                capHit: true,
                optionType: true,
                guaranteeType: true,
                guaranteedAmount: true,
                optionDecision: true,
                optionDecidedAt: true,
                optionAutoDecided: true,
              },
            },
          },
        })
      : null;

    const years = contract?.years ?? [];
    const thisSeason =
      years.find((year) => year.seasonStartYear === seasonStartYear) ??
      years[0];
    return {
      contractType: contract?.contractType ?? ContractType.standard,
      rfaOnExpiry: contract?.rfaOnExpiry ?? false,
      draftRound: contract?.draftRound ?? null,
      draftPick: contract?.draftPick ?? null,
      years,
      salaryThisSeason: thisSeason?.capHit ?? 0,
      total: years.reduce((sum, year) => sum + year.salary, 0),
    };
  }

  private async findOpen(leagueId: number, waiverId: number) {
    const waiver = await this.prisma.waiver.findFirst({
      where: { id: waiverId, leagueId },
      select: WAIVER_SELECT,
    });
    if (!waiver) throw new AppError(HttpStatus.NOT_FOUND, 'Waiver not found');
    if (
      waiver.status !== WaiverStatus.onWaivers ||
      !waiver.clearsAt ||
      waiver.clearsAt <= new Date()
    ) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        `${waiver.player.name} is no longer on waivers.`,
      );
    }
    return waiver;
  }

  private async settingsOf(leagueId: number) {
    const settings = await this.prisma.leagueSettings.findUnique({
      where: { leagueId },
      select: {
        waiverPeriodHours: true,
        waiverPriority: true,
        waiverOrder: true,
      },
    });
    return {
      waiverPeriodHours: settings?.waiverPeriodHours ?? 48,
      waiverPriority:
        settings?.waiverPriority ?? WaiverPriorityMode.reverseStandings,
      waiverOrder: settings?.waiverOrder ?? [],
    };
  }

  private async roleOf(leagueId: number, userId: number) {
    const membership = await this.prisma.leagueMember.findUnique({
      where: { userId_leagueId: { userId, leagueId } },
      select: { role: true },
    });
    return membership?.role ?? null;
  }

  /** The team's owner or co-owner, or a commissioner. */
  private async assertMayManage(
    leagueId: number,
    teamId: number,
    userId: number,
  ) {
    const [role, member] = await Promise.all([
      this.roleOf(leagueId, userId),
      this.prisma.teamMember.findFirst({
        where: { leagueId, teamId, userId },
        select: { id: true },
      }),
    ]);
    const isManager =
      role === LeagueRole.commissioner || role === LeagueRole.coCommissioner;
    if (!isManager && !member) {
      throw new AppError(
        HttpStatus.FORBIDDEN,
        'Only this team or a commissioner can claim for it.',
      );
    }
  }
}

type WaiverRow = Awaited<ReturnType<WaiversService['findOpen']>>;
type ContractView = Awaited<ReturnType<WaiversService['contractOf']>>;
