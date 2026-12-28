import { HttpStatus, Injectable } from '@nestjs/common';
import {
  DpeStatus,
  LeaguePlayerStatus,
  LeagueRole,
  Prisma,
  RosterSlotType,
  TradeAssetKind,
  TradeResponse,
  TradeStatus,
  TradeTakeIn,
} from '@prisma/client';
import { AppError } from '../../common/errors/appError';
import { PrismaService } from '../../prisma/prisma.service';
import { parseSeasonLabel } from '../../utils/season';
import { CapService } from '../cap/cap.service';
import { HardCapService } from '../cap/hard-cap.service';
import { TaxHistoryService } from '../cap/tax-history.service';
import { exceptionUsage } from '../cap/cap.exceptions';
import {
  HardCapTrigger,
  NotificationType,
  PickChoiceMode,
  PickProtectionOutcome,
} from '@prisma/client';
import {
  asSeconds,
  asSteps,
  isAllowedLevel,
  protectionLevels,
  type ProtectionSteps,
  type SecondRound,
} from '../draft/pick-terms';
import { pickDealViews, type PickDealView } from './trade.pick-deals';
import {
  UNTRADEABLE_MESSAGE,
  draftYearLabel,
  pickLabel,
  protectionLabel,
  roundLabel,
  untradeableReason,
} from '../draft/draft.rules';
import {
  conditionalBase,
  stepienBlocks,
  stepienMessage,
  stepienYears,
  type StepienPick,
} from '../draft/stepien.rules';
import { APRON_LABEL } from '../cap/cap.hardcap';
import { NewsPublisher } from '../news/news.publisher';
import { NotificationService } from '../notification/notification.service';
import { maxIncomingSalary } from '../cap/cap.tiers';
import { findTradeDeadline } from '../league/trade-deadline';
import {
  dayAfter,
  deadlineEnd,
  onOrBefore,
  ruleDatesFor,
  shortDate,
  timeLabel,
} from '../league/rule-dates';
import { ContractActionsService } from '../contract-actions/contract-actions.service';
import { TradeHooks, type TradeAssetLike } from './trade.hooks';
import {
  namesFromOutgoing,
  tpeLabel,
  tpeNames,
  withTpeNames,
} from './trade.tpe';
import { EvaluateTradeDto } from './dto/evaluate-trade.dto';
import { ProposeTradeDto, TradeAssetDto } from './dto/propose-trade.dto';
import {
  blockingChecks,
  checkTrade,
  committedAfter,
  exceptionFor,
  exceptionSpend,
  rosterAfter,
  shortTeamName,
  TAKE_IN_RULES,
  takeInChoices,
  takenInSalary,
  tpeCreated,
  TIER_LABEL,
  tierFor,
  TradeCheck,
  TradeSide,
  tradeIsLegal,
  twoWayAfter,
} from './trade.rules';

/** One threshold measured against where a team lands, for the builder cards. */
const capLine = (label: string, threshold: number, salary: number) => ({
  label,
  threshold,
  difference: Math.abs(salary - threshold),
  isOver: salary > threshold,
});

/** How long an exception earned in a trade lasts. */
const EXCEPTION_DAYS = 365;

/** Rule 12.1 — seven drafts ahead, unless the commissioner has changed it. */
const DEFAULT_PICK_WINDOW = 7;

const TRADE_SELECT = {
  id: true,
  leagueId: true,
  status: true,
  requiresApproval: true,
  checks: true,
  message: true,
  rejectedReason: true,
  approvedAt: true,
  processedAt: true,
  createdAt: true,
  proposedBy: { select: { id: true, name: true } },
  approvedBy: { select: { id: true, name: true } },
  teams: {
    select: {
      id: true,
      teamId: true,
      response: true,
      respondedAt: true,
      team: {
        select: { id: true, name: true, abbr: true, color: true, logo: true },
      },
      respondedBy: { select: { id: true, name: true } },
    },
  },
  assets: {
    select: {
      id: true,
      kind: true,
      fromTeamId: true,
      toTeamId: true,
      salary: true,
      // The terms as they were agreed in this trade, which is what a detail
      // should show even after the pick itself has moved on.
      protectedTopN: true,
      protectionOutcome: true,
      protectionFinalYear: true,
      protectionNote: true,
      rolloverTopN: true,
      convertSecondRounds: true,
      conveysAfterPickId: true,
      protectionSteps: true,
      secondRounds: true,
      swapWithPickId: true,
      swapTopN: true,
      choiceMode: true,
      choicePickIds: true,
      takeInWith: true,
      takeInDpeId: true,
      leaguePlayer: {
        select: {
          id: true,
          tradeAcquiredAt: true,
          // Rule 4.9 — a two-way player holds no standard roster spot, so
          // every re-judge of a trade has to know which kind he is.
          slotType: true,
          player: { select: { id: true, name: true, position: true } },
        },
      },
      tradeException: {
        select: {
          id: true,
          label: true,
          remaining: true,
          teamId: true,
          sourceTradeId: true,
        },
      },
      draftPick: {
        select: {
          id: true,
          seasonStartYear: true,
          round: true,
          protectedTopN: true,
          originalTeam: { select: { id: true, abbr: true } },
        },
      },
    },
  },
} satisfies Prisma.TradeSelect;

type TradeRow = Prisma.TradeGetPayload<{ select: typeof TRADE_SELECT }>;

/** Rules 12.5-12.7 and V6 6.1-6.2 — the terms a pick carries. */
type PickTerms = {
  protectedTopN: number | null;
  protectionOutcome: PickProtectionOutcome | null;
  protectionFinalYear: number | null;
  rolloverTopN: number | null;
  convertSecondRounds: number | null;
  conveysAfterPickId: number | null;
  /** V8 item 5 — changes each year, and the 2nds a conversion names. */
  protectionSteps?: ProtectionSteps | null;
  secondRounds?: SecondRound[] | null;
};

const json = (value: unknown) =>
  value === null || value === undefined
    ? Prisma.DbNull
    : (value as Prisma.InputJsonValue);

