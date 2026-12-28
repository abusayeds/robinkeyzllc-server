import { HttpStatus, Injectable } from '@nestjs/common';
import {
  LeagueActivityKind,
  PickFreezeReason,
  PickProtectionOutcome,
  Prisma,
} from '@prisma/client';
import { AppError } from '../../common/errors/appError';
import { PrismaService } from '../../prisma/prisma.service';
import { NewsPublisher } from '../news/news.publisher';
import { parseSeasonLabel, seasonLabel } from '../../utils/season';
import {
  PickShape,
  UNTRADEABLE_MESSAGE,
  draftWindowYears,
  draftYearLabel,
  resolveProtection,
  roundLabel,
  untradeableReason,
} from './draft.rules';
import { conditionalBase } from './stepien.rules';
import { cityOf, describeProtection, protectionLevels } from './pick-terms';
import { SetPickProtectionDto } from './dto/set-pick-protection.dto';
import type { TaxPill } from '../cap/tax-history.rules';
import {
  FREEZE_LABEL,
  unfreezeText,
  type FreezeReason,
} from './pick-freeze.rules';

/** Only these columns are needed to judge a pick, so only these are read. */
const PICK_RULE_SELECT = {
  id: true,
  seasonStartYear: true,
  round: true,
  originalTeamId: true,
  currentTeamId: true,
  protectedTopN: true,
  protectionOutcome: true,
  protectionFinalYear: true,
  frozenInSeason: true,
  usedAt: true,
} satisfies Prisma.DraftPickSelect;

