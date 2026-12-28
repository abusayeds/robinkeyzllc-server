import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import {
  ContractSource,
  ContractEnd,
  ContractType,
  DraftKind,
  GuaranteeType,
  LeaguePlayerStatus,
  LeagueRole,
  NewsItemSource,
  NewsItemType,
  OptionDecision,
  QualifyingOfferStatus,
  RosterSlotType,
  SignedVia,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AppError } from '../../common/errors/appError';
import { parseSeasonLabel } from '../../utils/season';
import { CapService } from '../cap/cap.service';
import { CapHoldService } from '../cap/cap-hold.service';
import { veteranQualifyingOffer } from '../cap/cap-hold.rules';
import { DpeService } from '../dpe/dpe.service';
import type { ActionState } from '../dpe/dpe.rules';
import { FreeAgencyService } from '../free-agency/free-agency.service';
import { NewsPublisher } from '../news/news.publisher';
import { ruleDatesFor, type RuleDates } from '../league/rule-dates';
import {
  isFirstRoundRookie,
  menuFor,
  openOptions,
  optionDeadlineEnd,
  type ActionKey,
  type ContractView,
  type DatesFor,
  type MenuAction,
  type PlayerView,
  type TeamView,
} from './contract-actions.rules';
import {
  leagueYearsOfService,
  SERVICE_SELECT,
  serviceYearsFor,
} from '../league/service-years';

export type DraftPickStructure =
  | 'firstRound'
  | 'threeYear'
  | 'fourYear'
  | 'twoWay';

/**
 * V6 Part 3 — the Contracts page action menu: what each player's menu shows,
 * and the actions that had no screen before (team options, qualifying
 * offers, two-way conversion, signing a draft pick). Every write checks the
 * same rules the menu was drawn from, so a button the menu hides cannot be
 * reached another way.
 */
@Injectable()
export class ContractActionsService {
  private readonly logger = new Logger(ContractActionsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cap: CapService,
    private readonly capHolds: CapHoldService,
    private readonly dpe: DpeService,
    private readonly freeAgency: FreeAgencyService,
    private readonly news: NewsPublisher,
  ) {}

  // ------------------------------------------------------------ loading

  private async seasonOf(leagueId: number) {
    const league = await this.prisma.league.findFirst({
      where: { id: leagueId, isDeleted: false },
      select: {
        season: true,
        settings: { select: { maxRosterSize: true, maxTwoWay: true } },
      },
    });
    if (!league) throw new AppError(HttpStatus.NOT_FOUND, 'League not found');
    return {
      year: parseSeasonLabel(league.season) ?? new Date().getUTCFullYear(),
      maxRoster: league.settings?.maxRosterSize ?? 15,
      maxTwoWay: league.settings?.maxTwoWay ?? 0,
    };
  }

  /** Calendar dates for the league years around this one, read once. */
  private async datesAround(leagueId: number, year: number): Promise<DatesFor> {
    const years = [year - 2, year - 1, year, year + 1, year + 2];
    const loaded = new Map<number, RuleDates>();
    for (const y of years)
      loaded.set(y, await ruleDatesFor(this.prisma, leagueId, y));
    return (y: number) => {
      const hit = loaded.get(y);
      if (hit) return hit;
      // Further out than anything a rule reads; fall back to the nearest.
      return loaded.get(y < year ? year - 2 : year + 2)!;
    };
  }

  /** Whether the user is this team's owner or co-owner. */
  private async holds(leagueId: number, teamId: number, userId: number) {
    const row = await this.prisma.teamMember.findFirst({
      where: { teamId, userId, leagueId },
      select: { id: true },
    });
    return !!row;
  }

  /** Owners act for their team; a commissioner may act for any team. */
  private async assertMayAct(leagueId: number, teamId: number, userId: number) {
    if (await this.holds(leagueId, teamId, userId)) return;
    const member = await this.prisma.leagueMember.findUnique({
      where: { userId_leagueId: { userId, leagueId } },
      select: { role: true },
    });
    if (
      member?.role !== LeagueRole.commissioner &&
      member?.role !== LeagueRole.coCommissioner
    ) {
      throw new AppError(
        HttpStatus.FORBIDDEN,
        "Only this team's owner or co-owner can do that.",
      );
    }
  }

