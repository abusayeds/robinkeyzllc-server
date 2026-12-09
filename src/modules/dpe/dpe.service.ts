import { HttpStatus, Injectable } from '@nestjs/common';
import {
  ContractType,
  DpeStatus,
  LeaguePlayerStatus,
  LeagueRole,
  NotificationType,
  Prisma,
  RosterSlotType,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AppError } from '../../common/errors/appError';
import { parseSeasonLabel } from '../../utils/season';
import { CapService } from '../cap/cap.service';
import { NotificationService } from '../notification/notification.service';
import {
  dayAfter,
  onOrAfter,
  onOrBefore,
  ruleDatesFor,
  shortDate,
} from '../league/rule-dates';
import {
  dpeAmount,
  dpeRequestState,
  dpeSigningProblem,
  isOut,
  repeatRequestProblem,
  type ActionState,
} from './dpe.rules';

const money = (value: number) => `$${value.toLocaleString('en-US')}`;

const VIEW = {
  id: true,
  leagueId: true,
  teamId: true,
  leaguePlayerId: true,
  seasonStartYear: true,
  injuryDetails: true,
  injuryDate: true,
  playerSalary: true,
  amount: true,
  status: true,
  note: true,
  decidedAt: true,
  expiresAt: true,
  usedAt: true,
  usedFor: true,
  createdAt: true,
  team: {
    select: { id: true, name: true, abbr: true, color: true, logo: true },
  },
  leaguePlayer: {
    select: {
      id: true,
      player: {
        select: {
          id: true,
          name: true,
          position: true,
          headshot: true,
          injury: {
            select: { status: true, description: true, returnDate: true },
          },
        },
      },
    },
  },
  requestedBy: { select: { id: true, name: true } },
  decidedBy: { select: { id: true, name: true } },
} satisfies Prisma.DisabledPlayerExceptionSelect;

type Client = PrismaService | Prisma.TransactionClient;

/**
 * V6 Part 4 and 3.8 — Disabled Player Exception requests, the commissioner's
 * decision on them, and the approved exceptions a team may sign with.
 */