@Injectable()
export class DraftPicksService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly news: NewsPublisher,
  ) {}

  /**
   * The league year a league is in. Held as a label on the league row, so it
   * is parsed rather than stored twice; a league whose label cannot be read
   * falls back to the calendar year, the same way the cap page does.
   */
  async currentSeasonStartYear(leagueId: number) {
    const league = await this.prisma.league.findUnique({
      where: { id: leagueId },
      select: { season: true },
    });

    return (
      (league ? parseSeasonLabel(league.season) : null) ??
      new Date().getUTCFullYear()
    );
  }

  private async settings(leagueId: number) {
    const settings = await this.prisma.leagueSettings.findUnique({
      where: { leagueId },
      select: {
        allowDraftPickTrading: true,
        pickTradingWindowDrafts: true,
        lotteryTeams: true,
        blockBottomLotteryProtections: true,
        maxPickProtection: true,
      },
    });

    // A league always has a settings row, but a missing one must not read as
    // "trading allowed, window zero".
    return {
      allowDraftPickTrading: settings?.allowDraftPickTrading ?? true,
      pickTradingWindowDrafts: settings?.pickTradingWindowDrafts ?? 7,
      levels: {
        lotteryTeams: settings?.lotteryTeams ?? null,
        blockBottomLotteryProtections:
          settings?.blockBottomLotteryProtections ?? true,
        maxPickProtection: settings?.maxPickProtection ?? null,
      },
    };
  }

  /**
   * V8 item 5 — swaps and better/worse deals still waiting on their draft:
   * a pick in a better/worse deal can't be traded until it is decided, and a
   * swap goes with either pick.
   */
  async pendingDeals(leagueId: number) {
    const [swaps, choices] = await Promise.all([
      this.prisma.pickSwap.findMany({
        where: { leagueId, status: 'pending' },
        select: {
          id: true,
          givingPickId: true,
          holderPickId: true,
          protectionTopN: true,
        },
      }),
      this.prisma.pickChoice.findMany({
        where: { leagueId, status: 'pending' },
        select: { pickIds: true },
      }),
    ]);
    return {
      lockedPickIds: choices.flatMap((choice) => choice.pickIds),
      swapOf: (pickId: number) => {
        const swap = swaps.find(
          (one) => one.givingPickId === pickId || one.holderPickId === pickId,
        );
        return swap
          ? {
              id: swap.id,
              holdsRight: swap.holderPickId === pickId,
              otherPickId:
                swap.holderPickId === pickId
                  ? swap.givingPickId
                  : swap.holderPickId,
              protectionTopN: swap.protectionTopN,
            }
          : null;
      },
    };
  }

  /**
   * The whole pick inventory, grouped by draft year, which is how the
   * commissioner's page reads it.
   */
  async inventory(leagueId: number) {
    const [currentSeasonStartYear, settings, teams, picks, taxRows, deals] =
      await Promise.all([
        this.currentSeasonStartYear(leagueId),
        this.settings(leagueId),
        this.prisma.team.findMany({
          where: { leagueId },
          select: { id: true, name: true, abbr: true, logo: true },
          orderBy: { name: 'asc' },
        }),
        this.prisma.draftPick.findMany({
          where: { leagueId },
          orderBy: [
            { seasonStartYear: 'asc' },
            { round: 'asc' },
            { originalTeamId: 'asc' },
          ],
          include: {
            originalTeam: {
              select: { id: true, name: true, abbr: true, logo: true },
            },
            currentTeam: {
              select: { id: true, name: true, abbr: true, logo: true },
            },
            owedToTeam: { select: { id: true, name: true, abbr: true } },
            events: {
              orderBy: { createdAt: 'desc' },
              select: {
                id: true,
                reason: true,
                createdAt: true,
                tradeId: true,
                fromTeam: { select: { id: true, name: true, abbr: true } },
                toTeam: { select: { id: true, name: true, abbr: true } },
              },
            },
          },
        }),
        // V6 5.5 — the Tax Days a frozen pick's unfreeze condition reads.
        this.prisma.teamTaxSeason.findMany({
          where: { leagueId },
          select: { teamId: true, seasonStartYear: true, status: true },
        }),
        this.pendingDeals(leagueId),
      ]);
    const levels = protectionLevels(teams.length, settings.levels);
    const pillOf = (teamId: number) => (season: number) =>
      (taxRows.find(
        (row) => row.teamId === teamId && row.seasonStartYear === season,
      )?.status as TaxPill | undefined) ?? null;

    const ruleShapes: PickShape[] = picks.map((pick) => ({
      id: pick.id,
      seasonStartYear: pick.seasonStartYear,
      round: pick.round,
      originalTeamId: pick.originalTeamId,
      currentTeamId: pick.currentTeamId,
      protectedTopN: pick.protectedTopN,
      protectionOutcome: pick.protectionOutcome,
      protectionFinalYear: pick.protectionFinalYear,
      frozenInSeason: pick.frozenInSeason,
      usedAt: pick.usedAt,
      conveysAfterPickId: pick.conveysAfterPickId,
      keptByTeamId: pick.keptByTeamId,
    }));
    const stepienShapes = ruleShapes.map((shape) => ({
      ...shape,
      conveysAfterPickId: shape.conveysAfterPickId ?? null,
    }));

    const rows = picks.map((pick, index) => {
      const reason = untradeableReason(ruleShapes[index], ruleShapes, {
        currentSeasonStartYear,
        windowDrafts: settings.pickTradingWindowDrafts,
        allowDraftPickTrading: settings.allowDraftPickTrading,
        lockedPickIds: deals.lockedPickIds,
      });

      // V6 5.5 — a frozen pick names why and what lifts it.
      const freezeReason: FreezeReason | null =
        pick.frozenInSeason !== null
          ? (pick.frozenReason ?? 'secondApron')
          : null;
      const unfreeze = freezeReason
        ? unfreezeText(
            freezeReason,
            pick.frozenInSeason!,
            pillOf(pick.currentTeamId),
            pick.movedToEndOfRound,
          )
        : null;

      return {
        id: pick.id,
        seasonStartYear: pick.seasonStartYear,
        year: draftYearLabel(pick.seasonStartYear),
        round: pick.round,
        roundLabel: roundLabel(pick.round),

        currentTeam: pick.currentTeam,
        originalTeam: pick.originalTeam,
        // A pick sitting with the team it was born to has not been traded, and
        // the page shows that differently from one that has.
        isTraded: pick.currentTeamId !== pick.originalTeamId,

        // Rule 12.5 — the page's Protected / Unprotected status is this field
        // and nothing else, so one place decides it.
        status: pick.protectedTopN === null ? 'Unprotected' : 'Protected',
        protectedTopN: pick.protectedTopN,
        protectionOutcome: pick.protectionOutcome,
        protectionFinalYear: pick.protectionFinalYear,
        rolloverTopN: pick.rolloverTopN,
        convertSecondRounds: pick.convertSecondRounds,
        conveysAfterPickId: pick.conveysAfterPickId,
        convertsToPickId: pick.convertsToPickId,
        owedToTeam: pick.owedToTeam,
        protectionSteps: pick.protectionSteps,
        secondRounds: pick.secondRounds,
        keptByTeamId: pick.keptByTeamId,
        // V8 item 5 — the terms in plain words, the trade review's wording.
        protectionText: describeProtection(pick, {
          lottery: levels.lottery,
          keeperCity: cityOf(
            teams.find(
              (team) => team.id === (pick.keptByTeamId ?? pick.originalTeamId),
            )?.name ?? '',
          ),
          second: (id) => {
            const second = picks.find((one) => one.id === id);
            return second
              ? {
                  year: second.seasonStartYear,
                  city: cityOf(second.originalTeam.name),
                }
              : null;
          },
        }).replace(/\.$/, ''),
        // V8 item 5 — a swap the pick is part of, still waiting on its draft.
        swap: deals.swapOf(pick.id),
        // V6 6.2 — the protected own first the draft before, which lets this
        // first be traded as a conditional pick. Null when there is none.
        conditionalOn: (() => {
          if (pick.currentTeamId !== pick.originalTeamId) return null;
          const base = conditionalBase(pick, stepienShapes);
          return base
            ? {
                pickId: base.id,
                seasonStartYear: base.seasonStartYear,
                label: `Conveys the year after the ${draftYearLabel(base.seasonStartYear)} 1st conveys`,
              }
            : null;
        })(),

        // Rules 8.10-8.14.
        isFrozen: pick.frozenInSeason !== null,
        frozenInSeason: pick.frozenInSeason,
        frozenReason: freezeReason,
        frozenLabel: freezeReason ? FREEZE_LABEL[freezeReason] : null,
        unfreezeText: unfreeze,
        movedToEndOfRound: pick.movedToEndOfRound,

        note: pick.note,
        usedAt: pick.usedAt,

        // Rule 12.11 — the reason travels with the pick, because a status with
        // no reason sends the commissioner looking through the rule book.
        isTradeable: reason === null,
        untradeableReason: reason,
        untradeableMessage:
          reason === 'frozen' && freezeReason
            ? `${FREEZE_LABEL[freezeReason]}: it can't be traded. ${unfreeze}`
            : reason
              ? UNTRADEABLE_MESSAGE[reason]
              : null,

        history: pick.events.map((event) => ({
          id: event.id,
          fromTeam: event.fromTeam,
          toTeam: event.toTeam,
          reason: event.reason,
          tradeId: event.tradeId,
          at: event.createdAt,
        })),
      };
    });

    const years = draftWindowYears(
      currentSeasonStartYear,
      settings.pickTradingWindowDrafts,
    );

    // Years with picks already in them but outside the window still have to be
    // listed, or a pick would vanish from the page rather than show as
    // untradeable.
    for (const row of rows) {
      if (!years.includes(row.seasonStartYear)) years.push(row.seasonStartYear);
    }
    years.sort((a, b) => a - b);

    return {
      currentSeasonStartYear,
      // V7 item 18 — the Edit dialog's freeze status box reads each team's
      // recorded Tax Days live, before anything is saved.
      taxSeasons: taxRows,
      windowDrafts: settings.pickTradingWindowDrafts,
      allowDraftPickTrading: settings.allowDraftPickTrading,
      // V8 item 5 — the protection levels this league's dropdowns offer.
      protectionLevels: levels,
      teams,
      years: years.map((seasonStartYear) => ({
        seasonStartYear,
        label: draftYearLabel(seasonStartYear),
        inTradingWindow:
          seasonStartYear >= currentSeasonStartYear &&
          seasonStartYear <=
            currentSeasonStartYear + settings.pickTradingWindowDrafts - 1,
        picks: rows.filter((row) => row.seasonStartYear === seasonStartYear),
      })),
    };
  }

  /**
   * Creates the picks a league starts with: one per team, per round, for the
   * current draft and every draft inside the trading window.
   *
   * Safe to run again. `skipDuplicates` leans on the unique key, so a league
   * that gains a team, or a window the commissioner widens, fills in the gaps
   * without touching a pick that has already been traded.
   */
  async generate(leagueId: number, rounds: number) {
    const [currentSeasonStartYear, settings, teams] = await Promise.all([
      this.currentSeasonStartYear(leagueId),
      this.settings(leagueId),
      this.prisma.team.findMany({
        where: { leagueId },
        select: { id: true },
        orderBy: { id: 'asc' },
      }),
    ]);

    if (teams.length === 0) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'This league has no teams yet, so there are no picks to create.',
      );
    }

    const years = draftWindowYears(
      currentSeasonStartYear,
      settings.pickTradingWindowDrafts,
    );

    const data: Prisma.DraftPickCreateManyInput[] = [];
    for (const seasonStartYear of years) {
      for (let round = 1; round <= rounds; round += 1) {
        for (const team of teams) {
          data.push({
            leagueId,
            seasonStartYear,
            round,
            originalTeamId: team.id,
            currentTeamId: team.id,
          });
        }
      }
    }

    const result = await this.prisma.draftPick.createMany({
      data,
      skipDuplicates: true,
    });

    return {
      created: result.count,
      alreadyPresent: data.length - result.count,
      years: years.map((year) => ({
        seasonStartYear: year,
        label: draftYearLabel(year),
      })),
      rounds,
      teamCount: teams.length,
    };
  }

  private async pickOrThrow(leagueId: number, pickId: number) {
    const pick = await this.prisma.draftPick.findFirst({
      where: { id: pickId, leagueId },
    });
    if (!pick) {
      throw new AppError(HttpStatus.NOT_FOUND, 'Draft pick not found.');
    }
    return pick;
  }

  /**
   * A commissioner moving a pick by hand. Trades go through the trade engine;
   * this is the correction path, which is why it takes a reason and records
   * who did it.
   */
  async reassign(
    leagueId: number,
    pickId: number,
    input: { toTeamId: number; reason?: string },
    actorUserId: number,
  ) {
    const pick = await this.pickOrThrow(leagueId, pickId);

    if (pick.usedAt) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'This pick has already been used in a draft and cannot be moved.',
      );
    }

    // Rule 12.3 — frozen means frozen, even for a commissioner: unfreezing is
    // Rule 8.12's job and happens at a rollover.
    if (pick.frozenInSeason !== null) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'This pick is frozen (2nd apron or Repeat Taxpayer) and cannot change hands.',
      );
    }

    if (pick.currentTeamId === input.toTeamId) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'That team already holds this pick.',
      );
    }

    const toTeam = await this.prisma.team.findFirst({
      where: { id: input.toTeamId, leagueId },
      select: { id: true },
    });
    if (!toTeam) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'That team is not in this league.',
      );
    }

    const fromTeamId = pick.currentTeamId;

    // One transaction: a moved pick with no history entry would lose the trail
    // Rule 12.10 asks both teams' pages to show.
    const [updated] = await this.prisma.$transaction([
      this.prisma.draftPick.update({
        where: { id: pick.id },
        data: {
          currentTeamId: input.toTeamId,
          note: input.reason?.trim() ? input.reason.trim() : pick.note,
        },
      }),
      this.prisma.draftPickEvent.create({
        data: {
          pickId: pick.id,
          fromTeamId,
          toTeamId: input.toTeamId,
          reason: input.reason?.trim() || null,
          actorUserId,
        },
      }),
    ]);

    return updated;
  }

  /**
   * Rules 12.5-12.7 — the protection on a pick, and what the trade said
   * happens when it holds.
   */
  async setProtection(
    leagueId: number,
    pickId: number,
    input: SetPickProtectionDto,
    userId: number | null = null,
  ) {
    const pick = await this.pickOrThrow(leagueId, pickId);

    if (pick.usedAt) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'This pick has already been used in a draft and cannot be edited.',
      );
    }

    const freeze = await this.freezeChange(leagueId, pick, input);
    const frozenAfter = freeze
      ? freeze.data.frozenInSeason
      : pick.frozenInSeason;

    if (input.movedToEndOfRound && frozenAfter === null) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'Only a frozen pick is moved to the end of the round (Rule 8.13).',
      );
    }

    // An unfrozen pick, or a Repeat Taxpayer freeze, is never moved to the end.
    const movedToEndOfRound =
      frozenAfter === null ||
      (freeze?.data.frozenReason ?? pick.frozenReason) ===
        PickFreezeReason.repeatTaxpayer
        ? false
        : (input.movedToEndOfRound ?? pick.movedToEndOfRound);

    const clearing =
      input.protectedTopN === null || input.protectedTopN === undefined;

    if (clearing) {
      return this.save(leagueId, pick.id, freeze, userId, {
        protectedTopN: null,
        protectionOutcome: null,
        protectionFinalYear: null,
        rolloverTopN: null,
        convertSecondRounds: null,
        convertsToPickId: null,
        owedToTeamId: null,
        movedToEndOfRound,
        note: input.note === undefined ? pick.note : input.note?.trim() || null,
      });
    }

    // Rule 12.6 — a protection has to say what happens next, or Rule 12.8 has
    // nothing to apply when the order is final.
    if (!input.protectionOutcome) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'A protected pick must say what happens if the protection holds: rollover, convert or end.',
      );
    }

    // Rule 12.7 — a rollover must name its final year.
    if (
      input.protectionOutcome === PickProtectionOutcome.rollover &&
      !input.protectionFinalYear
    ) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'A rollover must name the final year the pick can change hands in.',
      );
    }

    if (
      input.protectionFinalYear !== undefined &&
      input.protectionFinalYear !== null &&
      input.protectionFinalYear < pick.seasonStartYear
    ) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'The final year cannot be before the draft the pick belongs to.',
      );
    }

    // V6 6.1 — a protection can't roll over past the last draft the league
    // allows trading.
    if (
      input.protectionOutcome === PickProtectionOutcome.rollover &&
      input.protectionFinalYear
    ) {
      const [current, settings] = await Promise.all([
        this.currentSeasonStartYear(leagueId),
        this.settings(leagueId),
      ]);
      const lastTradeable = current + settings.pickTradingWindowDrafts - 1;
      if (input.protectionFinalYear > lastTradeable) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          `A protection can't roll over past ${draftYearLabel(lastTradeable)}, the last draft the league allows trading.`,
        );
      }
    }

    if (input.convertsToPickId) {
      const target = await this.prisma.draftPick.findFirst({
        where: { id: input.convertsToPickId, leagueId },
        select: { id: true },
      });
      if (!target) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          'The pick the obligation converts to is not in this league.',
        );
      }
    }

    if (input.owedToTeamId) {
      const owed = await this.prisma.team.findFirst({
        where: { id: input.owedToTeamId, leagueId },
        select: { id: true },
      });
      if (!owed) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          'The team the pick is owed to is not in this league.',
        );
      }
    }

    return this.save(leagueId, pick.id, freeze, userId, {
      protectedTopN: input.protectedTopN,
      protectionOutcome: input.protectionOutcome,
      protectionFinalYear:
        input.protectionOutcome === PickProtectionOutcome.rollover
          ? (input.protectionFinalYear ?? null)
          : null,
      rolloverTopN:
        input.protectionOutcome === PickProtectionOutcome.rollover &&
        input.rolloverTopN &&
        input.rolloverTopN !== input.protectedTopN
          ? input.rolloverTopN
          : null,
      convertSecondRounds:
        input.protectionOutcome === PickProtectionOutcome.convert
          ? (input.convertSecondRounds ?? 1)
          : null,
      convertsToPickId: input.convertsToPickId ?? null,
      owedToTeamId: input.owedToTeamId ?? null,
      movedToEndOfRound,
      note: input.note === undefined ? pick.note : input.note?.trim() || null,
    });
  }

  /**
   * V7 item 18 — what the Edit dialog's freeze section changes, checked.
   * Null when the request leaves the freeze alone or changes nothing.
   */
  private async freezeChange(
    leagueId: number,
    pick: {
      round: number;
      seasonStartYear: number;
      frozenInSeason: number | null;
      frozenReason: PickFreezeReason | null;
    },
    input: SetPickProtectionDto,
  ) {
    if (input.frozen === undefined) return null;

    if (!input.frozen) {
      if (pick.frozenInSeason === null) return null;
      return {
        kind: LeagueActivityKind.pickUnfreeze,
        data: { frozenInSeason: null, frozenReason: null },
      };
    }

    if (pick.round !== 1) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'Only first-round picks can be frozen.',
      );
    }
    if (!input.frozenReason || !input.frozenInSeason) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'A frozen pick needs a reason and the season whose trade deadline froze it.',
      );
    }
    const current = await this.currentSeasonStartYear(leagueId);
    if (input.frozenInSeason > current) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'The season frozen must be the current season or an earlier one.',
      );
    }
    if (
      pick.frozenInSeason === input.frozenInSeason &&
      (pick.frozenReason ?? PickFreezeReason.secondApron) === input.frozenReason
    ) {
      return null;
    }
    return {
      kind: LeagueActivityKind.pickFreeze,
      data: {
        frozenInSeason: input.frozenInSeason,
        frozenReason: input.frozenReason,
      },
    };
  }

  /**
   * Writes the edit, and with a freeze or unfreeze also the league activity
   * log entry (V7 item 18), in one transaction.
   */
  private async save(
    leagueId: number,
    pickId: number,
    freeze: Awaited<ReturnType<DraftPicksService['freezeChange']>>,
    userId: number | null,
    data: Prisma.DraftPickUncheckedUpdateInput,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.draftPick.update({
        where: { id: pickId },
        data: { ...data, ...(freeze?.data ?? {}) },
        include: {
          currentTeam: {
            select: { id: true, name: true, abbr: true, logo: true },
          },
          originalTeam: { select: { abbr: true } },
        },
      });
      if (freeze) {
        const what = `${updated.originalTeam.abbr} ${draftYearLabel(updated.seasonStartYear)} ${roundLabel(updated.round)} pick`;
        const summary =
          freeze.kind === LeagueActivityKind.pickFreeze
            ? `Commissioner freezes the ${what} held by ${updated.currentTeam.name} (${
                freeze.data.frozenReason === PickFreezeReason.repeatTaxpayer
                  ? 'Repeat Taxpayer'
                  : '2nd apron'
              }, ${seasonLabel(freeze.data.frozenInSeason!)} trade deadline).`
            : `Commissioner unfreezes the ${what} held by ${updated.currentTeam.name}.`;
        await this.news.logActivity(tx, {
          leagueId,
          kind: freeze.kind,
          summary,
          userId,
          team: {
            teamId: updated.currentTeam.id,
            name: updated.currentTeam.name,
            abbr: updated.currentTeam.abbr,
            logo: updated.currentTeam.logo,
          },
        });
      }
      return updated;
    });
  }

  /**
   * Rule 12.8 — what each protected pick in one draft would do, given where it
   * landed in the order. Read-only: it reports, it does not move anything,
   * because the commissioner finalises the order first.
   */
  async previewProtections(
    leagueId: number,
    seasonStartYear: number,
    landings: { pickId: number; landedAt: number }[],
  ) {
    const picks = await this.prisma.draftPick.findMany({
      where: { leagueId, seasonStartYear, protectedTopN: { not: null } },
      select: PICK_RULE_SELECT,
    });

    const landingByPick = new Map(
      landings.map((landing) => [landing.pickId, landing.landedAt]),
    );

    return picks.map((pick) => {
      const landedAt = landingByPick.get(pick.id);
      if (landedAt === undefined) {
        return {
          pickId: pick.id,
          landedAt: null,
          changesHands: false,
          outcome: 'unresolved' as const,
          message:
            'This pick has no place in the order yet, so its protection cannot be resolved.',
        };
      }
      return resolveProtection(pick, landedAt);
    });
  }
}