  private async loadTeam(leagueId: number, teamId: number, now = new Date()) {
    const { year, maxRoster, maxTwoWay } = await this.seasonOf(leagueId);
    const dates = await this.datesAround(leagueId, year);

    const rows = await this.prisma.leaguePlayer.findMany({
      where: {
        leagueId,
        teamId,
        status: {
          in: [LeaguePlayerStatus.rostered, LeaguePlayerStatus.rightsHeld],
        },
      },
      select: {
        id: true,
        playerId: true,
        status: true,
        slotType: true,
        player: { select: { name: true, ...SERVICE_SELECT } },
        contracts: {
          where: { isActive: true },
          orderBy: { startSeasonStartYear: 'asc' },
          select: {
            id: true,
            teamId: true,
            contractType: true,
            source: true,
            signedSeasonStartYear: true,
            startSeasonStartYear: true,
            endSeasonStartYear: true,
            createdAt: true,
            rfaOnExpiry: true,
            qualifyingOfferStatus: true,
            qualifyingOfferAmount: true,
            draftRound: true,
            draftPick: true,
            endsAt: true,
            years: {
              orderBy: { seasonStartYear: 'asc' },
              select: {
                seasonStartYear: true,
                salary: true,
                optionType: true,
                optionDecision: true,
              },
            },
          },
        },
      },
    });

    const ids = rows.map((r) => r.id);
    const [holds, slots, sheets, listed] = await Promise.all([
      this.prisma.capHold.findMany({
        where: {
          leagueId,
          teamId,
          seasonStartYear: year,
          leaguePlayerId: { in: ids },
        },
        select: { leaguePlayerId: true, amount: true },
      }),
      this.prisma.draftOrderSlot.findMany({
        where: {
          teamId,
          playerId: { in: rows.map((r) => r.playerId) },
          draft: { leagueId, kind: DraftKind.rookie },
        },
        select: {
          playerId: true,
          round: true,
          pickInRound: true,
          draft: { select: { seasonStartYear: true } },
        },
      }),
      this.prisma.freeAgencyOffer.findMany({
        where: {
          leagueId,
          leaguePlayerId: { in: ids },
          status: 'awaitingMatch',
        },
        select: {
          id: true,
          leaguePlayerId: true,
          matchTeamId: true,
          matchDeadline: true,
        },
      }),
      this.prisma.tradeBlockEntry.findMany({
        where: { leagueId, leaguePlayerId: { in: ids } },
        select: { leaguePlayerId: true },
      }),
    ]);

    const onBlock = new Set(listed.map((row) => row.leaguePlayerId));
    const holdBy = new Map(holds.map((h) => [h.leaguePlayerId, h.amount]));
    const slotBy = new Map(slots.map((s) => [s.playerId, s]));

    const team: TeamView = {
      standardCount: rows.filter(
        (r) =>
          r.status === LeaguePlayerStatus.rostered &&
          r.slotType !== RosterSlotType.twoWay,
      ).length,
      maxRoster,
      twoWayCount: rows.filter(
        (r) =>
          r.status === LeaguePlayerStatus.rostered &&
          r.slotType === RosterSlotType.twoWay,
      ).length,
      maxTwoWay,
    };

    const service = await serviceYearsFor(this.prisma, leagueId);
    const views: PlayerView[] = [];
    for (const r of rows) {
      const own = r.contracts.filter((c) => c.teamId === teamId);
      const covering =
        own.find(
          (c) => c.startSeasonStartYear <= year && c.endSeasonStartYear >= year,
        ) ?? null;
      const latest = own.length ? own[own.length - 1] : null;
      const current =
        r.status === LeaguePlayerStatus.rostered
          ? (covering ?? latest)
          : latest;
      const slot = slotBy.get(r.playerId);
      const sheet = sheets.find((s) => s.leaguePlayerId === r.id);
      const hardCapProblem =
        sheet && sheet.matchTeamId === teamId
          ? await this.freeAgency.matchProblem(leagueId, sheet.id)
          : null;

      views.push({
        leaguePlayerId: r.id,
        name: r.player.name,
        status: r.status,
        slotType: r.slotType,
        yearsOfService: leagueYearsOfService(r.player, service),
        contract: current ? this.toContractView(current) : null,
        hasExtension:
          !!covering &&
          own.some((c) => c.startSeasonStartYear > covering.endSeasonStartYear),
        hasCapHold: holdBy.has(r.id),
        onTradeBlock: onBlock.has(r.id),
        // An unsigned pick: drafted by this team and no contract since.
        draftSlot:
          slot && r.status === LeaguePlayerStatus.rightsHeld && own.length === 0
            ? {
                round: slot.round,
                pick: slot.pickInRound,
                seasonStartYear: slot.draft.seasonStartYear,
              }
            : null,
        offerSheet:
          sheet && sheet.matchTeamId === teamId && sheet.matchDeadline
            ? {
                offerId: sheet.id,
                matchDeadline: sheet.matchDeadline,
                hardCapProblem,
              }
            : null,
        signedOfferSheet: !!sheet,
      });
    }

    return { year, dates, team, views, holdBy, now };
  }