@Injectable()
export class TradeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cap: CapService,
    private readonly hardCap: HardCapService,
    private readonly taxHistory: TaxHistoryService,
    private readonly news: NewsPublisher,
    private readonly notifications: NotificationService,
    private readonly contractActions: ContractActionsService,
    private readonly hooks: TradeHooks,
  ) {}

  /**
   * V6 3.3 — a player newly signed cannot be traded until Dec 15 or three
   * months after he signed, whichever is later. Refused when proposed, with
   * the date he becomes tradeable.
   */
  private async assertPlayersTradeable(
    leagueId: number,
    assets: {
      kind: TradeAssetKind;
      leaguePlayerId?: number | null;
      fromTeamId: number;
    }[],
    opts: {
      tradeId?: number | null;
      signAndTradePlayerId?: number | null;
    } = {},
  ) {
    for (const asset of assets) {
      if (asset.kind !== TradeAssetKind.player || !asset.leaguePlayerId)
        continue;
      // Dynamic Free Agency: the sign-and-trade player himself is signed by
      // the team holding his rights as the trade goes through.
      if (asset.leaguePlayerId === opts.signAndTradePlayerId) continue;
      // Extensions (6 months) and matched restricted free agents (1 year).
      const blockedRow = await this.prisma.leaguePlayer.findUnique({
        where: { id: asset.leaguePlayerId },
        select: {
          tradeBlockedUntil: true,
          tradeBlockReason: true,
          player: { select: { name: true } },
        },
      });
      if (
        blockedRow?.tradeBlockedUntil &&
        blockedRow.tradeBlockedUntil > new Date()
      ) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          `${blockedRow.player.name}: ${blockedRow.tradeBlockReason ?? 'He can’t be traded yet.'} Tradeable from ${blockedRow.tradeBlockedUntil.toISOString().slice(0, 10)}.`,
        );
      }
      if (this.hooks.dfa) {
        const why = await this.hooks.dfa.playerBlockedReason(
          leagueId,
          asset.leaguePlayerId,
          asset.fromTeamId,
          opts.tradeId ?? null,
        );
        if (why) {
          throw new AppError(
            HttpStatus.BAD_REQUEST,
            `${blockedRow?.player.name ?? 'This player'}: ${why}`,
          );
        }
      }
      const reason = await this.contractActions.blockedReason(
        leagueId,
        asset.fromTeamId,
        asset.leaguePlayerId,
        'trade',
      );
      if (reason) {
        const lp = await this.prisma.leaguePlayer.findUnique({
          where: { id: asset.leaguePlayerId },
          select: { player: { select: { name: true } } },
        });
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          `${lp?.player.name ?? 'This player'}: ${reason}`,
        );
      }
    }
  }

  /**
   * V6 5.3 — an exception moved or used in a trade is shown under its player
   * name, the same one the cap sheet uses.
   */
  private async nameTradedExceptions(
    trades: {
      assets: {
        tradeException: {
          id: number;
          label: string;
          teamId: number;
          sourceTradeId: number | null;
        } | null;
      }[];
    }[],
  ) {
    const rows = trades.flatMap((trade) =>
      trade.assets.flatMap((asset) =>
        asset.tradeException ? [asset.tradeException] : [],
      ),
    );
    if (rows.length === 0) return;
    const names = await tpeNames(this.prisma, rows);
    for (const row of rows) row.label = names.get(row.id)?.label ?? row.label;
  }

  async list(leagueId: number, status?: TradeStatus, teamId?: number) {
    const trades = await this.prisma.trade.findMany({
      where: {
        leagueId,
        ...(status ? { status } : {}),
        ...(teamId ? { teams: { some: { teamId } } } : {}),
      },
      select: TRADE_SELECT,
      orderBy: { createdAt: 'desc' },
    });

    await this.nameTradedExceptions(trades);
    const snt = await this.signAndTradeTerms(trades.map((t) => t.id));
    const deals = await pickDealViews(this.prisma, leagueId, trades);
    return trades.map((trade) => ({
      ...this.toTrade(trade, deals),
      signAndTrade: snt.get(trade.id) ?? null,
    }));
  }

  /**
   * Dynamic FA §10: a sign-and-trade carries a label and the new contract's
   * terms on the trade screen.
   */
  async signAndTradeTerms(tradeIds: number[]) {
    if (!tradeIds.length) return new Map<number, unknown>();
    const offers = await this.prisma.dfaOffer.findMany({
      where: { sntTradeId: { in: tradeIds }, isSignAndTrade: true },
      select: {
        id: true,
        sntTradeId: true,
        status: true,
        contractType: true,
        salaries: true,
        playerOption: true,
        teamOption: true,
        teamId: true,
        sntRightsTeamId: true,
        leaguePlayerId: true,
        leaguePlayer: { select: { player: { select: { name: true } } } },
      },
    });
    return new Map<number, unknown>(
      offers.map((o) => [
        o.sntTradeId!,
        {
          label: 'Sign-and-trade',
          offerId: o.id,
          status: o.status,
          leaguePlayerId: o.leaguePlayerId,
          playerName: o.leaguePlayer.player.name,
          signingTeamId: o.sntRightsTeamId,
          receivingTeamId: o.teamId,
          contractType: o.contractType,
          salaries: o.salaries,
          years: o.salaries.length,
          total: o.salaries.reduce((s, x) => s + x, 0),
          playerOption: o.playerOption,
          teamOption: o.teamOption,
        },
      ]),
    );
  }

  async findOne(leagueId: number, tradeId: number) {
    const trade = await this.prisma.trade.findFirst({
      where: { id: tradeId, leagueId },
      select: TRADE_SELECT,
    });
    if (!trade) {
      throw new AppError(HttpStatus.NOT_FOUND, 'Trade not found');
    }
    await this.nameTradedExceptions([trade]);

    // The detail is judged again, now, rather than replaying whatever the
    // proposal said: a roster or a contract may have moved since, and an
    // owner deciding whether to accept needs today's numbers. A trade that
    // has already been processed is left alone, because its sides no longer
    // describe anything that could happen.
    const settled =
      trade.status === TradeStatus.processed ||
      trade.status === TradeStatus.approved;

    let evaluation: ReturnType<TradeService['judge']> | null = null;
    if (!settled) {
      const league = await this.leagueState(leagueId);
      const teams = trade.teams.map((row) => row.team);
      const sides = await this.buildSides(
        leagueId,
        teams,
        trade.assets.map((asset) => ({
          kind: asset.kind,
          fromTeamId: asset.fromTeamId,
          toTeamId: asset.toTeamId,
          salary: asset.salary,
          leaguePlayerId: asset.leaguePlayer?.id ?? null,
          playerName: asset.leaguePlayer?.player.name ?? null,
          tradeAcquiredAt: asset.leaguePlayer?.tradeAcquiredAt ?? null,
          slotType: asset.leaguePlayer?.slotType ?? null,
          tradeExceptionId: asset.tradeException?.id ?? null,
          takeInWith: asset.takeInWith,
          takeInDpeId: asset.takeInDpeId,
        })),
        league,
      );
      evaluation = this.judge(sides, teams, league);
    }

    const snt = await this.signAndTradeTerms([trade.id]);
    const deals = await pickDealViews(this.prisma, leagueId, [trade]);
    return {
      ...this.toTrade(trade, deals),
      evaluation,
      signAndTrade: snt.get(trade.id) ?? null,
    };
  }

  /**
   * Proposes a trade.
   *
   * An illegal trade is recorded rather than refused, the same way an illegal
   * free agency offer is: the commissioner decides what to do about it, and a
   * proposal that silently never existed is harder to argue about than one
   * marked as failing.
   */
  async propose(leagueId: number, userId: number, payload: ProposeTradeDto) {
    const teamIds = [
      ...new Set(payload.assets.flatMap((a) => [a.fromTeamId, a.toTeamId])),
    ];
    if (teamIds.length < 2) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'A trade needs at least two teams.',
      );
    }

    const teams = await this.prisma.team.findMany({
      where: { id: { in: teamIds }, leagueId },
      select: { id: true, name: true, abbr: true },
    });
    if (teams.length !== teamIds.length) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'One of those teams is not in this league.',
      );
    }

    // The proposer must hold one of the teams, or run the league. Without
    // this any member could propose a deal between two teams they have
    // nothing to do with.
    const proposerTeamId = await this.assertMayPropose(
      leagueId,
      teamIds,
      userId,
    );

    const league = await this.leagueState(leagueId);
    const assets = await this.resolveAssets(leagueId, payload, league);
    await this.assertPlayersTradeable(leagueId, assets);
    // §13: the proposing team handles its own live offers first.
    if (this.hooks.dfa && proposerTeamId) {
      await this.hooks.dfa.assertNoConflicts(
        leagueId,
        assets,
        [proposerTeamId],
        null,
      );
    }
    const sides = await this.buildSides(leagueId, teams, assets, league);

    const checks = checkTrade(sides, {
      cap: league.cap,
      salaryMatching: league.salaryMatching,
      apronRules: league.apronRules,
      deadlinePassed: league.deadlinePassed,
      deadlineLabel: league.deadlineLabel,
      rosterMinimum: league.rosterMinimum,
      rookieMinimum: league.rookieMinimum,
    });

    const trade = await this.prisma.$transaction(async (tx) => {
      const created = await tx.trade.create({
        data: {
          leagueId,
          proposedById: userId,
          message: payload.message?.trim() || null,
          requiresApproval: league.commissionerTradeApproval,
          checks: checks as unknown as Prisma.InputJsonValue,
          teams: {
            create: teams.map((team) => ({
              teamId: team.id,
              // The proposing team has said yes by proposing.
              response:
                team.id === proposerTeamId
                  ? TradeResponse.accepted
                  : TradeResponse.pending,
              respondedById: team.id === proposerTeamId ? userId : null,
              respondedAt: team.id === proposerTeamId ? new Date() : null,
            })),
          },
          assets: {
            create: assets.map((asset) => ({
              kind: asset.kind,
              fromTeamId: asset.fromTeamId,
              toTeamId: asset.toTeamId,
              leaguePlayerId: asset.leaguePlayerId,
              tradeExceptionId: asset.tradeExceptionId,
              draftPickId: asset.draftPickId,
              salary: asset.salary,
              protectedTopN: asset.protectedTopN,
              protectionOutcome: asset.protectionOutcome,
              protectionFinalYear: asset.protectionFinalYear,
              protectionNote: asset.protectionNote,
              rolloverTopN: asset.rolloverTopN,
              convertSecondRounds: asset.convertSecondRounds,
              conveysAfterPickId: asset.conveysAfterPickId,
              protectionSteps: json(asset.protectionSteps),
              secondRounds: json(asset.secondRounds),
              swapWithPickId: asset.swapWithPickId ?? null,
              swapTopN: asset.swapTopN ?? null,
              choiceMode: asset.choiceMode ?? null,
              choicePickIds: asset.choicePickIds ?? [],
              takeInWith: asset.takeInWith,
              takeInDpeId: asset.takeInDpeId,
            })),
          },
        },
        select: { id: true },
      });
      return created;
    });

    // The bell, as well as the dashboard. An offer showed up on one screen
    // and nowhere else, so an owner only found out by going looking.
    await this.notifyRecipients(leagueId, trade.id, teamIds, proposerTeamId);

    return this.findOne(leagueId, trade.id);
  }

  /**
   * Tells the other owners an offer is waiting.
   *
   * Outside the transaction and never allowed to throw: a trade that was
   * written must not be undone because a notification row failed.
   */
  private async notifyRecipients(
    leagueId: number,
    tradeId: number,
    teamIds: number[],
    proposerTeamId: number | null,
  ) {
    try {
      const [holders, league] = await Promise.all([
        this.prisma.teamMember.findMany({
          where: {
            leagueId,
            teamId: { in: teamIds.filter((id) => id !== proposerTeamId) },
          },
          select: {
            userId: true,
            team: { select: { name: true, abbr: true } },
          },
        }),
        this.prisma.league.findUnique({
          where: { id: leagueId },
          select: { name: true },
        }),
      ]);

      if (holders.length === 0) return;

      await this.notifications.notifyMany(
        holders.map((holder) => ({
          userId: holder.userId,
          type: NotificationType.tradeProposal,
          title: 'New trade offer',
          detail: `${holder.team.name} has a trade offer waiting in ${league?.name ?? 'your league'}.`,
          leagueId,
          link: '/my-team/trade-center',
        })),
      );
    } catch {
      // Swallowed on purpose: see the note above.
    }
  }

  /**
   * The same judgement as proposing, with nothing written.
   *
   * The builder asks again on every change, so this one is allowed to be
   * handed a trade that is not finished: the checks come back as they stand.
   * The cap lines come back for every team on screen, sending or not, because
   * a card has numbers to show before anything has been picked from it.
   */
  async evaluate(leagueId: number, userId: number, payload: EvaluateTradeDto) {
    const teamIds = [
      ...new Set([
        ...payload.teamIds,
        ...payload.assets.flatMap((asset) => [
          asset.fromTeamId,
          asset.toTeamId,
        ]),
      ]),
    ];
    if (teamIds.length < 2) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'A trade needs at least two teams.',
      );
    }

    const teams = await this.prisma.team.findMany({
      where: { id: { in: teamIds }, leagueId },
      select: { id: true, name: true, abbr: true },
    });
    if (teams.length !== teamIds.length) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'One of those teams is not in this league.',
      );
    }

    await this.assertMayPropose(leagueId, teamIds, userId);

    const league = await this.leagueState(leagueId);
    const assets = await this.resolveAssets(leagueId, payload, league);
    const sides = await this.buildSides(leagueId, teams, assets, league);

    return this.judge(sides, teams, league);
  }

  /**
   * The verdict on a set of sides: every rule, and the numbers each team's
   * card shows.
   *
   * Shared by the dry run and by a trade's own detail, so the figures an owner
   * reads on a pending offer are the same ones the builder showed and are
   * worked out by the same code.
   */
  private judge(
    sides: TradeSide[],
    teams: { id: number; abbr: string }[],
    league: Awaited<ReturnType<TradeService['leagueState']>>,
  ) {
    const checks = checkTrade(sides, {
      cap: league.cap,
      salaryMatching: league.salaryMatching,
      apronRules: league.apronRules,
      deadlinePassed: league.deadlinePassed,
      deadlineLabel: league.deadlineLabel,
      rosterMinimum: league.rosterMinimum,
      rookieMinimum: league.rookieMinimum,
    });

    const cap = league.cap;
    const abbrOf = new Map(teams.map((team) => [team.id, team.abbr]));

    return {
      isLegal: tradeIsLegal(checks),
      capIsSet: cap.isSet,
      salaryMatching: league.salaryMatching,
      apronRules: league.apronRules,
      deadlinePassed: league.deadlinePassed,
      deadlineLabel: league.deadlineLabel,
      checks,
      teams: sides.map((side) => {
        const after = committedAfter(side);
        const tierBefore = tierFor(side.committed, cap, side.capHolds);
        const tier = tierFor(after, cap, side.capHolds);
        // V6 — cap holds count toward cap room only, so the tax and apron
        // lines are measured from the books without them.
        const afterForTax = after - (side.capHolds ?? 0);
        const matching = league.salaryMatching
          ? maxIncomingSalary({
              outgoing: side.outgoing,
              tierAfter: tier,
              cap,
              capRoomBefore: cap.salaryCap - side.committed,
              wasBelowCapBefore: side.committed < cap.salaryCap,
              // V6 5.4 — a Repeat Taxpayer over the tax matches at 100%; the
              // card shows the same limit the check applies.
              isRepeatTaxpayer: side.isRepeatTaxpayer,
            })
          : null;

        return {
          teamId: side.teamId,
          teamName: side.teamName,
          teamAbbr: abbrOf.get(side.teamId) ?? null,
          shortName: side.shortName,
          tier,
          tierLabel: TIER_LABEL[tier],
          // The card leads with the move, not the destination, so it needs
          // both ends of it.
          tierBefore,
          tierBeforeLabel: TIER_LABEL[tierBefore],
          tierChanged: tier !== tierBefore,
          playersIn: side.incomingPlayers.length,
          playersOut: side.outgoingPlayers.length,
          incoming: side.incoming,
          outgoing: side.outgoing,
          salaryBefore: side.committed,
          salaryAfter: after,
          // Net salary used to be reported alongside this and always equalled
          // it, so only the one name is kept.
          capImpact: after - side.committed,
          rosterBefore: side.rosterCount,
          rosterAfter: rosterAfter(side),
          maxRosterSize: side.maxRosterSize,
          rosterMinimum: league.rosterMinimum,
          // Rule 4.9 — the two-way pool is its own line, never folded into
          // the 15.
          twoWayBefore: side.twoWayCount,
          twoWayAfter: twoWayAfter(side),
          maxTwoWay: side.maxTwoWay,
          // Each line is measured from where this team lands, so the card
          // can say "$800,000 Over" without doing the arithmetic itself.
          lines: [
            capLine('Salary Cap', cap.salaryCap, after),
            capLine('Luxury Tax', cap.luxuryTax, afterForTax),
            capLine('First Apron', cap.firstApron, afterForTax),
            capLine('Second Apron', cap.secondApron, afterForTax),
          ],
          // V6 5.3 — the traded player exception this trade will create for
          // the team, with the date it would expire if processed today.
          tradeException: league.allowTradeExceptions
            ? this.previewException(side)
            : null,
          // V6 5.2 — salary taken in with exceptions isn't matched.
          takenIn: takenInSalary(side),
          takeInOptions: takeInChoices(side, cap),
          maxIncoming: matching?.limit ?? null,
          maxIncomingRule: matching?.ruleName ?? null,
          maxIncomingFormula: matching?.formula ?? null,
          hardCap: side.hardCap
            ? {
                label: APRON_LABEL[side.hardCap.apron],
                amount: side.hardCap.amount,
                trigger: side.hardCap.trigger,
              }
            : null,
        };
      }),
    };
  }

  private previewException(side: TradeSide) {
    const created = tpeCreated(side);
    if (!created) return null;
    return {
      ...created,
      expiresAt: new Date(
        Date.now() + EXCEPTION_DAYS * 24 * 60 * 60 * 1000,
      ).toISOString(),
    };
  }

  /** A team answers. The last yes moves the trade on. */
  async respond(
    leagueId: number,
    tradeId: number,
    teamId: number,
    userId: number,
    accept: boolean,
  ) {
    const trade = await this.prisma.trade.findFirst({
      where: { id: tradeId, leagueId },
      select: { id: true, status: true, requiresApproval: true, teams: true },
    });
    if (!trade) {
      throw new AppError(HttpStatus.NOT_FOUND, 'Trade not found');
    }
    if (trade.status !== TradeStatus.proposed) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'This trade is no longer open for an answer.',
      );
    }

    const side = trade.teams.find((row) => row.teamId === teamId);
    if (!side) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'That team is not in this trade.',
      );
    }
    await this.assertMayManage(leagueId, teamId, userId);

    if (accept && this.hooks.dfa) {
      const assets = await this.prisma.tradeAsset.findMany({
        where: { tradeId },
        select: {
          kind: true,
          fromTeamId: true,
          toTeamId: true,
          leaguePlayerId: true,
          salary: true,
        },
      });
      await this.hooks.dfa.assertNoConflicts(
        leagueId,
        assets as TradeAssetLike[],
        [teamId],
        tradeId,
      );
    }

    await this.prisma.tradeTeam.update({
      where: { id: side.id },
      data: {
        response: accept ? TradeResponse.accepted : TradeResponse.declined,
        respondedById: userId,
        respondedAt: new Date(),
      },
    });

    if (!accept) {
      await this.prisma.trade.update({
        where: { id: tradeId },
        data: { status: TradeStatus.declined },
      });
      await this.hooks.dfa?.onClosed(leagueId, tradeId, 'declined');
      return this.findOne(leagueId, tradeId);
    }

    const answers = await this.prisma.tradeTeam.findMany({
      where: { tradeId },
      select: { response: true },
    });
    const allAccepted = answers.every(
      (row) => row.response === TradeResponse.accepted,
    );

    if (
      allAccepted &&
      this.hooks.dfa &&
      (await this.hooks.dfa.onAllAccepted(leagueId, tradeId))
    ) {
      // A sign-and-trade: Team A's acceptance sends the contract to the
      // player; the trade itself goes through only if he picks it.
      return this.findOne(leagueId, tradeId);
    }

    if (allAccepted) {
      if (trade.requiresApproval) {
        await this.prisma.trade.update({
          where: { id: tradeId },
          data: { status: TradeStatus.awaitingApproval },
        });
      } else {
        // The league's setting says trades process automatically once every
        // team accepts, so nothing waits for a commissioner.
        await this.process(leagueId, tradeId);
      }
    }

    return this.findOne(leagueId, tradeId);
  }

  async withdraw(leagueId: number, tradeId: number, userId: number) {
    const trade = await this.prisma.trade.findFirst({
      where: { id: tradeId, leagueId },
      select: { id: true, status: true, proposedById: true },
    });
    if (!trade) {
      throw new AppError(HttpStatus.NOT_FOUND, 'Trade not found');
    }
    if (trade.proposedById !== userId) {
      throw new AppError(
        HttpStatus.FORBIDDEN,
        'Only the team that proposed a trade can withdraw it.',
      );
    }
    if (
      trade.status !== TradeStatus.proposed &&
      trade.status !== TradeStatus.awaitingApproval
    ) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'This trade can no longer be withdrawn.',
      );
    }

    await this.prisma.trade.update({
      where: { id: tradeId },
      data: { status: TradeStatus.withdrawn },
    });
    await this.hooks.dfa?.onClosed(leagueId, tradeId, 'withdrawn');
    return this.findOne(leagueId, tradeId);
  }

  async reject(
    leagueId: number,
    tradeId: number,
    userId: number,
    reason?: string,
  ) {
    const trade = await this.prisma.trade.findFirst({
      where: { id: tradeId, leagueId },
      select: { id: true, status: true },
    });
    if (!trade) {
      throw new AppError(HttpStatus.NOT_FOUND, 'Trade not found');
    }
    if (trade.status !== TradeStatus.awaitingApproval) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'Only a trade waiting for approval can be rejected.',
      );
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.trade.update({
        where: { id: tradeId },
        data: {
          status: TradeStatus.rejected,
          approvedById: userId,
          approvedAt: new Date(),
          rejectedReason: reason?.trim() || null,
        },
      });

      // A trade the commissioner turned down is league news too: the owners
      // who agreed it will want to know why, and from one place.
      const sides = await tx.tradeTeam.findMany({
        where: { tradeId },
        select: {
          teamId: true,
          team: { select: { name: true, abbr: true, logo: true } },
        },
      });

      await this.news.publishVeto(tx, {
        leagueId,
        tradeId,
        reason: reason?.trim() || null,
        teams: sides.map((side) => ({
          teamId: side.teamId,
          name: side.team.name,
          abbr: side.team.abbr,
          logo: side.team.logo,
        })),
      });
    });

    return this.findOne(leagueId, tradeId);
  }

  async approve(leagueId: number, tradeId: number, userId: number) {
    const trade = await this.prisma.trade.findFirst({
      where: { id: tradeId, leagueId },
      select: { id: true, status: true },
    });
    if (!trade) {
      throw new AppError(HttpStatus.NOT_FOUND, 'Trade not found');
    }
    if (trade.status !== TradeStatus.awaitingApproval) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'Only a trade waiting for approval can be approved.',
      );
    }

    await this.prisma.trade.update({
      where: { id: tradeId },
      data: {
        status: TradeStatus.approved,
        approvedById: userId,
        approvedAt: new Date(),
      },
    });

    return this.process(leagueId, tradeId);
  }

  /**
   * Moves everything. One transaction, because a trade that half happened is
   * worse than one that did not: a player on two rosters, or on none.
   */
  private async process(
    leagueId: number,
    tradeId: number,
    opts: { signAndTrade?: boolean } = {},
  ) {
    const trade = await this.prisma.trade.findFirstOrThrow({
      where: { id: tradeId, leagueId },
      select: {
        id: true,
        assets: {
          select: {
            kind: true,
            fromTeamId: true,
            toTeamId: true,
            salary: true,
            leaguePlayerId: true,
            tradeExceptionId: true,
            draftPickId: true,
            protectedTopN: true,
            protectionOutcome: true,
            protectionFinalYear: true,
            protectionNote: true,
            rolloverTopN: true,
            convertSecondRounds: true,
            conveysAfterPickId: true,
            protectionSteps: true,
            secondRounds: true,
            swapWithPickId: true,
            swapTopN: true,
            choiceMode: true,
            choicePickIds: true,
            takeInWith: true,
            takeInDpeId: true,
            // Read for the League News post written at the end of this
            // method, which names the players and picks that moved.
            leaguePlayer: {
              select: {
                id: true,
                tradeAcquiredAt: true,
                slotType: true,
                player: { select: { name: true, position: true } },
                // V7 item 15: the current deal first, then any extension.
                contracts: {
                  where: { isActive: true },
                  select: { id: true, endSeasonStartYear: true },
                  orderBy: { startSeasonStartYear: 'asc' },
                },
              },
            },
            draftPick: {
              select: {
                seasonStartYear: true,
                round: true,
                originalTeamId: true,
                currentTeamId: true,
                protectedTopN: true,
                protectionOutcome: true,
                protectionFinalYear: true,
                rolloverTopN: true,
                convertSecondRounds: true,
                conveysAfterPickId: true,
                protectionSteps: true,
                secondRounds: true,
                keptByTeamId: true,
                originalTeam: { select: { abbr: true } },
              },
            },
          },
        },
        teams: {
          select: {
            teamId: true,
            team: {
              select: { id: true, name: true, abbr: true, logo: true },
            },
          },
        },
      },
    });

    // V6 6.2 — the Stepien rule again at the moment the picks move: another
    // trade may have changed a team's firsts since this one was offered.
    await this.assertStepien(
      leagueId,
      trade.teams.map((team) => team.teamId),
      trade.assets
        // A swap moves no pick until its draft order is set.
        .filter((asset) => asset.draftPick && !asset.swapWithPickId)
        .map((asset) => ({
          draftPickId: asset.draftPickId,
          toTeamId: asset.toTeamId,
          ...this.carriedTerms(asset),
        })),
    );

    // The last season of each moving player's deal, for the terms a post
    // shows beside his name. Read before the contracts are reassigned.
    const endSeasonByPlayer = new Map<string, number | null>(
      trade.assets
        .filter((asset) => asset.leaguePlayer)
        .map((asset) => [
          asset.leaguePlayer!.player.name,
          asset.leaguePlayer!.contracts.length
            ? Math.max(
                ...asset.leaguePlayer!.contracts.map(
                  (c) => c.endSeasonStartYear,
                ),
              )
            : null,
        ]),
    );

    const league = await this.leagueState(leagueId);
    const expiresAt = new Date(
      Date.now() + EXCEPTION_DAYS * 24 * 60 * 60 * 1000,
    );

    // Rule 5.9 exempts a player absorbed into cap room, so the two-month
    // clock is only started for teams that had to match salaries. Worked out
    // before anything moves, because afterwards the payroll it is judged on
    // has already changed.
    // buildSides wants the player details flat; the trade rows carry them
    // nested under leaguePlayer.
    const assetsForRules = trade.assets.map((asset) => ({
      kind: asset.kind,
      fromTeamId: asset.fromTeamId,
      toTeamId: asset.toTeamId,
      salary: asset.salary,
      leaguePlayerId: asset.leaguePlayerId,
      playerName: asset.leaguePlayer?.player.name ?? null,
      tradeAcquiredAt: asset.leaguePlayer?.tradeAcquiredAt ?? null,
      slotType: asset.leaguePlayer?.slotType ?? null,
      tradeExceptionId: asset.tradeExceptionId,
      takeInWith: asset.takeInWith,
      takeInDpeId: asset.takeInDpeId,
    }));

    const sidesBefore = await this.buildSides(
      leagueId,
      trade.teams.map((row) => row.team),
      assetsForRules,
      league,
    );

    // Judged again here, not only when the offer was written.
    //
    // An offer is deliberately allowed to be recorded while it breaks a rule,
    // so a commissioner can see what was attempted. Processing it is a
    // different thing: this is the moment the players actually move, and
    // between the proposal and the last acceptance a team can sign, waive or
    // trade someone else and turn a legal deal into an illegal one. Rule 4.3
    // in particular blocks every move that would leave a team over its hard
    // cap, so the ceiling has to be measured against the rosters as they are
    // now.
    const ruleContext = {
      cap: league.cap,
      salaryMatching: league.salaryMatching,
      apronRules: league.apronRules,
      deadlinePassed: league.deadlinePassed,
      deadlineLabel: league.deadlineLabel,
      rosterMinimum: league.rosterMinimum,
      rookieMinimum: league.rookieMinimum,
    };
    const finalChecks = checkTrade(sidesBefore, ruleContext);

    // §13: nothing goes through that would break a team's live offers or
    // agreed deals; each team resolves its own before this point.
    if (this.hooks.dfa && !opts.signAndTrade) {
      await this.hooks.dfa.assertNoConflicts(
        leagueId,
        trade.assets as unknown as TradeAssetLike[],
        trade.teams.map((row) => row.teamId),
        tradeId,
      );
    }

    if (!tradeIsLegal(finalChecks)) {
      const blocking = blockingChecks(finalChecks);
      await this.prisma.trade.update({
        where: { id: tradeId },
        data: {
          status: TradeStatus.rejected,
          rejectedReason:
            blocking[0]?.label ?? 'This trade breaks a league rule.',
          checks: finalChecks as unknown as Prisma.InputJsonValue,
        },
      });
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        blocking.length === 1
          ? blocking[0].label
          : `This trade can no longer be processed: ${blocking
              .map((check) => check.label)
              .join('; ')}.`,
      );
    }

    const absorbing = new Set(
      sidesBefore
        .filter(
          (side) =>
            maxIncomingSalary({
              outgoing: side.outgoing,
              tierAfter: tierFor(
                committedAfter(side),
                league.cap,
                side.capHolds,
              ),
              cap: league.cap,
              capRoomBefore: league.cap.salaryCap - side.committed,
              wasBelowCapBefore: side.committed < league.cap.salaryCap,
            }).usedCapRoom,
        )
        .map((side) => side.teamId),
    );
    const acquiredAt = new Date();

    await this.prisma.$transaction(async (tx) => {
      for (const asset of trade.assets) {
        if (asset.kind === TradeAssetKind.player && asset.leaguePlayerId) {
          await tx.leaguePlayer.update({
            where: { id: asset.leaguePlayerId },
            data: {
              teamId: asset.toTeamId,
              // Rule 5.9 — the two-month aggregation wait runs from here.
              tradeAcquiredAt: absorbing.has(asset.toTeamId)
                ? null
                : acquiredAt,
            },
          });
          await tx.contract.updateMany({
            where: { leaguePlayerId: asset.leaguePlayerId, isActive: true },
            data: { teamId: asset.toTeamId },
          });
        }

        if (
          asset.kind === TradeAssetKind.tradeException &&
          asset.tradeExceptionId &&
          asset.toTeamId !== asset.fromTeamId
        ) {
          // Rule 7.5 — an exception does not split when it is traded; the
          // whole remaining balance changes hands.
          await tx.tradeException.update({
            where: { id: asset.tradeExceptionId },
            data: { teamId: asset.toTeamId },
          });
        }

        // V8 item 5 — a swap right: the picks stay put until the draft
        // order is set, and the right goes with either pick if traded.
        if (
          asset.kind === TradeAssetKind.draftPick &&
          asset.draftPickId &&
          asset.swapWithPickId &&
          asset.draftPick
        ) {
          await tx.pickSwap.create({
            data: {
              leagueId,
              tradeId: trade.id,
              seasonStartYear: asset.draftPick.seasonStartYear,
              round: asset.draftPick.round,
              givingPickId: asset.draftPickId,
              holderPickId: asset.swapWithPickId,
              protectionTopN: asset.swapTopN,
              note: asset.protectionNote,
            },
          });
          continue;
        }

        // V8 item 5 — the better or worse of 2-3 of the sender's picks,
        // decided once that draft's order is set.
        if (asset.kind === TradeAssetKind.pickChoice && asset.choiceMode) {
          const first = await tx.draftPick.findFirstOrThrow({
            where: { id: asset.choicePickIds[0], leagueId },
            select: { seasonStartYear: true, round: true },
          });
          await tx.pickChoice.create({
            data: {
              leagueId,
              tradeId: trade.id,
              seasonStartYear: first.seasonStartYear,
              round: first.round,
              mode: asset.choiceMode,
              pickIds: asset.choicePickIds,
              fromTeamId: asset.fromTeamId,
              toTeamId: asset.toTeamId,
              note: asset.protectionNote,
            },
          });
          continue;
        }

        if (asset.kind === TradeAssetKind.draftPick && asset.draftPickId) {
          // Only `currentTeamId` moves. `originalTeamId` never does: every
          // protection and the back-to-back rule are read against the team
          // the pick was born to.
          // Rules 12.5-12.7 — the terms travel with the pick. `owedToTeamId`
          // points at the team the protection owes it to, which matters while
          // a protection holds and the original team keeps the pick.
          // V6 6.1 — a pick that already carried a protection when it was
          // acquired keeps it: only a pick with none can be given one.
          const terms = this.carriedTerms(asset);
          await tx.draftPick.update({
            where: { id: asset.draftPickId },
            data: {
              currentTeamId: asset.toTeamId,
              ...terms,
              protectionSteps: json(terms.protectionSteps),
              secondRounds: json(terms.secondRounds),
              owedToTeamId:
                terms.protectedTopN !== null ? asset.toTeamId : null,
              ...(asset.protectionNote ? { note: asset.protectionNote } : {}),
            },
          });

          // Rule 12.10 — both teams' pick pages show the terms and the
          // current status, which means the trail has to be kept.
          await tx.draftPickEvent.create({
            data: {
              pickId: asset.draftPickId,
              fromTeamId: asset.fromTeamId,
              toTeamId: asset.toTeamId,
              tradeId: trade.id,
              reason: `Trade #${trade.id}`,
            },
          });
        }
      }

      // Rule 7.4 — what an exception absorbed comes off its balance, and an
      // exception with nothing left is retired rather than deleted, so the
      // trade that spent it still has something to point at.
      for (const side of sidesBefore) {
        for (const spent of exceptionSpend(side, ruleContext)) {
          const row = side.exceptions.find((one) => one.id === spent.id);
          const left = Math.max(0, (row?.remaining ?? 0) - spent.absorbed);
          await tx.tradeException.update({
            where: { id: spent.id },
            data: { remaining: left, isActive: left > 0 },
          });
        }
      }

      // V6 5.2 — what the salary exceptions took in comes off them (the
      // ledger the cap sheet, free agency and later trades read), and a
      // Disabled Player Exception is spent.
      for (const side of sidesBefore) {
        for (const row of side.takeIns ?? []) {
          await tx.salaryExceptionTradeUse.create({
            data: {
              leagueId,
              teamId: side.teamId,
              seasonStartYear: league.seasonStartYear,
              kind: row.kind,
              amount: row.salary,
              leaguePlayerId: row.leaguePlayerId,
              tradeId: trade.id,
            },
          });
          if (row.kind === TradeTakeIn.disabledPlayer && row.dpeId) {
            const asset = trade.assets.find(
              (one) => one.leaguePlayerId === row.leaguePlayerId,
            );
            await tx.disabledPlayerException.update({
              where: { id: row.dpeId },
              data: {
                usedAt: new Date(),
                usedContractId: asset?.leaguePlayer?.contracts[0]?.id ?? null,
                usedFor: `Trade #${trade.id}: ${row.name}`,
              },
            });
          }
        }
      }

      // Exceptions are created from what actually moved, after the moves, so
      // a trade edited between proposal and approval cannot mint one from
      // figures that are no longer true.
      for (const row of trade.teams) {
        const out = trade.assets.filter((a) => a.fromTeamId === row.teamId);
        const outgoingSalaries = out
          .filter((a) => a.kind === TradeAssetKind.player)
          .map((a) => a.salary);
        const incoming = trade.assets
          .filter((a) => a.toTeamId === row.teamId)
          .reduce((sum, a) => sum + a.salary, 0);

        const value = exceptionFor({
          largestOutgoing:
            outgoingSalaries.length > 0 ? Math.max(...outgoingSalaries) : 0,
          incoming,
        });

        // Rule 4.2 — the ceiling is bought by the move, so it is written
        // with the move. The checks at proposal time already refused a trade
        // that could not carry it.
        if (league.apronRules) {
          const triggers: HardCapTrigger[] = [];
          // V6 5.2 — salary taken in with an exception isn't matched, so it
          // doesn't count as taking back more; the exception buys its own.
          const takeIns =
            sidesBefore.find((side) => side.teamId === row.teamId)?.takeIns ??
            [];
          const matchedIncoming =
            incoming - takeIns.reduce((sum, one) => sum + one.salary, 0);
          if (matchedIncoming > out.reduce((sum, a) => sum + a.salary, 0)) {
            triggers.push(HardCapTrigger.tookBackMoreSalary);
          }
          for (const one of takeIns) {
            const bought = TAKE_IN_RULES[one.kind].hardCap;
            if (bought && !triggers.includes(bought)) triggers.push(bought);
          }
          if (outgoingSalaries.length > 1) {
            triggers.push(HardCapTrigger.aggregatedSalaries);
          }

          for (const trigger of triggers) {
            await this.hardCap.apply({
              leagueId,
              teamId: row.teamId,
              seasonStartYear: league.seasonStartYear,
              trigger,
              cap: league.cap,
              sourceTradeId: trade.id,
              tx,
            });
          }
        }

        if (value !== null && league.allowTradeExceptions) {
          await tx.tradeException.create({
            data: {
              leagueId,
              teamId: row.teamId,
              // V6 5.3 — named after the highest-paid player sent out.
              label: (() => {
                const named = namesFromOutgoing(
                  out
                    .filter((a) => a.leaguePlayer)
                    .map((a) => ({
                      name: a.leaguePlayer!.player.name,
                      salary: a.salary,
                    })),
                );
                return named
                  ? tpeLabel(named.namedAfter)
                  : `Trade #${trade.id}`;
              })(),
              amount: value,
              remaining: value,
              expiresAt,
              sourceTradeId: trade.id,
            },
          });
        }
      }

      const processedAt = new Date();

      await tx.trade.update({
        where: { id: tradeId },
        data: { status: TradeStatus.processed, processedAt },
      });

      // Inside the same transaction: a trade that rolls back must not leave a
      // post behind saying it happened. The cap figures come from the sides
      // read before anything moved, which is the only moment "before" is true.
      await this.news.publishTrade(tx, {
        leagueId,
        tradeId,
        seasonStartYear: league.seasonStartYear,
        salaryCap: league.cap.salaryCap,
        teams: sidesBefore.map((side) => {
          const team = trade.teams.find(
            (row) => row.teamId === side.teamId,
          )?.team;
          return {
            teamId: side.teamId,
            name: side.teamName,
            abbr: side.teamAbbr,
            logo: team?.logo ?? null,
            capBefore: side.committed,
            capAfter: committedAfter(side),
          };
        }),
        assets: trade.assets.map((asset) => ({
          kind: asset.kind,
          toTeamId: asset.toTeamId,
          salary: asset.salary,
          player: asset.leaguePlayer
            ? {
                name: asset.leaguePlayer.player.name,
                position: asset.leaguePlayer.player.position,
              }
            : null,
          pick: asset.draftPick
            ? {
                seasonStartYear: asset.draftPick.seasonStartYear,
                round: asset.draftPick.round,
                originalTeamAbbr: asset.draftPick.originalTeam.abbr,
                // V8 item 5 — a swap moves a right, not the pick.
                ...(asset.swapWithPickId
                  ? {
                      label: `${draftYearLabel(asset.draftPick.seasonStartYear)} ${roundLabel(asset.draftPick.round)} Swap`,
                    }
                  : {}),
              }
            : asset.kind === TradeAssetKind.pickChoice
              ? {
                  seasonStartYear: 0,
                  round: 0,
                  originalTeamAbbr: null,
                  label: `${asset.choiceMode === 'better' ? 'Better' : 'Worse'} of ${asset.choicePickIds.length} picks`,
                }
              : null,
        })),
        throughByPlayer: endSeasonByPlayer,
        processedAt,
      });
    });

    return this.findOne(leagueId, tradeId);
  }

  // ------------------------------------------------------------------
  // Dynamic Free Agency sign-and-trades (spec §10)
  // ------------------------------------------------------------------

  /**
   * Team B's labelled sign-and-trade: the player (from Team A, at the
   * contract's Year 1) plus Team B's package. Judged like any trade (salary
   * matching, aprons); Team A answers it on the trade screen.
   */
  async proposeSignAndTrade(
    leagueId: number,
    userId: number,
    input: {
      leaguePlayerId: number;
      rightsTeamId: number;
      teamId: number;
      year1: number;
      package: ProposeTradeDto['assets'];
      message: string;
    },
  ) {
    const league = await this.leagueState(leagueId);
    const payload: ProposeTradeDto = {
      assets: [
        {
          kind: TradeAssetKind.player,
          fromTeamId: input.rightsTeamId,
          toTeamId: input.teamId,
          leaguePlayerId: input.leaguePlayerId,
        } as ProposeTradeDto['assets'][number],
        ...input.package,
      ],
      message: input.message,
    };
    const assets = await this.resolveAssets(leagueId, payload, league);
    for (const a of assets) {
      if (a.leaguePlayerId === input.leaguePlayerId) a.salary = input.year1;
    }
    await this.assertPlayersTradeable(leagueId, assets, {
      signAndTradePlayerId: input.leaguePlayerId,
    });
    const teams = await this.prisma.team.findMany({
      where: {
        id: {
          in: [
            input.rightsTeamId,
            input.teamId,
            ...input.package.flatMap((a) => [a.fromTeamId, a.toTeamId]),
          ],
        },
        leagueId,
      },
      select: { id: true, name: true, abbr: true },
    });
    const sides = await this.buildSides(leagueId, teams, assets, league);
    const checks = checkTrade(sides, {
      cap: league.cap,
      salaryMatching: league.salaryMatching,
      apronRules: league.apronRules,
      deadlinePassed: league.deadlinePassed,
      deadlineLabel: league.deadlineLabel,
      rosterMinimum: league.rosterMinimum,
      rookieMinimum: league.rookieMinimum,
    });
    const created = await this.prisma.trade.create({
      data: {
        leagueId,
        proposedById: userId,
        message: input.message,
        requiresApproval: false,
        checks: checks as unknown as Prisma.InputJsonValue,
        teams: {
          create: teams.map((team) => ({
            teamId: team.id,
            response:
              team.id === input.teamId
                ? TradeResponse.accepted
                : TradeResponse.pending,
            respondedById: team.id === input.teamId ? userId : null,
            respondedAt: team.id === input.teamId ? new Date() : null,
          })),
        },
        assets: {
          create: assets.map((asset) => ({
            kind: asset.kind,
            fromTeamId: asset.fromTeamId,
            toTeamId: asset.toTeamId,
            leaguePlayerId: asset.leaguePlayerId,
            tradeExceptionId: asset.tradeExceptionId,
            draftPickId: asset.draftPickId,
            salary: asset.salary,
            protectedTopN: asset.protectedTopN,
            protectionOutcome: asset.protectionOutcome,
            protectionFinalYear: asset.protectionFinalYear,
            protectionNote: asset.protectionNote,
            rolloverTopN: asset.rolloverTopN,
            convertSecondRounds: asset.convertSecondRounds,
            conveysAfterPickId: asset.conveysAfterPickId,
            protectionSteps: json(asset.protectionSteps),
            secondRounds: json(asset.secondRounds),
            swapWithPickId: asset.swapWithPickId ?? null,
            swapTopN: asset.swapTopN ?? null,
            choiceMode: asset.choiceMode ?? null,
            choicePickIds: asset.choicePickIds ?? [],
          })),
        },
      },
      select: { id: true },
    });
    await this.notifyRecipients(
      leagueId,
      created.id,
      teams.map((t) => t.id),
      input.teamId,
    );
    return { tradeId: created.id, checks, legal: tradeIsLegal(checks) };
  }

  /** Re-judges a sign-and-trade after Team B revises the contract (§10 step 6). */
  async rejudgeSignAndTrade(
    leagueId: number,
    tradeId: number,
    leaguePlayerId: number,
    year1: number,
  ) {
    await this.prisma.tradeAsset.updateMany({
      where: { tradeId, leaguePlayerId, kind: TradeAssetKind.player },
      data: { salary: year1 },
    });
    const trade = await this.prisma.trade.findFirstOrThrow({
      where: { id: tradeId, leagueId },
      select: {
        teams: {
          select: { team: { select: { id: true, name: true, abbr: true } } },
        },
        assets: {
          select: {
            kind: true,
            fromTeamId: true,
            toTeamId: true,
            salary: true,
            leaguePlayerId: true,
            tradeExceptionId: true,
            takeInWith: true,
            takeInDpeId: true,
            leaguePlayer: {
              select: {
                tradeAcquiredAt: true,
                slotType: true,
                player: { select: { name: true } },
              },
            },
          },
        },
      },
    });
    const league = await this.leagueState(leagueId);
    const sides = await this.buildSides(
      leagueId,
      trade.teams.map((t) => t.team),
      trade.assets.map((a) => ({
        kind: a.kind,
        fromTeamId: a.fromTeamId,
        toTeamId: a.toTeamId,
        salary: a.salary,
        leaguePlayerId: a.leaguePlayerId,
        playerName: a.leaguePlayer?.player.name ?? null,
        tradeAcquiredAt: a.leaguePlayer?.tradeAcquiredAt ?? null,
        slotType: a.leaguePlayer?.slotType ?? null,
        tradeExceptionId: a.tradeExceptionId,
        takeInWith: a.takeInWith,
        takeInDpeId: a.takeInDpeId,
      })),
      league,
    );
    const checks = checkTrade(sides, {
      cap: league.cap,
      salaryMatching: league.salaryMatching,
      apronRules: league.apronRules,
      deadlinePassed: league.deadlinePassed,
      deadlineLabel: league.deadlineLabel,
      rosterMinimum: league.rosterMinimum,
      rookieMinimum: league.rookieMinimum,
    });
    await this.prisma.trade.update({
      where: { id: tradeId },
      data: { checks: checks as unknown as Prisma.InputJsonValue },
    });
    return { legal: tradeIsLegal(checks), checks };
  }

  /** Sends a re-judged sign-and-trade back to Team A for a new answer. */
  async reopenSignAndTrade(tradeId: number, rightsTeamId: number) {
    await this.prisma.$transaction([
      this.prisma.trade.update({
        where: { id: tradeId },
        data: { status: TradeStatus.proposed },
      }),
      this.prisma.tradeTeam.updateMany({
        where: { tradeId, teamId: rightsTeamId },
        data: {
          response: TradeResponse.pending,
          respondedAt: null,
          respondedById: null,
        },
      }),
    ]);
  }

  /** The player picked it and Team A has signed him: the trade goes through (§10 step 8). */
  async processSignAndTrade(leagueId: number, tradeId: number) {
    return this.process(leagueId, tradeId, { signAndTrade: true });
  }

  /** Team A pulled its approval, or the offer ended: the trade is closed. */
  async closeSignAndTrade(tradeId: number) {
    await this.prisma.trade.updateMany({
      where: {
        id: tradeId,
        status: { in: [TradeStatus.proposed, TradeStatus.accepted] },
      },
      data: { status: TradeStatus.withdrawn },
    });
  }

  async exceptions(leagueId: number, teamId?: number) {
    const rows = await this.prisma.tradeException.findMany({
      where: {
        leagueId,
        isActive: true,
        ...(teamId ? { teamId } : {}),
      },
      select: {
        id: true,
        label: true,
        amount: true,
        remaining: true,
        // Rule 7.3 — one year from creation, so the contracts page can say
        // both when it was earned and how long is left on it.
        createdAt: true,
        expiresAt: true,
        teamId: true,
        sourceTradeId: true,
        team: { select: { id: true, name: true, abbr: true } },
      },
      orderBy: { expiresAt: 'asc' },
    });
    // V6 5.3 — named after the player who created it.
    return withTpeNames(this.prisma, rows);
  }

  /**
   * A commissioner records a Traded Player Exception by hand.
   *
   * Article 7 creates an exception out of a trade, and `process()` writes
   * those itself — nothing here replaces that. This exists for the ones that
   * did not come from a trade processed in this app: a league carried over
   * from somewhere else, or a deal settled off the record. Without it those
   * could not be entered at all, and a team would be short an asset it really
   * holds.
   *
   * Rule 7.4 — an exception is not a trade, so nothing about the team's cap
   * position is checked here. It is only usable inside one.
   */
  async createException(
    leagueId: number,
    payload: {
      teamId: number;
      amount: number;
      remaining?: number;
      expiresAt?: string;
      label?: string;
    },
  ) {
    const league = await this.leagueState(leagueId);
    if (!league.allowTradeExceptions) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'This league has trade exceptions turned off.',
      );
    }

    const team = await this.prisma.team.findFirst({
      where: { id: payload.teamId, leagueId },
      select: { id: true, name: true, abbr: true },
    });
    if (!team) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'That team is not in this league.',
      );
    }

    const remaining = payload.remaining ?? payload.amount;
    if (remaining > payload.amount) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'An exception cannot have more left than it was worth.',
      );
    }

    // Rule 7.2 — a year, unless the commissioner names the date the original
    // trade set.
    const expiresAt = payload.expiresAt
      ? new Date(payload.expiresAt)
      : new Date(Date.now() + EXCEPTION_DAYS * 24 * 60 * 60 * 1000);

    if (Number.isNaN(expiresAt.getTime())) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'That expiry date is not a date.',
      );
    }

    return this.prisma.tradeException.create({
      data: {
        leagueId,
        teamId: team.id,
        label: payload.label?.trim() || `${team.abbr} Trade Exception`,
        amount: payload.amount,
        remaining,
        expiresAt,
        // No source trade: that is the whole point of entering one by hand.
        sourceTradeId: null,
      },
      select: {
        id: true,
        label: true,
        amount: true,
        remaining: true,
        expiresAt: true,
        team: { select: { id: true, name: true, abbr: true } },
      },
    });
  }

  /**
   * A commissioner retires an exception.
   *
   * Deactivated rather than deleted: a trade that already used part of it
   * points at this row, and removing it would leave that trade describing an
   * asset that no longer exists.
   */
  async retireException(leagueId: number, exceptionId: number) {
    const existing = await this.prisma.tradeException.findFirst({
      where: { id: exceptionId, leagueId },
      select: { id: true, isActive: true },
    });
    if (!existing) {
      throw new AppError(HttpStatus.NOT_FOUND, 'Trade exception not found');
    }

    await this.prisma.tradeException.update({
      where: { id: existing.id },
      data: { isActive: false },
    });

    return { id: existing.id, isActive: false };
  }

  private async resolveAssets(
    leagueId: number,
    payload: ProposeTradeDto,
    league: Awaited<ReturnType<TradeService['leagueState']>>,
  ) {
    const seasonStartYear = (await this.leagueState(leagueId)).seasonStartYear;
    const resolved: {
      kind: TradeAssetKind;
      fromTeamId: number;
      toTeamId: number;
      leaguePlayerId: number | null;
      tradeExceptionId: number | null;
      draftPickId: number | null;
      salary: number;
      /** Only on players, for the rule messages that name them. */
      playerName: string | null;
      /** Rule 5.9 — when a trade last brought this player in. */
      tradeAcquiredAt: Date | null;
      /** Rule 4.9 — a two-way player holds no standard roster spot. */
      slotType: RosterSlotType | null;
      /** Rules 12.5-12.7 — the terms agreed on a pick in this trade. */
      protectedTopN: number | null;
      protectionOutcome: PickProtectionOutcome | null;
      protectionFinalYear: number | null;
      protectionNote: string | null;
      rolloverTopN: number | null;
      convertSecondRounds: number | null;
      conveysAfterPickId: number | null;
      /** V8 item 5 — changes each year, 2nds, swaps, better/worse. */
      protectionSteps?: ProtectionSteps | null;
      secondRounds?: SecondRound[] | null;
      swapWithPickId?: number | null;
      swapTopN?: number | null;
      choiceMode?: PickChoiceMode | null;
      choicePickIds?: number[];
      /** V6 5.2 — taken in with a salary exception instead of matching. */
      takeInWith: TradeTakeIn | null;
      takeInDpeId: number | null;
    }[] = [];

    // Loaded once, and only if a pick is actually in the deal: the
    // back-to-back rule is a question about the original team's *other*
    // drafts, so it cannot be answered from the one pick being moved.
    let pickContext: Awaited<ReturnType<typeof this.pickTradingState>> | null =
      null;

    for (const asset of payload.assets) {
      // A trade exception is the one asset that may point at its own holder:
      // that is how a team *uses* its exception to absorb salary (Rule 7.4),
      // as opposed to trading it away (Rule 7.5). Every other asset must move.
      if (
        asset.fromTeamId === asset.toTeamId &&
        asset.kind !== TradeAssetKind.tradeException
      ) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          'An asset cannot be sent to the team that already holds it.',
        );
      }

      // V6 5.2 — only an incoming player can be taken in with an exception.
      const takeInWith =
        asset.kind === TradeAssetKind.player
          ? (asset.takeInWith ?? null)
          : null;
      if (asset.takeInWith && !takeInWith) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          'Only a player can be taken in with a salary exception.',
        );
      }
      if (takeInWith === TradeTakeIn.disabledPlayer && !asset.takeInDpeId) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          'Choose which Disabled Player Exception takes him in.',
        );
      }
      const takeInDpeId =
        takeInWith === TradeTakeIn.disabledPlayer
          ? (asset.takeInDpeId ?? null)
          : null;

      if (asset.kind === TradeAssetKind.player) {
        if (!asset.leaguePlayerId) {
          throw new AppError(
            HttpStatus.BAD_REQUEST,
            'A player asset needs a player.',
          );
        }
        const row = await this.prisma.leaguePlayer.findFirst({
          where: {
            id: asset.leaguePlayerId,
            leagueId,
            teamId: asset.fromTeamId,
          },
          select: {
            id: true,
            tradeAcquiredAt: true,
            slotType: true,
            player: { select: { name: true } },
            // V7 item 15: this season's cap hit is on his current deal, not
            // on an extension that starts later.
            contracts: {
              where: { isActive: true, years: { some: { seasonStartYear } } },
              select: {
                years: {
                  where: { seasonStartYear },
                  select: { capHit: true },
                },
              },
              take: 1,
            },
          },
        });
        if (!row) {
          throw new AppError(
            HttpStatus.BAD_REQUEST,
            'That player is not on the team sending him.',
          );
        }

        resolved.push({
          kind: TradeAssetKind.player,
          fromTeamId: asset.fromTeamId,
          toTeamId: asset.toTeamId,
          leaguePlayerId: row.id,
          tradeExceptionId: null,
          draftPickId: null,
          salary: row.contracts[0]?.years[0]?.capHit ?? 0,
          playerName: row.player.name,
          tradeAcquiredAt: row.tradeAcquiredAt,
          slotType: row.slotType,
          protectedTopN: null,
          protectionOutcome: null,
          protectionFinalYear: null,
          protectionNote: null,
          rolloverTopN: null,
          convertSecondRounds: null,
          conveysAfterPickId: null,
          takeInWith,
          takeInDpeId,
        });
        continue;
      }

      if (asset.kind === TradeAssetKind.draftPick) {
        if (!asset.draftPickId) {
          throw new AppError(
            HttpStatus.BAD_REQUEST,
            'A draft pick asset needs a pick.',
          );
        }

        pickContext ??= await this.pickTradingState(leagueId, seasonStartYear);

        const pick = pickContext.picks.find(
          (row) => row.id === asset.draftPickId,
        );
        if (!pick || pick.currentTeamId !== asset.fromTeamId) {
          throw new AppError(
            HttpStatus.BAD_REQUEST,
            'That draft pick does not belong to the team sending it.',
          );
        }

        // Rule 12.11 — frozen, outside the window, owed under a protection or
        // breaking the back-to-back rule. The message the owner already sees
        // on the Draft Picks page is the one they get back here.
        const reason = untradeableReason(pick, pickContext.picks, {
          currentSeasonStartYear: seasonStartYear,
          windowDrafts: pickContext.windowDrafts,
          allowDraftPickTrading: pickContext.allowDraftPickTrading,
          lockedPickIds: pickContext.lockedPickIds,
        });
        // V6 6.2 — the Stepien rule is judged on the whole trade below, where
        // another team's first in the same deal can make it legal.
        if (reason && reason !== 'backToBack') {
          throw new AppError(
            HttpStatus.BAD_REQUEST,
            `${draftYearLabel(pick.seasonStartYear)} ${roundLabel(pick.round)}: ${UNTRADEABLE_MESSAGE[reason]}`,
          );
        }

        // V8 item 5 — a swap: the receiving team may swap its pick for this
        // one once the draft order is set.
        if (asset.swapWithPickId) {
          resolved.push({
            ...this.swapTerms(asset, pick, pickContext),
            playerName: null,
            tradeAcquiredAt: null,
            slotType: null,
            takeInWith: null,
            takeInDpeId: null,
          });
          continue;
        }

        resolved.push({
          kind: TradeAssetKind.draftPick,
          fromTeamId: asset.fromTeamId,
          toTeamId: asset.toTeamId,
          leaguePlayerId: null,
          tradeExceptionId: null,
          draftPickId: pick.id,
          // A pick carries no salary into the matching sum. It is an asset,
          // not money owed — the same reason an exception carries none.
          salary: 0,
          playerName: null,
          tradeAcquiredAt: null,
          slotType: null,
          ...this.pickProtection(
            asset,
            pick,
            seasonStartYear + pickContext.windowDrafts - 1,
            pickContext,
          ),
          takeInWith: null,
          takeInDpeId: null,
        });
        continue;
      }

      // V8 item 5 — the better or worse of 2-3 of the sender's picks.
      if (asset.kind === TradeAssetKind.pickChoice) {
        pickContext ??= await this.pickTradingState(leagueId, seasonStartYear);
        resolved.push({
          ...this.choiceTerms(asset, pickContext, seasonStartYear),
          playerName: null,
          tradeAcquiredAt: null,
          slotType: null,
          takeInWith: null,
          takeInDpeId: null,
        });
        continue;
      }

      if (!asset.tradeExceptionId) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          'An exception asset needs an exception.',
        );
      }
      const exception = await this.prisma.tradeException.findFirst({
        where: {
          id: asset.tradeExceptionId,
          leagueId,
          teamId: asset.fromTeamId,
          isActive: true,
        },
        select: { id: true, remaining: true, expiresAt: true },
      });
      if (!exception) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          'That exception does not belong to the team sending it.',
        );
      }
      if (exception.expiresAt < new Date()) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          'That exception has expired.',
        );
      }

      // Rule 7.4 against Rule 7.5. An exception kept by its holder is being
      // used to absorb salary; one pointed at another team is being traded,
      // which is a commissioner setting and off in some leagues. The two are
      // told apart by where the asset lands, so neither needs a flag.
      if (
        asset.toTeamId !== asset.fromTeamId &&
        !league.allowTradingTradeExceptions
      ) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          'This league does not allow trade exceptions to be traded. A team can still use its own to take a player in.',
        );
      }

      resolved.push({
        kind: TradeAssetKind.tradeException,
        fromTeamId: asset.fromTeamId,
        toTeamId: asset.toTeamId,
        leaguePlayerId: null,
        tradeExceptionId: exception.id,
        draftPickId: null,
        // An exception carries no salary into the matching sum: it is room,
        // not money owed.
        salary: 0,
        playerName: null,
        tradeAcquiredAt: null,
        slotType: null,
        protectedTopN: null,
        protectionOutcome: null,
        protectionFinalYear: null,
        protectionNote: null,
        rolloverTopN: null,
        convertSecondRounds: null,
        conveysAfterPickId: null,
        takeInWith: null,
        takeInDpeId: null,
      });
    }

    // V6 6.2 — a conditional pick waits on the team's own protected first
    // the draft before, as it stands after this trade; then the Stepien rule
    // on every team in the trade.
    if (pickContext) {
      // A swap moves no pick until its draft order is set.
      const moves = resolved.filter(
        (one) => one.draftPickId !== null && !one.swapWithPickId,
      );
      const after = this.picksAfter(pickContext.picks, moves);
      for (const one of moves) {
        if (!one.conveysAfterPickId) continue;
        const pick = after.find((row) => row.id === one.draftPickId)!;
        const base = conditionalBase(pick, after);
        if (!base || base.id !== one.conveysAfterPickId) {
          throw new AppError(
            HttpStatus.BAD_REQUEST,
            `${draftYearLabel(pick.seasonStartYear)} 1st: a conditional pick conveys the year after the team's own protected ${draftYearLabel(pick.seasonStartYear - 1)} first conveys, and there is no such pick.`,
          );
        }
      }

      const teamIds = [
        ...new Set(
          payload.assets.flatMap((one) => [one.fromTeamId, one.toTeamId]),
        ),
      ];
      await this.assertStepien(leagueId, teamIds, moves, pickContext);
    }

    return resolved;
  }

  /**
   * Rules 12.5-12.7 and V6 6.1 — the protection two owners agreed on for one
   * pick.
   *
   * A protection without an outcome is an obligation nobody can settle, and a
   * rollover without a final year never ends, so both are refused here rather
   * than stored half-written and discovered on draft night. A rollover can't
   * reach past the last draft the league allows trading, and a pick acquired
   * with a protection keeps it: only a pick with none can be given one.
   */
  private pickProtection(
    asset: TradeAssetDto,
    pick: {
      seasonStartYear: number;
      round: number;
      originalTeamId: number;
      currentTeamId: number;
      protectedTopN: number | null;
      protectionOutcome: PickProtectionOutcome | null;
      protectionFinalYear: number | null;
      rolloverTopN: number | null;
      convertSecondRounds: number | null;
      conveysAfterPickId: number | null;
      protectionSteps?: unknown;
      secondRounds?: unknown;
    },
    lastTradeableYear: number,
    ctx: Awaited<ReturnType<TradeService['pickTradingState']>>,
  ): PickTerms & { protectionNote: string | null } {
    const topN = asset.protectedTopN ?? null;
    const note = asset.protectionNote?.trim() || null;
    const none: PickTerms = {
      protectedTopN: null,
      protectionOutcome: null,
      protectionFinalYear: null,
      rolloverTopN: null,
      convertSecondRounds: null,
      conveysAfterPickId: null,
    };

    // V6 6.1 — an acquired pick that already carries a protection (or is a
    // conditional pick) travels on with those terms, unchanged.
    const acquired = pick.currentTeamId !== pick.originalTeamId;
    if (
      acquired &&
      (pick.protectedTopN !== null || pick.conveysAfterPickId !== null)
    ) {
      const asksNew =
        (topN !== null && topN !== pick.protectedTopN) ||
        (asset.conveysAfterPickId !== undefined &&
          asset.conveysAfterPickId !== pick.conveysAfterPickId);
      if (asksNew) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          'This pick already carries a protection. A team can add protection to a pick it acquired only if that pick has no protection yet.',
        );
      }
      return {
        protectedTopN: pick.protectedTopN,
        protectionOutcome: pick.protectionOutcome,
        protectionFinalYear: pick.protectionFinalYear,
        rolloverTopN: pick.rolloverTopN,
        convertSecondRounds: pick.convertSecondRounds,
        conveysAfterPickId: pick.conveysAfterPickId,
        protectionSteps: asSteps(pick.protectionSteps),
        secondRounds: asSeconds(pick.secondRounds),
        protectionNote: note,
      };
    }

    // V6 6.2 — a conditional pick: the team's own first, conveying the year
    // after its protected first the draft before conveys. Checked against
    // that pick once the whole trade is known.
    if (asset.conveysAfterPickId) {
      if (topN !== null || pick.round !== 1 || acquired) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          "Only a team's own unprotected first can be traded as a conditional pick.",
        );
      }
      return {
        ...none,
        conveysAfterPickId: asset.conveysAfterPickId,
        protectionNote: note,
      };
    }

    if (topN === null) {
      if (asset.protectionOutcome || asset.protectionFinalYear) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          'An unprotected pick cannot carry protection terms. Set a protection first, or clear them.',
        );
      }
      return { ...none, protectionNote: note };
    }

    if (!asset.protectionOutcome) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        "A protected pick needs to say what happens if it doesn't convey.",
      );
    }

    // V8 item 5 — only the levels this league's size and settings allow.
    const levels = ctx.levels;
    const levelOk = (n: number) =>
      pick.round === 1 ? isAllowedLevel(levels, n) : n >= 1 && n < levels.teams;
    if (!levelOk(topN)) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        `Top-${topN} isn't one of this league's protection levels.`,
      );
    }

    const terms: PickTerms = {
      ...none,
      protectedTopN: topN,
      protectionOutcome: asset.protectionOutcome,
    };

    // V8 item 5 — the 2nd round picks a conversion turns into: 1 to 4, each
    // the sending team's own 2nd or another 2nd it owns, after `afterYear`.
    const seconds = (afterYear: number): SecondRound[] => {
      const rows = asset.secondRounds ?? [];
      if (rows.length < 1 || rows.length > 4) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          'A pick that converts names 1 to 4 2nd round picks.',
        );
      }
      const ids = new Set<number>();
      return rows.map((row) => {
        const second = ctx.picks.find((one) => one.id === row.pickId);
        if (
          !second ||
          second.round !== 2 ||
          second.currentTeamId !== asset.fromTeamId ||
          second.usedAt
        ) {
          throw new AppError(
            HttpStatus.BAD_REQUEST,
            'Each 2nd round pick has to be one the sending team owns.',
          );
        }
        if (ids.has(second.id)) {
          throw new AppError(
            HttpStatus.BAD_REQUEST,
            'The same 2nd round pick is named twice.',
          );
        }
        ids.add(second.id);
        if (
          second.seasonStartYear <= afterYear ||
          second.seasonStartYear > lastTradeableYear
        ) {
          throw new AppError(
            HttpStatus.BAD_REQUEST,
            `A 2nd round pick it converts to has to be after ${draftYearLabel(afterYear)} and no later than ${draftYearLabel(lastTradeableYear)}.`,
          );
        }
        const secondTopN = row.topN ?? null;
        if (
          secondTopN !== null &&
          (secondTopN < 1 || secondTopN >= levels.teams)
        ) {
          throw new AppError(
            HttpStatus.BAD_REQUEST,
            `A 2nd's protection runs from top-1 to top-${levels.teams - 1} of the round.`,
          );
        }
        return {
          year: second.seasonStartYear,
          pickId: second.id,
          topN: secondTopN,
        };
      });
    };

    if (asset.protectionOutcome === PickProtectionOutcome.changesEachYear) {
      const raw = asset.protectionSteps;
      if (!raw || raw.steps.length === 0) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          'Name the protection for at least one later year.',
        );
      }
      let previous = topN;
      const steps = raw.steps.map((step, index) => {
        const year = pick.seasonStartYear + index + 1;
        if (step.year !== year) {
          throw new AppError(
            HttpStatus.BAD_REQUEST,
            'The later years have to follow one another.',
          );
        }
        if (year > lastTradeableYear) {
          throw new AppError(
            HttpStatus.BAD_REQUEST,
            `A protection can't roll over past ${draftYearLabel(lastTradeableYear)}, the last draft the league allows trading.`,
          );
        }
        if (!levelOk(step.topN) || step.topN > previous) {
          throw new AppError(
            HttpStatus.BAD_REQUEST,
            'Each year must be the same or lighter than the year before.',
          );
        }
        previous = step.topN;
        return { year, topN: step.topN };
      });
      const last = steps[steps.length - 1].year;
      if (raw.then === 'unprotected' && last + 1 > lastTradeableYear) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          `It can't convey unprotected after ${draftYearLabel(lastTradeableYear)}, the last draft the league allows trading.`,
        );
      }
      terms.protectionSteps = { steps, then: raw.then };
      if (raw.then === 'convert') {
        terms.secondRounds = seconds(last);
        terms.convertSecondRounds = terms.secondRounds.length;
      }
      return { ...terms, protectionNote: note };
    }

    if (asset.protectionOutcome === PickProtectionOutcome.rollover) {
      const finalYear = asset.protectionFinalYear ?? null;
      if (finalYear === null) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          'A pick that rolls over has to name the year it finally conveys unprotected.',
        );
      }
      if (finalYear <= pick.seasonStartYear) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          'The final year of a rollover has to be after the draft the pick is in.',
        );
      }
      if (finalYear > lastTradeableYear) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          `A protection can't roll over past ${draftYearLabel(lastTradeableYear)}, the last draft the league allows trading.`,
        );
      }
      terms.protectionFinalYear = finalYear;
      // Null means the same protection in every draft it rolls into.
      terms.rolloverTopN =
        asset.rolloverTopN && asset.rolloverTopN !== topN
          ? asset.rolloverTopN
          : null;
    } else if (asset.protectionOutcome === PickProtectionOutcome.convert) {
      // V8 item 5 — the 2nds are named; an older client sent a count.
      if (asset.secondRounds?.length) {
        terms.secondRounds = seconds(pick.seasonStartYear);
        terms.convertSecondRounds = terms.secondRounds.length;
      } else {
        terms.convertSecondRounds = asset.convertSecondRounds ?? 1;
      }
    }

    return { ...terms, protectionNote: note };
  }

  /**
   * V8 item 5 — a pick swap. The team receiving it holds the right: once the
   * draft order is set, Avora swaps automatically if that team's pick would
   * improve. Both picks must be in the same draft and round, and swap
   * protection uses the same levels as the Protection level dropdown.
   */
  private swapTerms(
    asset: TradeAssetDto,
    pick: { id: number; seasonStartYear: number; round: number },
    ctx: Awaited<ReturnType<TradeService['pickTradingState']>>,
  ) {
    const other = ctx.picks.find((one) => one.id === asset.swapWithPickId);
    if (!other || other.currentTeamId !== asset.toTeamId || other.usedAt) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'A swap is with a pick the team receiving it owns.',
      );
    }
    if (
      other.seasonStartYear !== pick.seasonStartYear ||
      other.round !== pick.round
    ) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'Both picks in a swap must be in the same draft and round.',
      );
    }
    if (
      ctx.swapPickIds.includes(pick.id) ||
      ctx.swapPickIds.includes(other.id)
    ) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'One of these picks is already part of a swap.',
      );
    }
    const topN = asset.swapTopN ?? null;
    if (
      topN !== null &&
      (pick.round === 1
        ? !isAllowedLevel(ctx.levels, topN)
        : topN < 1 || topN >= ctx.levels.teams)
    ) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        `Top-${topN} isn't one of this league's protection levels.`,
      );
    }
    return {
      kind: TradeAssetKind.draftPick,
      fromTeamId: asset.fromTeamId,
      toTeamId: asset.toTeamId,
      leaguePlayerId: null,
      tradeExceptionId: null,
      draftPickId: pick.id,
      salary: 0,
      protectedTopN: null,
      protectionOutcome: null,
      protectionFinalYear: null,
      protectionNote: asset.protectionNote?.trim() || null,
      rolloverTopN: null,
      convertSecondRounds: null,
      conveysAfterPickId: null,
      swapWithPickId: other.id,
      swapTopN: topN,
    };
  }

  /**
   * V8 item 5 — the better or worse of 2 or 3 picks. All in the same draft
   * and round and owned by the sending team. Protection already on a pick
   * applies first; the picks left over stay with the sending team.
   */
  private choiceTerms(
    asset: TradeAssetDto,
    ctx: Awaited<ReturnType<TradeService['pickTradingState']>>,
    seasonStartYear: number,
  ) {
    const ids = [...new Set(asset.choicePickIds ?? [])];
    if (ids.length < 2 || ids.length > 3) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'Better or worse of takes 2 or 3 picks.',
      );
    }
    if (!asset.choiceMode) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'Say whether the other team gets the better or the worse pick.',
      );
    }
    const rows = ids.map((id) => ctx.picks.find((one) => one.id === id));
    for (const row of rows) {
      if (!row || row.currentTeamId !== asset.fromTeamId) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          'Every pick in the group has to be owned by the sending team.',
        );
      }
      const reason = untradeableReason(row, ctx.picks, {
        currentSeasonStartYear: seasonStartYear,
        windowDrafts: ctx.windowDrafts,
        allowDraftPickTrading: ctx.allowDraftPickTrading,
        lockedPickIds: ctx.lockedPickIds,
      });
      if (reason && reason !== 'backToBack') {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          `${draftYearLabel(row.seasonStartYear)} ${roundLabel(row.round)}: ${UNTRADEABLE_MESSAGE[reason]}`,
        );
      }
    }
    const first = rows[0]!;
    if (
      rows.some(
        (row) =>
          row!.seasonStartYear !== first.seasonStartYear ||
          row!.round !== first.round,
      )
    ) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'All picks in the group must be in the same draft and round.',
      );
    }
    return {
      kind: TradeAssetKind.pickChoice,
      fromTeamId: asset.fromTeamId,
      toTeamId: asset.toTeamId,
      leaguePlayerId: null,
      tradeExceptionId: null,
      draftPickId: null,
      salary: 0,
      protectedTopN: null,
      protectionOutcome: null,
      protectionFinalYear: null,
      protectionNote: asset.protectionNote?.trim() || null,
      rolloverTopN: null,
      convertSecondRounds: null,
      conveysAfterPickId: null,
      choiceMode: asset.choiceMode,
      choicePickIds: ids,
    };
  }

  /**
   * V6 6.1 — the terms a trade writes onto a pick. A pick acquired with a
   * protection keeps it, whatever an older offer stored.
   */
  private carriedTerms(asset: {
    protectedTopN: number | null;
    protectionOutcome: PickProtectionOutcome | null;
    protectionFinalYear: number | null;
    rolloverTopN: number | null;
    convertSecondRounds: number | null;
    conveysAfterPickId: number | null;
    protectionSteps?: unknown;
    secondRounds?: unknown;
    fromTeamId?: number;
    draftPick: {
      originalTeamId: number;
      currentTeamId: number;
      protectedTopN: number | null;
      protectionOutcome: PickProtectionOutcome | null;
      protectionFinalYear: number | null;
      rolloverTopN: number | null;
      convertSecondRounds: number | null;
      conveysAfterPickId: number | null;
      protectionSteps?: unknown;
      secondRounds?: unknown;
      keptByTeamId?: number | null;
    } | null;
  }): PickTerms & { keptByTeamId: number | null } {
    const pick = asset.draftPick;
    const source =
      pick &&
      pick.currentTeamId !== pick.originalTeamId &&
      (pick.protectedTopN !== null || pick.conveysAfterPickId !== null)
        ? pick
        : asset;
    return {
      protectedTopN: source.protectedTopN,
      protectionOutcome: source.protectionOutcome,
      protectionFinalYear: source.protectionFinalYear,
      rolloverTopN: source.rolloverTopN,
      convertSecondRounds: source.convertSecondRounds,
      conveysAfterPickId: source.conveysAfterPickId,
      protectionSteps: asSteps(source.protectionSteps),
      secondRounds: asSeconds(source.secondRounds),
      // V8 item 5 — the team that keeps it if the protection holds: the one
      // that traded it away with that protection.
      keptByTeamId:
        source.protectedTopN === null
          ? null
          : source === pick
            ? (pick.keptByTeamId ?? null)
            : (asset.fromTeamId ?? null),
    };
  }

  /** V6 6.2 — every pick in the league as it would be after these moves. */
  private picksAfter(
    picks: StepienPick[],
    moves: ({ draftPickId: number | null; toTeamId: number } & PickTerms)[],
  ): StepienPick[] {
    return picks.map((pick) => {
      const move = moves.find((one) => one.draftPickId === pick.id);
      return move
        ? {
            ...pick,
            currentTeamId: move.toTeamId,
            protectedTopN: move.protectedTopN,
            protectionOutcome: move.protectionOutcome,
            protectionFinalYear: move.protectionFinalYear,
            conveysAfterPickId: move.conveysAfterPickId,
          }
        : pick;
    });
  }

  /**
   * V6 6.2 — the Stepien rule on the whole trade: every team in it, with its
   * picks as they would be after the trade. A league's imported pick
   * ownership is not blocked after the fact: only a gap the trade opens is.
   */
  private async assertStepien(
    leagueId: number,
    teamIds: number[],
    moves: ({ draftPickId: number | null; toTeamId: number } & PickTerms)[],
    context?: Awaited<ReturnType<TradeService['pickTradingState']>>,
  ) {
    if (!moves.some((one) => one.draftPickId !== null)) return;

    const state =
      context ??
      (await this.pickTradingState(
        leagueId,
        (await this.leagueState(leagueId)).seasonStartYear,
      ));
    const years = stepienYears(
      state.picks,
      state.seasonStartYear,
      state.windowDrafts,
    );
    const blocks = stepienBlocks(
      state.picks,
      this.picksAfter(state.picks, moves),
      teamIds,
      years,
    );
    if (!blocks.length) return;

    const teams = await this.prisma.team.findMany({
      where: { id: { in: blocks.map((block) => block.teamId) } },
      select: { id: true, name: true },
    });
    throw new AppError(
      HttpStatus.BAD_REQUEST,
      blocks
        .map((block) =>
          stepienMessage(
            block,
            teams.find((team) => team.id === block.teamId)?.name ?? 'A team',
          ),
        )
        .join(' '),
    );
  }

  private async buildSides(
    leagueId: number,
    teams: { id: number; name: string; abbr: string }[],
    assets: {
      fromTeamId: number;
      toTeamId: number;
      salary: number;
      kind: TradeAssetKind;
      leaguePlayerId?: number | null;
      playerName?: string | null;
      tradeAcquiredAt?: Date | null;
      slotType?: RosterSlotType | null;
      tradeExceptionId?: number | null;
      takeInWith?: TradeTakeIn | null;
      takeInDpeId?: number | null;
    }[],
    league: Awaited<ReturnType<TradeService['leagueState']>>,
  ): Promise<TradeSide[]> {
    const sides: TradeSide[] = [];

    // V6 5.2 — a player taken in with a salary exception: his salaries from
    // this season on, which its year and raise limits are checked against.
    const takeInIds = assets
      .filter((asset) => asset.takeInWith && asset.leaguePlayerId)
      .map((asset) => asset.leaguePlayerId as number);
    const takeInYears =
      takeInIds.length === 0
        ? []
        : await this.prisma.contractYear.findMany({
            where: {
              seasonStartYear: { gte: league.seasonStartYear },
              contract: {
                leagueId,
                isActive: true,
                leaguePlayerId: { in: takeInIds },
              },
            },
            select: {
              salary: true,
              contract: { select: { leaguePlayerId: true } },
            },
            orderBy: { seasonStartYear: 'asc' },
          });

    // Article 7 — an exception a team keeps is one it is using to absorb
    // salary; one going to another team is being traded away (Rule 7.5) and
    // leaves no room behind. Only the first kind reaches the rules.
    const usedExceptionIds = assets
      .filter(
        (asset) =>
          asset.kind === TradeAssetKind.tradeException &&
          asset.tradeExceptionId &&
          asset.fromTeamId === asset.toTeamId,
      )
      .map((asset) => asset.tradeExceptionId as number);

    const exceptionRows =
      usedExceptionIds.length === 0
        ? []
        : await this.prisma.tradeException
            .findMany({
              where: { id: { in: usedExceptionIds }, leagueId, isActive: true },
              select: {
                id: true,
                teamId: true,
                label: true,
                remaining: true,
                sourceTradeId: true,
              },
            })
            .then((rows) => withTpeNames(this.prisma, rows));

    // One query for the whole trade: a hard cap is read for every side, and
    // three teams would otherwise be three round trips.
    const hardCaps = await this.hardCap.forLeague(
      leagueId,
      league.seasonStartYear,
      league.cap,
    );

    // V5 — Repeat Taxpayer status is set at the start of the league year from
    // the previous four Tax Days. The rules apply it only while the team
    // finishes the trade over the tax line (Rule 3.4).
    const repeaters = await this.taxHistory.repeaters(
      leagueId,
      league.seasonStartYear,
    );

    for (const team of teams) {
      const [years, dead, holds, roster, twoWay, usage, dpes] =
        await Promise.all([
          this.prisma.contractYear.findMany({
            where: {
              seasonStartYear: league.seasonStartYear,
              contract: { leagueId, teamId: team.id, isActive: true },
            },
            select: { capHit: true },
          }),
          this.prisma.deadMoney.aggregate({
            where: {
              leagueId,
              teamId: team.id,
              seasonStartYear: league.seasonStartYear,
            },
            _sum: { amount: true },
          }),
          this.prisma.capHold.aggregate({
            where: {
              leagueId,
              teamId: team.id,
              seasonStartYear: league.seasonStartYear,
            },
            _sum: { amount: true },
          }),
          this.prisma.leaguePlayer.count({
            where: {
              leagueId,
              teamId: team.id,
              status: LeaguePlayerStatus.rostered,
              slotType: RosterSlotType.standard,
            },
          }),
          this.prisma.leaguePlayer.count({
            where: {
              leagueId,
              teamId: team.id,
              status: LeaguePlayerStatus.rostered,
              slotType: RosterSlotType.twoWay,
            },
          }),
          // V6 5.2 — the exception ledger and the team's usable DPEs, for the
          // "Take in with" choices.
          exceptionUsage(
            this.prisma,
            leagueId,
            team.id,
            league.seasonStartYear,
          ),
          this.prisma.disabledPlayerException.findMany({
            where: {
              leagueId,
              teamId: team.id,
              status: DpeStatus.approved,
              usedAt: null,
              expiresAt: { gte: new Date() },
            },
            select: {
              id: true,
              amount: true,
              leaguePlayer: { select: { player: { select: { name: true } } } },
            },
            orderBy: { amount: 'asc' },
          }),
        ]);

      const out = assets.filter((a) => a.fromTeamId === team.id);
      const incoming = assets.filter((a) => a.toTeamId === team.id);

      const asPlayers = (rows: typeof assets) =>
        rows
          .filter((a) => a.kind === TradeAssetKind.player)
          .map((a) => ({
            leaguePlayerId: a.leaguePlayerId ?? 0,
            name: a.playerName ?? 'Player',
            salary: a.salary,
            tradeAcquiredAt: a.tradeAcquiredAt ?? null,
            isTwoWay: a.slotType === RosterSlotType.twoWay,
          }));

      sides.push({
        teamId: team.id,
        teamName: team.name,
        teamAbbr: team.abbr,
        shortName: shortTeamName(team.name),
        outgoing: out.reduce((sum, a) => sum + a.salary, 0),
        incoming: incoming.reduce((sum, a) => sum + a.salary, 0),
        outgoingPlayers: asPlayers(out),
        incomingPlayers: asPlayers(incoming),
        assetsOut: out.length,
        assetsIn: incoming.length,
        rosterCount: roster,
        maxRosterSize: league.maxRosterSize,
        twoWayCount: twoWay,
        maxTwoWay: league.maxTwoWay,
        committed:
          years.reduce((sum, year) => sum + year.capHit, 0) +
          (dead._sum.amount ?? 0) +
          (holds._sum.amount ?? 0),
        capHolds: holds._sum.amount ?? 0,
        isRepeatTaxpayer: repeaters.has(team.id),
        hardCap: hardCaps.get(team.id) ?? null,
        exceptions: exceptionRows
          .filter((row) => row.teamId === team.id)
          .map((row) => ({
            id: row.id,
            label: row.label,
            remaining: row.remaining,
          })),
        takeIns: incoming
          .filter((a) => a.kind === TradeAssetKind.player && a.takeInWith)
          .map((a) => ({
            leaguePlayerId: a.leaguePlayerId ?? 0,
            name: a.playerName ?? 'Player',
            salary: a.salary,
            kind: a.takeInWith as TradeTakeIn,
            dpeId: a.takeInDpeId ?? null,
            salaries: takeInYears
              .filter((y) => y.contract.leaguePlayerId === a.leaguePlayerId)
              .map((y) => y.salary),
          })),
        exceptionUsage: usage,
        dpes: dpes.map((dpe) => ({
          id: dpe.id,
          amount: dpe.amount,
          label: `Disabled Player Exception (${dpe.leaguePlayer.player.name})`,
        })),
      });
    }

    return sides;
  }

  private async leagueState(leagueId: number) {
    const league = await this.prisma.league.findFirst({
      where: { id: leagueId, isDeleted: false },
      select: { season: true, settings: true },
    });
    if (!league) {
      throw new AppError(HttpStatus.NOT_FOUND, 'League not found');
    }

    const seasonStartYear =
      parseSeasonLabel(league.season) ?? new Date().getUTCFullYear();

    const deadline = await findTradeDeadline(
      this.prisma,
      leagueId,
      league.season,
    );

    const cap = await this.cap.forLeague(leagueId, seasonStartYear);

    // V6 3.3 — trading is closed from the deadline until the day after the
    // Finals, and during the free agency moratorium.
    const dates = await ruleDatesFor(this.prisma, leagueId, seasonStartYear);
    const now = new Date();
    // V8 item 1: a deadline with a time keeps trades open until that time ET.
    const afterDeadline =
      !onOrBefore(dates.tradeDeadline, now) &&
      now < deadlineEnd(dates.finalsEnd);
    // Dynamic FA (spec §13): trading stays open through the moratorium.
    const at = timeLabel(dates.tradeDeadline);
    const closedLabel = afterDeadline
      ? `${deadline?.title ?? 'trade deadline'}, ${shortDate(dates.tradeDeadline.start)}${at ? ` ${at}` : ''}; trading reopens ${shortDate(dayAfter(dates.finalsEnd.start))}`
      : null;

    return {
      seasonStartYear,
      cap,
      salaryCap: cap.salaryCap,
      maxRosterSize: league.settings?.maxRosterSize ?? 15,
      maxTwoWay: league.settings?.maxTwoWay ?? 3,
      // Rule 4.8 — the reserve is counted against the league's own minimum.
      rosterMinimum: league.settings?.minRosterSize ?? 0,
      rookieMinimum: await this.hardCap.rookieMinimum(cap),
      salaryMatching: league.settings?.salaryMatching ?? false,
      apronRules: league.settings?.apronRules ?? false,
      allowTradeExceptions: league.settings?.allowTradeExceptions ?? false,
      // Rule 7.5 — whether an exception may itself change hands, which is a
      // separate permission from being allowed to use one.
      allowTradingTradeExceptions:
        league.settings?.allowTradingTradeExceptions ?? false,
      commissionerTradeApproval:
        league.settings?.commissionerTradeApproval ?? false,
      deadlinePassed: afterDeadline,
      deadlineLabel: closedLabel ?? deadline?.title ?? null,
    };
  }

  /** Returns which of the trade's teams the proposer holds, if any. */
  private async assertMayPropose(
    leagueId: number,
    teamIds: number[],
    userId: number,
  ) {
    const [holder, membership] = await Promise.all([
      this.prisma.teamMember.findFirst({
        where: { leagueId, userId, teamId: { in: teamIds } },
        select: { teamId: true },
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
        'You can only propose a trade involving a team you hold.',
      );
    }

    return holder?.teamId ?? null;
  }

  private async assertMayManage(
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
        'Only that team or a commissioner can answer for it.',
      );
    }
  }

  private toTrade(row: TradeRow, deals: Map<number, PickDealView>) {
    const checks = (row.checks as unknown as TradeCheck[]) ?? [];

    // The financial impact per team, which V5 asks the Pending Trades detail
    // to show for both sides.
    const impact = row.teams.map((side) => {
      const out = row.assets.filter((a) => a.fromTeamId === side.teamId);
      const incoming = row.assets.filter((a) => a.toTeamId === side.teamId);
      const outgoing = out.reduce((sum, a) => sum + a.salary, 0);
      const taken = incoming.reduce((sum, a) => sum + a.salary, 0);

      return {
        teamId: side.teamId,
        team: side.team,
        response: side.response,
        respondedAt: side.respondedAt,
        respondedBy: side.respondedBy,
        outgoing,
        incoming: taken,
        net: taken - outgoing,
        playersOut: out.filter((a) => a.kind === TradeAssetKind.player).length,
        playersIn: incoming.filter((a) => a.kind === TradeAssetKind.player)
          .length,
      };
    });

    return {
      id: row.id,
      status: row.status,
      requiresApproval: row.requiresApproval,
      message: row.message,
      rejectedReason: row.rejectedReason,
      proposedBy: row.proposedBy,
      approvedBy: row.approvedBy,
      approvedAt: row.approvedAt,
      processedAt: row.processedAt,
      createdAt: row.createdAt,
      checks,
      isLegal: tradeIsLegal(checks),
      teams: impact,
      assets: row.assets.map((asset) => ({
        id: asset.id,
        kind: asset.kind,
        fromTeamId: asset.fromTeamId,
        toTeamId: asset.toTeamId,
        salary: asset.salary,
        player: asset.leaguePlayer
          ? {
              leaguePlayerId: asset.leaguePlayer.id,
              id: asset.leaguePlayer.player.id,
              name: asset.leaguePlayer.player.name,
              position: asset.leaguePlayer.player.position,
            }
          : null,
        exception: asset.tradeException,
        // V6 5.2 — taken in with a salary exception instead of matching.
        takeInWith: asset.takeInWith,
        takeInLabel: asset.takeInWith
          ? TAKE_IN_RULES[asset.takeInWith].label
          : null,
        pick: asset.draftPick
          ? {
              id: asset.draftPick.id,
              seasonStartYear: asset.draftPick.seasonStartYear,
              round: asset.draftPick.round,
              label: pickLabel(
                asset.draftPick.seasonStartYear,
                asset.draftPick.round,
              ),
              protectedTopN: asset.draftPick.protectedTopN,
              originalTeam: asset.draftPick.originalTeam,
              // The terms this trade set, which may differ from whatever the
              // pick carries now.
              protection:
                asset.protectedTopN || asset.conveysAfterPickId
                  ? {
                      topN: asset.protectedTopN,
                      outcome: asset.protectionOutcome,
                      finalYear: asset.protectionFinalYear,
                      rolloverTopN: asset.rolloverTopN,
                      convertSecondRounds: asset.convertSecondRounds,
                      conveysAfterPickId: asset.conveysAfterPickId,
                      label: protectionLabel(
                        asset.protectedTopN,
                        asset.protectionOutcome,
                        asset.protectionFinalYear,
                        {
                          rolloverTopN: asset.rolloverTopN,
                          convertSecondRounds: asset.convertSecondRounds,
                          conveysAfterYear: asset.conveysAfterPickId
                            ? asset.draftPick.seasonStartYear - 1
                            : null,
                        },
                      ),
                    }
                  : null,
              protectionNote: asset.protectionNote,
            }
          : null,
        // V8 item 5 — a swap's other pick and protection, a better/worse
        // deal's picks, and the trade review's chain and status.
        swapWithPickId: asset.swapWithPickId,
        swapTopN: asset.swapTopN,
        choiceMode: asset.choiceMode,
        choicePickIds: asset.choicePickIds,
        deal: deals.get(asset.id) ?? null,
      })),
    };
  }

  /**
   * Everything Rule 12.11 needs to judge a pick, read once per proposal.
   *
   * Every pick in the league, not just the ones in the deal: the back-to-back
   * rule (Rule 12.2) asks whether the original team has already given away a
   * first-rounder in the draft either side of this one.
   */
  private async pickTradingState(leagueId: number, seasonStartYear: number) {
    const [settings, picks, teamCount, swaps, choices] = await Promise.all([
      this.prisma.leagueSettings.findUnique({
        where: { leagueId },
        select: {
          allowDraftPickTrading: true,
          pickTradingWindowDrafts: true,
          lotteryTeams: true,
          blockBottomLotteryProtections: true,
          maxPickProtection: true,
        },
      }),
      this.prisma.draftPick.findMany({
        where: { leagueId },
        select: {
          id: true,
          seasonStartYear: true,
          round: true,
          originalTeamId: true,
          currentTeamId: true,
          protectedTopN: true,
          protectionOutcome: true,
          protectionFinalYear: true,
          rolloverTopN: true,
          convertSecondRounds: true,
          conveysAfterPickId: true,
          protectionSteps: true,
          secondRounds: true,
          keptByTeamId: true,
          frozenInSeason: true,
          usedAt: true,
        },
      }),
      this.prisma.team.count({ where: { leagueId } }),
      this.prisma.pickSwap.findMany({
        where: { leagueId, status: 'pending' },
        select: { givingPickId: true, holderPickId: true },
      }),
      this.prisma.pickChoice.findMany({
        where: { leagueId, status: 'pending' },
        select: { pickIds: true },
      }),
    ]);

    return {
      seasonStartYear,
      picks,
      // V8 item 5 — the protection levels, and the picks already in a swap
      // or a better/worse deal.
      levels: protectionLevels(teamCount, {
        lotteryTeams: settings?.lotteryTeams ?? null,
        blockBottomLotteryProtections:
          settings?.blockBottomLotteryProtections ?? true,
        maxPickProtection: settings?.maxPickProtection ?? null,
      }),
      swapPickIds: swaps.flatMap((one) => [one.givingPickId, one.holderPickId]),
      lockedPickIds: choices.flatMap((one) => one.pickIds),
      allowDraftPickTrading: settings?.allowDraftPickTrading ?? true,
      windowDrafts: settings?.pickTradingWindowDrafts ?? DEFAULT_PICK_WINDOW,
    };
  }
}