@Injectable()
export class DpeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cap: CapService,
    private readonly notifications: NotificationService,
  ) {}

  private async seasonYear(leagueId: number) {
    const league = await this.prisma.league.findFirst({
      where: { id: leagueId, isDeleted: false },
      select: { season: true },
    });
    if (!league) throw new AppError(HttpStatus.NOT_FOUND, 'League not found');
    return parseSeasonLabel(league.season) ?? new Date().getUTCFullYear();
  }

  /** The application window: start of the league year to the deadline. */
  private async window(leagueId: number, year: number, now = new Date()) {
    const dates = await ruleDatesFor(this.prisma, leagueId, year);
    return {
      open:
        onOrAfter(dates.leagueYearStart.start, now) &&
        onOrBefore(dates.dpeApplicationDeadline.start, now),
      deadline: dates.dpeApplicationDeadline.start,
      useDeadline: dates.dpeUseDeadline.start,
    };
  }

  private async salaryThisSeason(leaguePlayerId: number, year: number) {
    const contract = await this.prisma.contract.findFirst({
      where: { leaguePlayerId, isActive: true },
      select: {
        id: true,
        teamId: true,
        contractType: true,
        years: {
          where: { seasonStartYear: year },
          select: { salary: true },
        },
      },
    });
    return {
      contract,
      salary: contract?.years[0]?.salary ?? 0,
    };
  }

  private async assertTeamHolder(
    leagueId: number,
    teamId: number,
    userId: number,
  ) {
    const [holder, membership] = await Promise.all([
      this.prisma.teamMember.findFirst({
        where: { teamId, userId, leagueId },
        select: { id: true },
      }),
      this.prisma.leagueMember.findUnique({
        where: { userId_leagueId: { userId, leagueId } },
        select: { role: true },
      }),
    ]);
    const manages =
      membership?.role === LeagueRole.commissioner ||
      membership?.role === LeagueRole.coCommissioner;
    if (!holder && !manages) {
      throw new AppError(
        HttpStatus.FORBIDDEN,
        "Only this team's owner or co-owner can apply for its exceptions.",
      );
    }
  }

  /**
   * 3.8 — the menu state for every player on a team, keyed by league player.
   * Read by the contracts action menu.
   */
  async menuStates(
    leagueId: number,
    teamId: number,
    now = new Date(),
  ): Promise<Map<number, ActionState>> {
    const year = await this.seasonYear(leagueId);
    const window = await this.window(leagueId, year, now);

    const [players, requests] = await Promise.all([
      this.prisma.leaguePlayer.findMany({
        where: { leagueId, teamId, status: LeaguePlayerStatus.rostered },
        select: {
          id: true,
          slotType: true,
          player: { select: { injury: { select: { status: true } } } },
          contracts: {
            where: { isActive: true },
            select: { contractType: true },
            take: 1,
          },
        },
      }),
      this.prisma.disabledPlayerException.findMany({
        where: { leagueId, teamId, seasonStartYear: year },
        select: { leaguePlayerId: true, status: true, injuryDate: true },
      }),
    ]);

    const out = new Map<number, ActionState>();
    for (const row of players) {
      const contract = row.contracts[0];
      const isTwoWay =
        row.slotType === RosterSlotType.twoWay ||
        contract?.contractType === ContractType.twoWay;
      out.set(
        row.id,
        dpeRequestState({
          onStandardContract: !!contract,
          isTwoWay,
          injuryStatus: row.player.injury?.status ?? null,
          requests: requests.filter((r) => r.leaguePlayerId === row.id),
          windowOpen: window.open,
          deadlineLabel: shortDate(window.deadline),
        }),
      );
    }
    return out;
  }

  /** What a team would get, shown on the request form before it is sent. */
  async preview(leagueId: number, teamId: number, leaguePlayerId: number) {
    const year = await this.seasonYear(leagueId);
    const { salary } = await this.salaryThisSeason(leaguePlayerId, year);
    const cap = await this.cap.forLeague(leagueId, year);
    const window = await this.window(leagueId, year);
    const requests = await this.prisma.disabledPlayerException.findMany({
      where: { leagueId, teamId, leaguePlayerId, seasonStartYear: year },
      select: VIEW,
      orderBy: { createdAt: 'desc' },
    });
    return {
      playerSalary: salary,
      nonTaxpayerMle: cap.nonTaxpayerMle,
      amount: dpeAmount(salary, cap.nonTaxpayerMle),
      applicationDeadline: window.deadline,
      useDeadline: window.useDeadline,
      windowOpen: window.open,
      requests,
    };
  }

  async request(
    leagueId: number,
    teamId: number,
    userId: number,
    payload: {
      leaguePlayerId: number;
      injuryDetails: string;
      injuryDate: string;
    },
  ) {
    await this.assertTeamHolder(leagueId, teamId, userId);
    const year = await this.seasonYear(leagueId);

    const lp = await this.prisma.leaguePlayer.findFirst({
      where: { id: payload.leaguePlayerId, leagueId },
      select: {
        id: true,
        teamId: true,
        status: true,
        slotType: true,
        player: {
          select: { name: true, injury: { select: { status: true } } },
        },
      },
    });
    if (
      !lp ||
      lp.teamId !== teamId ||
      lp.status !== LeaguePlayerStatus.rostered
    ) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'This player is not on your roster.',
      );
    }

    const { contract, salary } = await this.salaryThisSeason(lp.id, year);
    if (
      !contract ||
      lp.slotType === RosterSlotType.twoWay ||
      contract.contractType === ContractType.twoWay
    ) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'A Disabled Player Exception is only for a player on a standard contract.',
      );
    }
    if (!isOut(lp.player.injury?.status)) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        `${lp.player.name} is not listed as out. The exception is for a player expected to miss the rest of the regular season.`,
      );
    }

    const window = await this.window(leagueId, year);
    if (!window.open) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        `Applications closed on ${shortDate(window.deadline, true)}.`,
      );
    }

    const injuryDetails = payload.injuryDetails.trim();
    if (injuryDetails.length < 3) {
      throw new AppError(HttpStatus.BAD_REQUEST, 'Describe the injury.');
    }
    const injuryDate = new Date(
      `${payload.injuryDate.slice(0, 10)}T00:00:00.000Z`,
    );
    if (Number.isNaN(injuryDate.getTime())) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'Give the date of the injury.',
      );
    }
    if (injuryDate > new Date()) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'The injury date cannot be in the future.',
      );
    }

    const earlier = await this.prisma.disabledPlayerException.findMany({
      where: { leagueId, teamId, leaguePlayerId: lp.id, seasonStartYear: year },
      select: { status: true, injuryDate: true },
    });
    const problem = repeatRequestProblem(injuryDate, earlier);
    if (problem) throw new AppError(HttpStatus.BAD_REQUEST, problem);

    const cap = await this.cap.forLeague(leagueId, year);
    const created = await this.prisma.disabledPlayerException.create({
      data: {
        leagueId,
        teamId,
        leaguePlayerId: lp.id,
        seasonStartYear: year,
        injuryDetails,
        injuryDate,
        playerSalary: salary,
        amount: dpeAmount(salary, cap.nonTaxpayerMle),
        requestedById: userId,
      },
      select: VIEW,
    });

    // The commissioners decide it, so they hear about it.
    const commissioners = await this.prisma.leagueMember.findMany({
      where: {
        leagueId,
        role: { in: [LeagueRole.commissioner, LeagueRole.coCommissioner] },
      },
      select: { userId: true },
    });
    await this.notifications.notifyMany(
      commissioners.map((c) => ({
        userId: c.userId,
        leagueId,
        type: NotificationType.system,
        title: 'Disabled Player Exception request',
        detail: `${created.team.name} asks for a Disabled Player Exception for ${lp.player.name} (${money(created.amount)}).`,
        link: '/league-office/action-center',
      })),
    );

    return created;
  }

  /** Part 4.1 — pending requests first, then the history. */
  async list(leagueId: number) {
    const rows = await this.prisma.disabledPlayerException.findMany({
      where: { leagueId },
      select: VIEW,
      orderBy: [{ createdAt: 'desc' }],
    });
    return {
      pending: rows.filter((r) => r.status === DpeStatus.pending),
      history: rows.filter((r) => r.status !== DpeStatus.pending),
    };
  }

  async forTeam(leagueId: number, teamId: number) {
    return this.prisma.disabledPlayerException.findMany({
      where: { leagueId, teamId },
      select: VIEW,
      orderBy: [{ createdAt: 'desc' }],
    });
  }

  async pendingCount(leagueId: number) {
    return this.prisma.disabledPlayerException.count({
      where: { leagueId, status: DpeStatus.pending },
    });
  }

  async decide(
    leagueId: number,
    id: number,
    userId: number,
    approve: boolean,
    note?: string | null,
  ) {
    const row = await this.prisma.disabledPlayerException.findFirst({
      where: { id, leagueId },
      select: {
        id: true,
        status: true,
        teamId: true,
        leaguePlayerId: true,
        seasonStartYear: true,
      },
    });
    if (!row) throw new AppError(HttpStatus.NOT_FOUND, 'Request not found.');
    if (row.status !== DpeStatus.pending) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'This request has already been decided.',
      );
    }

    const cleanNote = note?.trim() || null;
    let data: Prisma.DisabledPlayerExceptionUpdateInput = {
      status: approve ? DpeStatus.approved : DpeStatus.denied,
      note: cleanNote,
      decidedBy: { connect: { id: userId } },
      decidedAt: new Date(),
    };

    if (approve) {
      // Worked out again: his salary or the cap may have moved since the team
      // asked, and the exception is what it is worth when it is granted.
      const { salary } = await this.salaryThisSeason(
        row.leaguePlayerId,
        row.seasonStartYear,
      );
      const cap = await this.cap.forLeague(leagueId, row.seasonStartYear);
      const dates = await ruleDatesFor(
        this.prisma,
        leagueId,
        row.seasonStartYear,
      );
      data = {
        ...data,
        playerSalary: salary,
        amount: dpeAmount(salary, cap.nonTaxpayerMle),
        // Usable through the whole of the use-deadline day.
        expiresAt: new Date(dayAfter(dates.dpeUseDeadline.start).getTime() - 1),
      };
    }

    const updated = await this.prisma.disabledPlayerException.update({
      where: { id },
      data,
      select: VIEW,
    });

    const holders = await this.prisma.teamMember.findMany({
      where: { teamId: row.teamId, leagueId },
      select: { userId: true },
    });
    const name = updated.leaguePlayer.player.name;
    await this.notifications.notifyMany(
      holders.map((h) => ({
        userId: h.userId,
        leagueId,
        type: NotificationType.system,
        title: approve
          ? 'Disabled Player Exception approved'
          : 'Disabled Player Exception denied',
        detail: approve
          ? `Your ${money(updated.amount)} exception for ${name} is approved. Use it by ${shortDate(updated.expiresAt!, true)}.${cleanNote ? ` Note: ${cleanNote}` : ''}`
          : `Your request for ${name} was denied.${cleanNote ? ` Note: ${cleanNote}` : ''} You can ask again only for a new injury.`,
        link: '/my-team/contracts',
      })),
    );

    return updated;
  }

  /** Approved, unused and unexpired: what a team may sign with right now. */
  async available(
    leagueId: number,
    teamId: number,
    now = new Date(),
    client: Client = this.prisma,
  ) {
    return client.disabledPlayerException.findMany({
      where: {
        leagueId,
        teamId,
        status: DpeStatus.approved,
        usedAt: null,
        expiresAt: { gte: now },
      },
      select: {
        id: true,
        amount: true,
        expiresAt: true,
        usedAt: true,
        leaguePlayer: { select: { player: { select: { name: true } } } },
      },
      orderBy: { amount: 'asc' },
    });
  }

  /**
   * Rule 9.10 — the exception a signing would use: the smallest that fits,
   * so a larger one is kept for a larger need. Null with the reason when none
   * fits.
   */
  async pickForSigning(
    leagueId: number,
    teamId: number,
    offer: { years: number; firstYearSalary: number },
    client: Client = this.prisma,
  ): Promise<{ id: number | null; problem: string | null }> {
    const options = await this.available(leagueId, teamId, new Date(), client);
    if (options.length === 0) {
      return {
        id: null,
        problem: 'This team has no approved Disabled Player Exception to use.',
      };
    }
    let problem: string | null = null;
    for (const option of options) {
      const why = dpeSigningProblem(option, offer);
      if (!why) return { id: option.id, problem: null };
      problem = why;
    }
    return { id: null, problem };
  }

  async markUsed(
    client: Client,
    id: number,
    contractId: number,
    usedFor: string,
  ) {
    await client.disabledPlayerException.update({
      where: { id },
      data: { usedAt: new Date(), usedContractId: contractId, usedFor },
    });
  }
}