  private toContractView(c: {
    id: number;
    contractType: ContractType;
    source: ContractSource;
    signedSeasonStartYear: number | null;
    startSeasonStartYear: number;
    endSeasonStartYear: number;
    createdAt: Date;
    rfaOnExpiry: boolean;
    qualifyingOfferStatus: QualifyingOfferStatus | null;
    qualifyingOfferAmount: number | null;
    draftRound: number | null;
    draftPick: number | null;
    endsAt?: Date | null;
    years: {
      seasonStartYear: number;
      salary: number;
      optionType: string | null;
      optionDecision: OptionDecision | null;
    }[];
  }): ContractView {
    return { ...c, years: c.years.map((y) => ({ ...y })) };
  }

  /**
   * Rule 11.7 / 11.14 — a first-round pick's qualifying offer is his slot's
   * QO % of Year 1; anyone else's is the greater of 125% of his final salary
   * or his minimum + $200,000.
   */
  async qualifyingOfferFor(leagueId: number, view: PlayerView) {
    const c = view.contract;
    if (!c) return null;
    if (c.qualifyingOfferAmount) return c.qualifyingOfferAmount;
    if (isFirstRoundRookie(c) && c.draftPick) {
      const slot = await this.prisma.rookieScaleSlot.findUnique({
        where: { pick: c.draftPick },
      });
      const year1 = c.years[0]?.salary ?? 0;
      if (slot && year1 > 0)
        return Math.round((year1 * slot.qoPercentOfYear1) / 100);
    }
    const final =
      c.years.find((y) => y.seasonStartYear === c.endSeasonStartYear)?.salary ??
      0;
    const context = await this.capHolds.contextFor(
      leagueId,
      c.endSeasonStartYear + 1,
    );
    return veteranQualifyingOffer(
      final,
      context.minimumFor(Math.min(view.yearsOfService, 10)),
      context.qoPriorSalaryPct,
      context.qoAddOn,
    );
  }

  // ------------------------------------------------------------ the menu

  /**
   * Every player's menu for a team. Only the team's owner and co-owner get
   * actions; everyone else sees the contract view-only (3.13).
   */
  async forTeam(leagueId: number, teamId: number, userId: number) {
    // Deadlines that have passed are settled first, so the menu never offers
    // an option the rules have already declined.
    await this.runDeadlines(leagueId);

    const canAct = await this.holds(leagueId, teamId, userId);
    const loaded = await this.loadTeam(leagueId, teamId);
    const dpeStates = canAct
      ? await this.dpe.menuStates(leagueId, teamId, loaded.now)
      : new Map<number, ActionState>();

    const players: { leaguePlayerId: number; actions: MenuAction[] }[] = [];
    for (const view of loaded.views) {
      if (!canAct) {
        players.push({ leaguePlayerId: view.leaguePlayerId, actions: [] });
        continue;
      }
      const qoAmount = await this.qualifyingOfferFor(leagueId, view);
      players.push({
        leaguePlayerId: view.leaguePlayerId,
        actions: menuFor(
          view,
          loaded.team,
          loaded.year,
          loaded.dates,
          loaded.now,
          {
            dpe: dpeStates.get(view.leaguePlayerId),
            qoAmount,
            holdAmount: loaded.holdBy.get(view.leaguePlayerId) ?? null,
          },
        ),
      });
    }

    return { canAct, seasonStartYear: loaded.year, team: loaded.team, players };
  }

