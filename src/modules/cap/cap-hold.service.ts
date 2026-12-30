import { HttpStatus, Injectable } from '@nestjs/common';
import {
  CapHoldRule,
  ContractType,
  LeaguePlayerStatus,
  Prisma,
  QualifyingOfferStatus,
  RosterSlotType,
} from '@prisma/client';
import {
  leagueYearsOfService,
  SERVICE_SELECT,
  serviceYearsFor,
} from '../league/service-years';
import { PrismaService } from '../../prisma/prisma.service';
import { AppError } from '../../common/errors/appError';
import { parseSeasonLabel } from '../../utils/season';
import { AverageSalaryService } from './average-salary.service';
import { CapService } from './cap.service';
import {
  calculateCapHold,
  CapHoldContext,
  CapHoldResult,
  veteranQualifyingOffer,
} from './cap-hold.rules';

type Tx = Prisma.TransactionClient | PrismaService;

/** What a hold needs to be worked out, whichever route created it. */
export type CapHoldSource = {
  isTwoWay: boolean;
  birdYears: number;
  yearsOfService: number | null;
  previousSalary: number | null;
  offContractType: ContractType | null;
  declinedOptionAmount: number | null;
  /** True when he leaves this contract as a restricted free agent. */
  isRestricted: boolean;
  /** A qualifying offer amount, when one was written down. */
  qualifyingOffer: number | null;
};

/** A hold the books will carry in a later season (V7 item 11). */
export type ProjectedHold = {
  leaguePlayerId: number;
  teamId: number;
  seasonStartYear: number;
  amount: number;
  basis: string;
  isQualifyingOffer: boolean;
  /** Shown beneath the amount ("QO $18.7M") so owners see both (item 12). */
  qualifyingOffer: number | null;
};

/** One cell of the Contracts grid's later seasons. */
export type LaterHold = Omit<ProjectedHold, 'teamId' | 'basis'> & {
  basis: string | null;
};

/**
 * Bird years he will have when his hold starts: one more for every season he
 * plays out with the team before the hold's season, this one included. The
 * rollover adds the season just ended before it writes the holds, so this is
 * the figure the rollover will use (a startup rookie on a 3-season deal
 * reaches 3, full Bird). This season's own hold reads him as he is.
 */
export function projectedBirdYears(
  birdYears: number,
  holdSeason: number,
  currentSeason: number,
) {
  return birdYears + Math.max(0, holdSeason - currentSeason);
}

type HoldContext = CapHoldContext & {
  qoPriorSalaryPct: number;
  qoAddOn: number;
  /** The minimum at the cap of the season his last contract ended in. */
  lastSeasonMinimumFor: (yearsOfService: number) => number;
};

/**
 * V6 — cap holds (Rule 10.12, client notes V6 pages 3–5).
 *
 * The rules themselves are in `cap-hold.rules.ts`. This is where they meet
 * the books: the new league year creates a hold for every expired contract,
 * an import fills in a bare "CH", and a commissioner can have every
 * calculated hold worked out again. A hold the commissioner typed an amount
 * for ("12000000 CH") is his decision and is never recalculated.
 */
@Injectable()
export class CapHoldService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly capService: CapService,
    private readonly averageSalary: AverageSalaryService,
  ) {}

  /**
   * The figures one season's holds are read against: that season's cap and
   * the league average of the season just ended, which the rollover locks.
   */
  async contextFor(
    leagueId: number,
    seasonStartYear: number,
  ): Promise<HoldContext> {
    const [cap, lastCap, average, steps] = await Promise.all([
      this.capService.forLeague(leagueId, seasonStartYear),
      this.capService.forLeague(leagueId, seasonStartYear - 1),
      this.averageSalary.forLeague(leagueId, seasonStartYear),
      this.prisma.minimumSalaryStep.findMany({
        orderBy: { yearsOfService: 'asc' },
      }),
    ]);

    const minimumAt = (salaryCap: number) => (yearsOfService: number) => {
      if (steps.length === 0) return 0;
      const last = steps[steps.length - 1];
      const step =
        steps.find((row) => row.yearsOfService === yearsOfService) ??
        (yearsOfService > last.yearsOfService ? last : steps[0]);
      // The client: the percentage × the cap, rounded to the nearest dollar.
      return Math.round((salaryCap * step.percentOfCap) / 100);
    };

    return {
      salaryCap: cap.salaryCap,
      // `average` is the season just ended's own figure, without the 104.5%:
      // at a rollover it is last season's books, locked; for a league in its
      // first season it is that season's, which is all it has.
      leagueAverage: average.average,
      percents: {
        fullBirdAtOrAboveAvg: cap.holds.fullBirdAtOrAboveAvg,
        fullBirdBelowAvg: cap.holds.fullBirdBelowAvg,
        rookieAtOrAboveAvg: cap.holds.rookieAtOrAboveAvg,
        rookieBelowAvg: cap.holds.rookieBelowAvg,
        earlyBird: cap.holds.earlyBird,
        nonBird: cap.holds.nonBird,
      },
      minimumFor: minimumAt(cap.salaryCap),
      lastSeasonMinimumFor: minimumAt(lastCap.salaryCap || cap.salaryCap),
      maxFor: (yearsOfService) =>
        this.capService.maxSalaryFor(cap, yearsOfService),
      qoPriorSalaryPct: cap.qualifyingOfferPriorSalaryPct,
      qoAddOn: cap.qualifyingOfferAddOn,
    };
  }

  /** Runs the calculator for one player. */
  calculate(source: CapHoldSource, context: HoldContext): CapHoldResult {
    const yos = source.yearsOfService ?? 0;

    // A minimum contract is named as one on the import, or paid at the
    // minimum for his service in the season it ended.
    const offMinimum =
      source.offContractType === ContractType.veteranMinimum ||
      (source.previousSalary !== null &&
        source.previousSalary > 0 &&
        source.previousSalary <=
          context.lastSeasonMinimumFor(Math.max(0, yos - 1)));

    // A restricted free agent with no amount written down gets the veteran
    // qualifying offer: 125% of his final salary or his minimum + $200,000.
    const qualifyingOffer = !source.isRestricted
      ? null
      : (source.qualifyingOffer ??
        (source.previousSalary
          ? veteranQualifyingOffer(
              source.previousSalary,
              context.minimumFor(Math.min(yos, 10)),
              context.qoPriorSalaryPct,
              context.qoAddOn,
            )
          : null));

    return calculateCapHold(
      {
        isTwoWay:
          source.isTwoWay || source.offContractType === ContractType.twoWay,
        birdYears: source.birdYears,
        yearsOfService: source.yearsOfService,
        previousSalary: source.previousSalary,
        offRookieScale: source.offContractType === ContractType.rookieScale,
        offMinimum,
        declinedOptionAmount: source.declinedOptionAmount,
        qualifyingOffer,
      },
      context,
    );
  }

  /** The columns a calculated hold writes. */
  private columns(result: CapHoldResult, source: CapHoldSource) {
    return {
      amount: result.amount,
      rule: result.rule,
      percent: result.percent,
      previousSalary: result.previousSalary,
      // Only an offer somebody wrote down is stored. One worked out from the
      // salary is worked out again each time, and the basis line shows it.
      qualifyingOffer: source.qualifyingOffer,
      limit: result.limit,
      reSignCeiling: result.reSignCeiling,
      basis: result.basis,
      offContractType: source.offContractType,
      isQualifyingOffer: source.isRestricted,
    };
  }

  /**
   * The new league year (client notes V6 page 3): every player whose contract
   * just expired, and whose rights his team still holds, gets a cap hold.
   *
   * Run by the rollover. A hold already on file for the new season (an import
   * that wrote "CH" ahead of time) is worked out again rather than doubled,
   * and one the commissioner typed an amount for is left alone.
   */
  async createForNewLeagueYear(
    leagueId: number,
    newSeasonStartYear: number,
    // V6 3.5 — a veteran option declined after the league year began makes
    // one player a free agent mid-year; only his hold is created then.
    onlyLeaguePlayerId?: number,
  ) {
    const endedIn = newSeasonStartYear - 1;
    const context = await this.contextFor(leagueId, newSeasonStartYear);
    // V8 item 3: read after the rollover moved the league year, so each
    // hold uses the years of service the player has in the new season.
    const service = await serviceYearsFor(this.prisma, leagueId);

    const expired = await this.prisma.contract.findMany({
      where: {
        leagueId,
        isActive: true,
        endSeasonStartYear: endedIn,
        ...(onlyLeaguePlayerId ? { leaguePlayerId: onlyLeaguePlayerId } : {}),
        // A player signed past this season (an extension) is not a free
        // agent: his next contract already runs into the new year.
        leaguePlayer: {
          contracts: {
            none: {
              isActive: true,
              endSeasonStartYear: { gte: newSeasonStartYear },
            },
          },
        },
      },
      select: {
        id: true,
        teamId: true,
        contractType: true,
        rfaOnExpiry: true,
        qualifyingOfferStatus: true,
        qualifyingOfferAmount: true,
        declinedOptionAmount: true,
        years: {
          where: { seasonStartYear: endedIn },
          select: { salary: true },
        },
        leaguePlayer: {
          select: {
            id: true,
            slotType: true,
            birdYears: true,
            player: { select: SERVICE_SELECT },
          },
        },
      },
    });

    let created = 0;
    let skippedTwoWay = 0;

    await this.prisma.$transaction(async (tx) => {
      for (const contract of expired) {
        const lp = contract.leaguePlayer;
        const source: CapHoldSource = {
          isTwoWay: contract.contractType === ContractType.twoWay,
          birdYears: lp.birdYears,
          yearsOfService: leagueYearsOfService(lp.player, service),
          previousSalary: contract.years[0]?.salary ?? null,
          offContractType: contract.contractType,
          declinedOptionAmount: contract.declinedOptionAmount,
          // V6 3.6 — a withdrawn qualifying offer leaves him unrestricted.
          isRestricted:
            contract.rfaOnExpiry &&
            contract.qualifyingOfferStatus !== QualifyingOfferStatus.withdrawn,
          // The amount the team extended, when it extended one (a first-round
          // pick's is his slot's QO %); otherwise the veteran formula.
          qualifyingOffer: contract.qualifyingOfferAmount,
        };

        // The team holds his rights either way; a two-way player simply
        // carries no hold against its cap.
        await tx.leaguePlayer.update({
          where: { id: lp.id },
          data: {
            status: LeaguePlayerStatus.rightsHeld,
            teamId: contract.teamId,
            birdRightsTeamId: contract.teamId,
          },
        });

        if (source.isTwoWay) {
          skippedTwoWay += 1;
          continue;
        }

        const existing = await tx.capHold.findUnique({
          where: {
            leaguePlayerId_seasonStartYear: {
              leaguePlayerId: lp.id,
              seasonStartYear: newSeasonStartYear,
            },
          },
          select: {
            rule: true,
            qualifyingOffer: true,
            isQualifyingOffer: true,
          },
        });
        if (existing?.rule === CapHoldRule.entered) continue;

        // An import's "4500000 QO" written ahead of time is kept as his offer.
        if (existing?.isQualifyingOffer) {
          source.isRestricted = true;
          source.qualifyingOffer = existing.qualifyingOffer;
        }

        const result = this.calculate(source, context);
        const columns = this.columns(result, source);
        await tx.capHold.upsert({
          where: {
            leaguePlayerId_seasonStartYear: {
              leaguePlayerId: lp.id,
              seasonStartYear: newSeasonStartYear,
            },
          },
          create: {
            leagueId,
            teamId: contract.teamId,
            leaguePlayerId: lp.id,
            seasonStartYear: newSeasonStartYear,
            ...columns,
          },
          update: { teamId: contract.teamId, ...columns },
        });
        created += 1;
      }
    });

    // Holds that were on file before this (an import's bare "CH" for the new
    // season) are worked out again now that the average is locked.
    const recalculated = await this.recalculate(leagueId, newSeasonStartYear);

    return { created, skippedTwoWay, recalculated: recalculated.updated };
  }

  /**
   * Works every calculated hold for one season out again, from what each one
   * recorded about the player. Holds the commissioner typed an amount for are
   * kept.
   */
  async recalculate(leagueId: number, seasonStartYear?: number, tx?: Tx) {
    const db = tx ?? this.prisma;
    const season = seasonStartYear ?? (await this.currentSeason(leagueId));

    // V7 item 15: a player under contract for the season (an agreed
    // extension) carries no hold for it.
    await db.capHold.deleteMany({
      where: {
        leagueId,
        seasonStartYear: season,
        leaguePlayer: {
          contracts: {
            some: {
              isActive: true,
              years: { some: { seasonStartYear: season } },
            },
          },
        },
      },
    });

    const holds = await db.capHold.findMany({
      where: {
        leagueId,
        seasonStartYear: season,
        OR: [{ rule: null }, { rule: { not: CapHoldRule.entered } }],
      },
      select: {
        id: true,
        previousSalary: true,
        offContractType: true,
        reSignCeiling: true,
        rule: true,
        isQualifyingOffer: true,
        qualifyingOffer: true,
        amount: true,
        leaguePlayer: {
          select: {
            slotType: true,
            birdYears: true,
            player: { select: SERVICE_SELECT },
          },
        },
      },
    });
    if (holds.length === 0) return { updated: 0 };

    const context = await this.contextFor(leagueId, season);
    const current = await this.currentSeason(leagueId);
    const service = await serviceYearsFor(db, leagueId);
    let updated = 0;
    for (const hold of holds) {
      // A hold from before V6 carries only an amount. A non-zero one was
      // typed by somebody, so it is kept and marked as entered.
      if (hold.rule === null && hold.amount > 0) {
        await db.capHold.update({
          where: { id: hold.id },
          data: {
            rule: CapHoldRule.entered,
            basis: 'Entered by the commissioner',
          },
        });
        continue;
      }

      const source: CapHoldSource = {
        isTwoWay: false,
        // A later season's hold reads the Bird years he will have by then
        // (V7 item 12: a rookie-scale hold is his Bird formula or his QO).
        birdYears: projectedBirdYears(
          hold.leaguePlayer.birdYears,
          season,
          current,
        ),
        yearsOfService: leagueYearsOfService(hold.leaguePlayer.player, service),
        previousSalary: hold.previousSalary,
        offContractType: hold.offContractType,
        // Only a declined option ever sets a ceiling, so it reads back as one.
        declinedOptionAmount: hold.reSignCeiling,
        isRestricted: hold.isQualifyingOffer,
        qualifyingOffer: hold.qualifyingOffer,
      };
      const result = this.calculate(source, context);
      if (result.rule === null) {
        // A two-way contract on file after all: he carries no hold.
        await db.capHold.delete({ where: { id: hold.id } });
      } else {
        await db.capHold.update({
          where: { id: hold.id },
          data: this.columns(result, source),
        });
      }
      updated += 1;
    }
    return { updated };
  }

  /**
   * V7 item 11 — every player whose contract ends carries a cap hold in the
   * season after it ends, until he is re-signed or renounced. Worked out from
   * the cap hold rules whether or not the import wrote a "CH" for him; a
   * two-way player still carries none.
   *
   * Read, not stored: the hold is only a projection until the new league year
   * creates the real one (`createForNewLeagueYear`), and the books it reads
   * (his salary, the cap, the rules) can all change before then. A hold the
   * commissioner typed an amount for wins over the projection; a QO written
   * on the import is kept as his qualifying offer.
   *
   * Only seasons after `currentSeason`: this season's holds are real rows.
   */
  async projectedHolds(
    leagueId: number,
    currentSeason: number,
    teamId?: number,
  ): Promise<ProjectedHold[]> {
    const contracts = await this.prisma.contract.findMany({
      where: {
        leagueId,
        isActive: true,
        endSeasonStartYear: { gte: currentSeason },
        ...(teamId ? { leaguePlayer: { teamId } } : {}),
      },
      select: {
        endSeasonStartYear: true,
        contractType: true,
        rfaOnExpiry: true,
        qualifyingOfferStatus: true,
        qualifyingOfferAmount: true,
        declinedOptionAmount: true,
        years: { select: { seasonStartYear: true, salary: true } },
        leaguePlayer: {
          select: {
            id: true,
            teamId: true,
            slotType: true,
            birdYears: true,
            player: { select: SERVICE_SELECT },
          },
        },
      },
    });

    // One deal per player: an extension runs on from the contract it follows,
    // so the hold comes after the later of the two.
    const last = new Map<number, (typeof contracts)[number]>();
    for (const contract of contracts) {
      const lp = contract.leaguePlayer;
      if (lp.teamId === null) continue;
      const seen = last.get(lp.id);
      if (!seen || contract.endSeasonStartYear > seen.endSeasonStartYear) {
        last.set(lp.id, contract);
      }
    }
    if (last.size === 0) return [];

    const stored = await this.prisma.capHold.findMany({
      where: {
        leagueId,
        leaguePlayerId: { in: [...last.keys()] },
        seasonStartYear: { gt: currentSeason },
      },
      select: {
        leaguePlayerId: true,
        seasonStartYear: true,
        rule: true,
        isQualifyingOffer: true,
        qualifyingOffer: true,
      },
    });
    const storedAt = new Map(
      stored.map((row) => [
        `${row.leaguePlayerId}-${row.seasonStartYear}`,
        row,
      ]),
    );

    const service = await serviceYearsFor(this.prisma, leagueId);
    const contexts = new Map<number, Promise<HoldContext>>();
    const contextAt = (season: number) => {
      if (!contexts.has(season)) {
        contexts.set(season, this.contextFor(leagueId, season));
      }
      return contexts.get(season)!;
    };

    const out: ProjectedHold[] = [];
    for (const contract of last.values()) {
      const lp = contract.leaguePlayer;
      if (
        contract.contractType === ContractType.twoWay ||
        lp.slotType === RosterSlotType.twoWay
      ) {
        continue;
      }
      const season = contract.endSeasonStartYear + 1;
      const written = storedAt.get(`${lp.id}-${season}`);
      // The commissioner's own figure is kept as it is.
      if (written?.rule === CapHoldRule.entered) continue;

      const source: CapHoldSource = {
        isTwoWay: false,
        birdYears: projectedBirdYears(lp.birdYears, season, currentSeason),
        yearsOfService: leagueYearsOfService(lp.player, service),
        previousSalary:
          contract.years.find(
            (y) => y.seasonStartYear === contract.endSeasonStartYear,
          )?.salary ?? null,
        offContractType: contract.contractType,
        declinedOptionAmount: contract.declinedOptionAmount,
        isRestricted:
          (contract.rfaOnExpiry &&
            contract.qualifyingOfferStatus !==
              QualifyingOfferStatus.withdrawn) ||
          !!written?.isQualifyingOffer,
        qualifyingOffer:
          contract.qualifyingOfferAmount ??
          (written?.isQualifyingOffer ? written.qualifyingOffer : null),
      };
      const result = this.calculate(source, await contextAt(season));
      if (result.rule === null) continue;
      out.push({
        leaguePlayerId: lp.id,
        teamId: lp.teamId as number,
        seasonStartYear: season,
        amount: result.amount,
        basis: result.basis,
        isQualifyingOffer: source.isRestricted,
        qualifyingOffer: result.qualifyingOffer,
      });
    }
    return out;
  }

  /**
   * A team's holds for the seasons after this one, as the Contracts page and
   * the multi-season view read them: the projections above, plus any stored
   * hold they don't replace (a commissioner's figure, or rights the team
   * still holds with no contract).
   */
  async laterHolds(
    leagueId: number,
    teamId: number,
    currentSeason: number,
  ): Promise<LaterHold[]> {
    const [projected, stored] = await Promise.all([
      this.projectedHolds(leagueId, currentSeason, teamId),
      this.prisma.capHold.findMany({
        where: { leagueId, teamId, seasonStartYear: { gt: currentSeason } },
        select: {
          leaguePlayerId: true,
          seasonStartYear: true,
          amount: true,
          basis: true,
          isQualifyingOffer: true,
          qualifyingOffer: true,
          rule: true,
        },
      }),
    ]);
    // A projected player's stored rows are his old picture of the same hold,
    // or a season he is now under contract for; either way the projection
    // stands in for them, unless the commissioner typed the figure.
    const projectedPlayers = new Set(projected.map((h) => h.leaguePlayerId));
    const kept = stored.filter(
      (row) =>
        row.rule === CapHoldRule.entered ||
        !projectedPlayers.has(row.leaguePlayerId),
    );
    const keptKeys = new Set(
      kept.map((row) => `${row.leaguePlayerId}-${row.seasonStartYear}`),
    );
    return [
      ...kept.map((row) => ({
        leaguePlayerId: row.leaguePlayerId,
        seasonStartYear: row.seasonStartYear,
        amount: row.amount,
        basis: row.basis,
        isQualifyingOffer: row.isQualifyingOffer,
        qualifyingOffer: row.qualifyingOffer,
      })),
      ...projected
        .filter(
          (h) => !keptKeys.has(`${h.leaguePlayerId}-${h.seasonStartYear}`),
        )
        .map((h) => ({
          leaguePlayerId: h.leaguePlayerId,
          seasonStartYear: h.seasonStartYear,
          amount: h.amount,
          basis: h.basis,
          isQualifyingOffer: h.isQualifyingOffer,
          qualifyingOffer: h.qualifyingOffer,
        })),
    ].sort((a, b) => a.seasonStartYear - b.seasonStartYear);
  }

  /**
   * V6 (client notes page 39) — cap holds calculate automatically. When the
   * Super Admin changes a league year's figures, every league holding cap
   * holds for that season has them worked out again.
   */
  async recalculateSeasonEverywhere(seasonStartYear: number) {
    const leagues = await this.prisma.capHold.findMany({
      where: { seasonStartYear },
      select: { leagueId: true },
      distinct: ['leagueId'],
    });
    let updated = 0;
    for (const { leagueId } of leagues) {
      updated += (await this.recalculate(leagueId, seasonStartYear)).updated;
    }
    return { updated };
  }

  /**
   * Renouncing a player (client notes V6 page 3): the hold comes off at once
   * and the team loses his Bird rights, so re-signing him takes cap room or
   * an exception. The Renounce Rights action on the Contracts page (Part 3)
   * calls this.
   */
  async renounce(leagueId: number, teamId: number, leaguePlayerId: number) {
    const lp = await this.prisma.leaguePlayer.findFirst({
      where: { id: leaguePlayerId, leagueId },
      select: {
        id: true,
        teamId: true,
        status: true,
        birdRightsTeamId: true,
        player: { select: { name: true } },
      },
    });
    if (!lp) {
      throw new AppError(HttpStatus.NOT_FOUND, 'Player not found');
    }
    const holdsHere = await this.prisma.capHold.count({
      where: { leagueId, teamId, leaguePlayerId },
    });
    if (lp.status !== LeaguePlayerStatus.rightsHeld && holdsHere === 0) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        `${lp.player.name} is under contract, not a free agent whose rights you hold.`,
      );
    }
    if (lp.teamId !== teamId && lp.birdRightsTeamId !== teamId) {
      throw new AppError(
        HttpStatus.FORBIDDEN,
        `Your team does not hold ${lp.player.name}'s rights.`,
      );
    }

    // V6 3.9 — a restricted free agent can't be renounced while his
    // qualifying offer stands; the team withdraws it first.
    const last = await this.prisma.contract.findFirst({
      where: { leaguePlayerId, teamId, isActive: true },
      orderBy: { endSeasonStartYear: 'desc' },
      select: { rfaOnExpiry: true, qualifyingOfferStatus: true },
    });
    if (
      last &&
      (last.qualifyingOfferStatus === QualifyingOfferStatus.extended ||
        (last.qualifyingOfferStatus === null && last.rfaOnExpiry))
    ) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        `${lp.player.name} is a restricted free agent. Withdraw his qualifying offer first.`,
      );
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.capHold.deleteMany({
        where: { leagueId, teamId, leaguePlayerId },
      });
      await tx.leaguePlayer.update({
        where: { id: leaguePlayerId },
        data: {
          status: LeaguePlayerStatus.freeAgent,
          teamId: null,
          birdRightsTeamId: null,
          // Bird years are earned with one team; renouncing gives them up.
          birdYears: 0,
        },
      });
    });

    return { leaguePlayerId, renounced: true };
  }

  /**
   * V6 — a declined rookie-scale option caps what the team holding him may
   * re-sign him for. Null when nothing caps it.
   */
  async reSignCeiling(
    leagueId: number,
    teamId: number,
    leaguePlayerId: number,
  ) {
    const hold = await this.prisma.capHold.findFirst({
      where: {
        leagueId,
        teamId,
        leaguePlayerId,
        reSignCeiling: { not: null },
      },
      orderBy: { seasonStartYear: 'desc' },
      select: { reSignCeiling: true },
    });
    return hold?.reSignCeiling ?? null;
  }

  private async currentSeason(leagueId: number) {
    const league = await this.prisma.league.findUniqueOrThrow({
      where: { id: leagueId },
      select: { season: true },
    });
    return parseSeasonLabel(league.season) ?? new Date().getUTCFullYear();
  }
}