  /**
   * The one action a write is for, as the menu would draw it now. Refuses
   * when the menu would hide it or grey it out, with the menu's own reason.
   */
  private async requireAction(
    leagueId: number,
    teamId: number,
    leaguePlayerId: number,
    key: ActionKey,
  ) {
    const loaded = await this.loadTeam(leagueId, teamId);
    const view = loaded.views.find((v) => v.leaguePlayerId === leaguePlayerId);
    if (!view) {
      throw new AppError(
        HttpStatus.NOT_FOUND,
        'That player is not on this team.',
      );
    }
    const qoAmount = await this.qualifyingOfferFor(leagueId, view);
    const action = menuFor(
      view,
      loaded.team,
      loaded.year,
      loaded.dates,
      loaded.now,
      {
        qoAmount,
        holdAmount: loaded.holdBy.get(leaguePlayerId) ?? null,
      },
    ).find((a) => a.key === key);
    if (!action) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        `That action is not available for ${view.name} right now.`,
      );
    }
    if (action.state === 'disabled') {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        action.reason ?? 'Not available right now.',
      );
    }
    return { action, view, loaded, qoAmount };
  }

  // ------------------------------------------------ 3.5 Team options

  async decideOption(
    leagueId: number,
    teamId: number,
    leaguePlayerId: number,
    userId: number,
    decision: OptionDecision,
  ) {
    await this.assertMayAct(leagueId, teamId, userId);
    const { action, view, loaded } = await this.requireAction(
      leagueId,
      teamId,
      leaguePlayerId,
      'teamOption',
    );
    const optionYear = action.detail!.seasonStartYear as number;
    await this.applyOption(
      leagueId,
      view.contract!.id,
      optionYear,
      decision,
      false,
      loaded.year,
    );
    return { decision, seasonStartYear: optionYear };
  }

  /**
   * Exercising guarantees the season. Declining takes it, and every season
   * after it, off the contract; a declined rookie-scale option becomes his
   * cap hold (V6 2.3). A season the league is already in means he becomes a
   * free agent now, with his team holding his rights.
   */
  private async applyOption(
    leagueId: number,
    contractId: number,
    optionYear: number,
    decision: OptionDecision,
    auto: boolean,
    currentYear: number,
  ) {
    const contract = await this.prisma.contract.findUniqueOrThrow({
      where: { id: contractId },
      select: {
        id: true,
        teamId: true,
        contractType: true,
        draftRound: true,
        leaguePlayerId: true,
        years: {
          select: { seasonStartYear: true, salary: true, optionType: true },
        },
        leaguePlayer: { select: { player: { select: { name: true } } } },
      },
    });
    const now = new Date();

    if (decision === OptionDecision.exercised) {
      await this.prisma.contractYear.update({
        where: {
          contractId_seasonStartYear: {
            contractId,
            seasonStartYear: optionYear,
          },
        },
        data: {
          optionDecision: OptionDecision.exercised,
          optionDecidedAt: now,
          optionAutoDecided: auto,
          guaranteeType: GuaranteeType.full,
          guaranteedAmount: null,
        },
      });
      return;
    }

    const declinedYear = contract.years.find(
      (y) => y.seasonStartYear === optionYear,
    );
    const salary = declinedYear?.salary ?? 0;
    const rookie =
      contract.contractType === ContractType.rookieScale &&
      contract.draftRound !== 2;
    await this.prisma.$transaction(async (tx) => {
      await tx.contractYear.deleteMany({
        where: { contractId, seasonStartYear: { gte: optionYear } },
      });
      await tx.contract.update({
        where: { id: contractId },
        data: {
          endSeasonStartYear: optionYear - 1,
          ...(rookie ? { declinedOptionAmount: salary } : {}),
          // V8 item 4: the archive keeps the declined season, which is
          // taken off the contract above.
          endedHow: ContractEnd.optionDeclined,
          endedAt: now,
          declinedOption: {
            seasonStartYear: optionYear,
            salary,
            optionType: declinedYear?.optionType ?? null,
            decidedAt: now.toISOString(),
            auto,
          },
        },
      });
    });

    if (optionYear <= currentYear) {
      await this.capHolds.createForNewLeagueYear(
        leagueId,
        optionYear,
        contract.leaguePlayerId,
      );
    }
    this.logger.log(
      `${auto ? 'Auto-declined' : 'Declined'} the ${optionYear} team option of ${contract.leaguePlayer.player.name} (contract ${contractId}).`,
    );
  }

  /**
   * Dynamic Free Agency §4: the player agent decides a player option at the
   * option deadline (opt out when his projected ask is at least 10% above the
   * option salary). Opting out takes the season and those after it off the
   * contract, exactly like a declined option, and he becomes a free agent
   * with his team holding his rights. Also used when an extension counts as
   * picking up the option (§8).
   */
  async agentDecidesOption(
    leagueId: number,
    contractId: number,
    optionYear: number,
    decision: OptionDecision,
  ) {
    const { year } = await this.seasonOf(leagueId);
    await this.applyOption(
      leagueId,
      contractId,
      optionYear,
      decision,
      true,
      year,
    );
    await this.prisma.contractYear.updateMany({
      where: { contractId, seasonStartYear: optionYear },
      data: {
        optionDecision: decision,
        optionDecidedAt: new Date(),
        optionAutoDecided: true,
      },
    });
  }

  // ------------------------------------------------ 3.6 Qualifying offers

  async qualifyingOffer(
    leagueId: number,
    teamId: number,
    leaguePlayerId: number,
    userId: number,
    mode: 'extend',
  ) {
    await this.assertMayAct(leagueId, teamId, userId);
    const { action, view, loaded, qoAmount } = await this.requireAction(
      leagueId,
      teamId,
      leaguePlayerId,
      'qualifyingOffer',
    );
    if (action.detail?.mode !== mode) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'A qualifying offer is already out. Issuing one is final.',
      );
    }
    const contractId = view.contract!.id;

    // Dynamic FA (spec §9): issuing is final. The QO then stands as a
    // one-year offer from his team, scored like any other.
    await this.prisma.contract.update({
      where: { id: contractId },
      data: {
        rfaOnExpiry: true,
        qualifyingOfferStatus: QualifyingOfferStatus.extended,
        qualifyingOfferAmount: qoAmount,
        qualifyingOfferAt: new Date(),
      },
    });

    // A free agent already carrying a hold has it worked out again: the
    // qualifying offer is its floor while it stands (V6 2.3).
    if (view.status === LeaguePlayerStatus.rightsHeld) {
      await this.prisma.capHold.updateMany({
        where: { leaguePlayerId, teamId, seasonStartYear: loaded.year },
        data: { isQualifyingOffer: true, qualifyingOffer: qoAmount },
      });
      await this.capHolds.recalculate(leagueId, loaded.year);
    }

    return { mode, amount: qoAmount };
  }

  /**
   * The player accepts his qualifying offer: a one-year contract at its
   * amount with his team. The commissioner records it, as with any signing.
   */
  async acceptQualifyingOffer(leagueId: number, leaguePlayerId: number) {
    const { year } = await this.seasonOf(leagueId);
    const lp = await this.prisma.leaguePlayer.findFirst({
      where: { id: leaguePlayerId, leagueId },
      select: {
        id: true,
        status: true,
        teamId: true,
        player: { select: { name: true, position: true } },
      },
    });
    if (!lp || lp.status !== LeaguePlayerStatus.rightsHeld || !lp.teamId) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'Only a restricted free agent can accept a qualifying offer.',
      );
    }
    const last = await this.prisma.contract.findFirst({
      where: { leaguePlayerId, teamId: lp.teamId, isActive: true },
      orderBy: { endSeasonStartYear: 'desc' },
      select: {
        id: true,
        rfaOnExpiry: true,
        qualifyingOfferStatus: true,
        qualifyingOfferAmount: true,
      },
    });
    const extended =
      !!last &&
      (last.qualifyingOfferStatus === QualifyingOfferStatus.extended ||
        (last.qualifyingOfferStatus === null && last.rfaOnExpiry));
    if (!last || !extended) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'He has no qualifying offer to accept.',
      );
    }
    const sheet = await this.prisma.freeAgencyOffer.count({
      where: { leaguePlayerId, status: 'awaitingMatch' },
    });
    if (sheet > 0) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'He has signed an offer sheet, so the qualifying offer can no longer be accepted.',
      );
    }
    const hold = await this.prisma.capHold.findFirst({
      where: { leaguePlayerId, teamId: lp.teamId, seasonStartYear: year },
      select: { qualifyingOffer: true },
    });
    const amount = last.qualifyingOfferAmount ?? hold?.qualifyingOffer ?? null;
    if (!amount) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'The qualifying offer has no amount on file.',
      );
    }
    const teamId = lp.teamId;
    await this.prisma.$transaction(async (tx) => {
      await tx.contract.update({
        where: { id: last.id },
        data: {
          qualifyingOfferStatus: QualifyingOfferStatus.accepted,
          isActive: false,
        },
      });
      await tx.contract.create({
        data: {
          leagueId,
          leaguePlayerId,
          teamId,
          contractType: ContractType.standard,
          signedVia: SignedVia.birdRights,
          source: ContractSource.signing,
          signedSeasonStartYear: year,
          startSeasonStartYear: year,
          endSeasonStartYear: year,
          years: {
            create: [{ seasonStartYear: year, salary: amount, capHit: amount }],
          },
        },
      });
      await tx.leaguePlayer.update({
        where: { id: leaguePlayerId },
        data: {
          status: LeaguePlayerStatus.rostered,
          slotType: RosterSlotType.standard,
        },
      });
      await tx.capHold.deleteMany({ where: { leaguePlayerId } });
      await tx.freeAgencyOffer.updateMany({
        where: { leaguePlayerId, status: 'pending' },
        data: { status: 'declined', respondedAt: new Date() },
      });
    });
    return { accepted: true, amount };
  }

  // ------------------------------------------------ 3.12 Sign draft pick

  /** The contracts a drafted player can sign, priced from this year's cap. */
  async draftPickOptions(
    leagueId: number,
    teamId: number,
    leaguePlayerId: number,
  ) {
    const loaded = await this.loadTeam(leagueId, teamId);
    const view = loaded.views.find((v) => v.leaguePlayerId === leaguePlayerId);
    if (!view?.draftSlot) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'This player is not an unsigned draft pick of yours.',
      );
    }
    const cap = await this.cap.forLeague(leagueId, loaded.year);
    const scale = await this.prisma.secondRoundScale.findUnique({
      where: { id: 1 },
    });
    const pct = (base: number, p: number) => Math.round((base * p) / 100);
    const y = loaded.year;
    const options: {
      structure: DraftPickStructure;
      label: string;
      seasons: {
        seasonStartYear: number;
        salary: number;
        teamOption: boolean;
      }[];
    }[] = [];

    if (view.draftSlot.round === 1) {
      const slot = await this.prisma.rookieScaleSlot.findUnique({
        where: { pick: view.draftSlot.pick },
      });
      if (slot && cap.salaryCap > 0) {
        const y1 = pct(cap.salaryCap, slot.year1PercentOfCap);
        options.push({
          structure: 'firstRound',
          label: `Rookie scale, pick ${view.draftSlot.pick}`,
          seasons: [
            { seasonStartYear: y, salary: y1, teamOption: false },
            {
              seasonStartYear: y + 1,
              salary: pct(y1, scale?.firstRoundYear2PercentOfYear1 ?? 105),
              teamOption: false,
            },
            {
              seasonStartYear: y + 2,
              salary: pct(y1, scale?.firstRoundYear3PercentOfYear1 ?? 110),
              teamOption: true,
            },
            {
              seasonStartYear: y + 3,
              salary: pct(y1, slot.year4PercentOfYear1),
              teamOption: true,
            },
          ],
        });
      }
    } else if (cap.salaryCap > 0) {
      const s = scale ?? {
        threeYearYear1PercentOfCap: 1.3246,
        threeYearYear2PercentOfYear1: 105,
        threeYearYear3PercentOfYear1: 123.31,
        fourYearYear1PercentOfCap: 1.4848,
        fourYearYear2PercentOfYear1: 105,
        fourYearYear3PercentOfYear1: 110,
        fourYearYear4PercentOfYear1: 119.14,
      };
      const t1 = pct(cap.salaryCap, s.threeYearYear1PercentOfCap);
      options.push({
        structure: 'threeYear',
        label: '3 years, Year 3 team option',
        seasons: [
          { seasonStartYear: y, salary: t1, teamOption: false },
          {
            seasonStartYear: y + 1,
            salary: pct(t1, s.threeYearYear2PercentOfYear1),
            teamOption: false,
          },
          {
            seasonStartYear: y + 2,
            salary: pct(t1, s.threeYearYear3PercentOfYear1),
            teamOption: true,
          },
        ],
      });
      const f1 = pct(cap.salaryCap, s.fourYearYear1PercentOfCap);
      options.push({
        structure: 'fourYear',
        label: '4 years, Year 4 team option',
        seasons: [
          { seasonStartYear: y, salary: f1, teamOption: false },
          {
            seasonStartYear: y + 1,
            salary: pct(f1, s.fourYearYear2PercentOfYear1),
            teamOption: false,
          },
          {
            seasonStartYear: y + 2,
            salary: pct(f1, s.fourYearYear3PercentOfYear1),
            teamOption: false,
          },
          {
            seasonStartYear: y + 3,
            salary: pct(f1, s.fourYearYear4PercentOfYear1),
            teamOption: true,
          },
        ],
      });
      options.push({
        structure: 'twoWay',
        label: 'Two-way contract',
        seasons: [{ seasonStartYear: y, salary: 0, teamOption: false }],
      });
    }

    const team = loaded.team;
    return {
      player: view.name,
      round: view.draftSlot.round,
      pick: view.draftSlot.pick,
      signedVia:
        view.draftSlot.round === 1
          ? 'Rookie scale (Rule 11.2): no cap room needed.'
          : 'Second-Round Pick Exception (Rule 11.11): no cap room needed.',
      standardSpotOpen: team.standardCount < team.maxRoster,
      twoWaySpotOpen: team.twoWayCount < team.maxTwoWay,
      roster: team,
      options,
    };
  }

  async signDraftPick(
    leagueId: number,
    teamId: number,
    leaguePlayerId: number,
    userId: number,
    structure: DraftPickStructure,
  ) {
    await this.assertMayAct(leagueId, teamId, userId);
    const { view, loaded } = await this.requireAction(
      leagueId,
      teamId,
      leaguePlayerId,
      'signDraftPick',
    );
    const preview = await this.draftPickOptions(
      leagueId,
      teamId,
      leaguePlayerId,
    );
    const option = preview.options.find((o) => o.structure === structure);
    if (!option) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'That contract is not available for this pick.',
      );
    }
    const twoWay = structure === 'twoWay';
    if (twoWay ? !preview.twoWaySpotOpen : !preview.standardSpotOpen) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        twoWay ? 'No open two-way spot.' : 'No open standard roster spot.',
      );
    }

    const round = view.draftSlot!.round;
    const seasons = option.seasons;
    const team = await this.prisma.team.findUniqueOrThrow({
      where: { id: teamId },
      select: { id: true, name: true, abbr: true, logo: true },
    });
    await this.prisma.$transaction(async (tx) => {
      await tx.contract.create({
        data: {
          leagueId,
          leaguePlayerId,
          teamId,
          contractType: twoWay
            ? ContractType.twoWay
            : round === 1
              ? ContractType.rookieScale
              : ContractType.standard,
          signedVia:
            round === 1
              ? SignedVia.rookieScale
              : SignedVia.secondRoundPickException,
          source: ContractSource.signing,
          signedSeasonStartYear: loaded.year,
          startSeasonStartYear: seasons[0].seasonStartYear,
          endSeasonStartYear: seasons[seasons.length - 1].seasonStartYear,
          draftRound: round,
          draftPick: view.draftSlot!.pick,
          years: {
            create: seasons.map((s) => ({
              seasonStartYear: s.seasonStartYear,
              salary: s.salary,
              capHit: s.salary,
              optionType: s.teamOption ? 'team' : null,
              // Rules 11.1 and 11.12 — every year but the option years is
              // guaranteed.
              guaranteeType: s.teamOption
                ? GuaranteeType.none
                : GuaranteeType.full,
            })),
          },
        },
      });
      await tx.leaguePlayer.update({
        where: { id: leaguePlayerId },
        data: {
          status: LeaguePlayerStatus.rostered,
          slotType: twoWay ? RosterSlotType.twoWay : RosterSlotType.standard,
        },
      });
      // Rule 11.8 — the first-rounder's hold lasts until he signs.
      await tx.capHold.deleteMany({ where: { leaguePlayerId } });
      await this.news.publishPlayerMove(tx, {
        leagueId,
        type: NewsItemType.signing,
        sourceType: NewsItemSource.freeAgencyOffer,
        sourceId: leaguePlayerId,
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
          name: view.name,
          position: null,
          salary: seasons[0].salary,
          throughSeasonStartYear: seasons[seasons.length - 1].seasonStartYear,
        },
        summary: `Draft pick signed: round ${round}, pick ${view.draftSlot!.pick}, ${option.label.toLowerCase()}.`,
      });
    });
    return { signed: true, structure, seasons };
  }

  // ------------------------------------------------ 3.7 Convert

  async convert(
    leagueId: number,
    teamId: number,
    leaguePlayerId: number,
    userId: number,
    payload: Parameters<FreeAgencyService['convertTwoWay']>[3],
  ) {
    await this.assertMayAct(leagueId, teamId, userId);
    await this.requireAction(leagueId, teamId, leaguePlayerId, 'convert');
    return this.freeAgency.convertTwoWay(
      leagueId,
      teamId,
      leaguePlayerId,
      payload,
    );
  }

  // ------------------------------------------------ guards for older routes

  /**
   * 3.3 / 3.4 — whether a player may be traded or extended right now, for the
   * trade and extension routes that predate the menu. Returns the menu's
   * reason, or null when it is allowed.
   */
  async blockedReason(
    leagueId: number,
    teamId: number,
    leaguePlayerId: number,
    key: 'trade' | 'extension',
  ): Promise<string | null> {
    const loaded = await this.loadTeam(leagueId, teamId);
    const view = loaded.views.find((v) => v.leaguePlayerId === leaguePlayerId);
    if (!view) return null;
    const action = menuFor(
      view,
      loaded.team,
      loaded.year,
      loaded.dates,
      loaded.now,
      {
        qoAmount: null,
        holdAmount: null,
      },
    ).find((a) => a.key === key);
    if (!action) {
      return key === 'extension'
        ? `${view.name} is not eligible for an extension right now.`
        : null;
    }
    return action.state === 'disabled'
      ? (action.reason ?? 'Not available right now.')
      : null;
  }

  // ------------------------------------------------ deadlines

  /**
   * 3.5 — an option left undecided at its deadline counts as declined.
   * 3.11 — an offer sheet not answered in 48 hours goes to the other team.
   * Runs every hour, and for a league whenever its menu is read.
   */
  @Cron(CronExpression.EVERY_HOUR, { name: 'contract-deadlines' })
  async runDeadlines(leagueId?: number) {
    const now = new Date();
    const years = await this.prisma.contractYear.findMany({
      where: {
        optionType: 'team',
        optionDecision: null,
        contract: { isActive: true, ...(leagueId ? { leagueId } : {}) },
      },
      select: {
        seasonStartYear: true,
        contract: {
          select: {
            id: true,
            leagueId: true,
            contractType: true,
            source: true,
            signedSeasonStartYear: true,
            startSeasonStartYear: true,
            endSeasonStartYear: true,
            createdAt: true,
            rfaOnExpiry: true,
            qualifyingOfferStatus: true,
            qualifyingOfferAmount: true,
            draftRound: true,
            draftPick: true,
            years: {
              orderBy: { seasonStartYear: 'asc' },
              select: {
                seasonStartYear: true,
                salary: true,
                optionType: true,
                optionDecision: true,
              },
            },
          },
        },
      },
    });

    let declined = 0;
    const datesByLeague = new Map<number, { year: number; dates: DatesFor }>();
    const seen = new Set<number>();
    for (const row of years) {
      const c = row.contract;
      if (seen.has(c.id)) continue;
      let entry = datesByLeague.get(c.leagueId);
      if (!entry) {
        const { year } = await this.seasonOf(c.leagueId);
        entry = { year, dates: await this.datesAround(c.leagueId, year) };
        datesByLeague.set(c.leagueId, entry);
      }
      const window = openOptions(this.toContractView(c), entry.dates)[0];
      if (!window || now < optionDeadlineEnd(window.deadline)) continue;
      seen.add(c.id);
      try {
        await this.applyOption(
          c.leagueId,
          c.id,
          window.seasonStartYear,
          OptionDecision.declined,
          true,
          entry.year,
        );
        await this.prisma.contractYear
          .updateMany({
            where: {
              contractId: c.id,
              seasonStartYear: window.seasonStartYear,
            },
            data: { optionAutoDecided: true },
          })
          .catch(() => undefined);
        declined += 1;
      } catch (error) {
        this.logger.warn(
          `Could not auto-decline contract ${c.id}: ${String(error)}`,
        );
      }
    }

    const sheets = await this.freeAgency.lapseOfferSheets(leagueId);
    return { optionsDeclined: declined, offerSheetsLapsed: sheets.lapsed };
  }
}
