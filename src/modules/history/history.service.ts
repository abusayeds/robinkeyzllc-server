import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import {
  ArchiveSection,
  ImportBatchStatus,
  Prisma,
  TradeStatus,
} from '@prisma/client';
import { AppError } from '../../common/errors/appError';
import { PrismaService } from '../../prisma/prisma.service';
import { parseSeasonLabel, seasonLabel } from '../../utils/season';
import { CapService } from '../cap/cap.service';
import { DfaContextService } from '../dynamic-fa/dfa-context.service';
import { seasonWindow, windowFilter } from '../league/season-window';
import {
  leagueYearsOfService,
  SERVICE_SELECT,
  serviceYearsFor,
} from '../league/service-years';
import { SalaryService } from '../salary/salary.service';
import { StandingsService } from '../scoring/standings.service';
import { TeamService } from '../team/team.service';

/** The sections a season-end snapshot writes, in order. */
const SEASON_SECTIONS: ArchiveSection[] = [
  ArchiveSection.settings,
  ArchiveSection.standings,
  ArchiveSection.teams,
  ArchiveSection.contracts,
  ArchiveSection.freeAgency,
  ArchiveSection.draft,
  ArchiveSection.rankings,
];

// Whole-dollar league totals (the market's buying power) are BigInt in the
// database; they fit a JSON number.
const json = (value: unknown) =>
  JSON.parse(
    JSON.stringify(value, (_key, v: unknown) =>
      typeof v === 'bigint' ? Number(v) : v,
    ),
  ) as Prisma.InputJsonValue;

/**
 * V8 item 4: each league's history archive.
 *
 * A season-end snapshot is written just before rollover, one row per section,
 * and never changed: a section already saved is skipped, so an interrupted
 * rollover that runs again cannot overwrite it. Transactions and the
 * commissioner log are not copied here; they are saved the moment they happen,
 * in their own tables, each row carrying its season.
 */
@Injectable()
export class HistoryService {
  private readonly logger = new Logger(HistoryService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cap: CapService,
    private readonly ctx: DfaContextService,
    private readonly salaries: SalaryService,
    private readonly standings: StandingsService,
    private readonly teams: TeamService,
  ) {}

  // -------------------------------------------------------------------------
  // Writing
  // -------------------------------------------------------------------------

  /** Saves every section of the season that is ending. Returns how many. */
  async archiveSeason(leagueId: number, seasonStartYear: number) {
    const saved = await this.prisma.leagueSeasonArchive.findMany({
      where: { leagueId, seasonStartYear },
      select: { section: true },
    });
    const done = new Set(saved.map((row) => row.section));

    let written = 0;
    for (const section of SEASON_SECTIONS) {
      if (done.has(section)) continue;
      const data = await this.build(leagueId, seasonStartYear, section);
      const { count } = await this.prisma.leagueSeasonArchive.createMany({
        data: { leagueId, seasonStartYear, section, data: json(data) },
        skipDuplicates: true,
      });
      written += count;
    }
    return written;
  }

  /**
   * An import league's starting snapshot: the rows of the import the
   * commissioner just confirmed, exactly as typed. A later re-import before
   * the league starts replaces it, because it replaces the rosters too.
   */
  async archiveImport(batchId: number) {
    const batch = await this.prisma.importBatch.findUnique({
      where: { id: batchId },
      select: {
        leagueId: true,
        seasonStartYear: true,
        filename: true,
        status: true,
        confirmedAt: true,
        rows: {
          orderBy: { lineNumber: 'asc' },
          select: {
            lineNumber: true,
            teamId: true,
            rawTeam: true,
            playerId: true,
            rawPlayer: true,
            rowType: true,
            rawBirdYears: true,
            rawContractType: true,
            rawSignedVia: true,
            rawSignedSeason: true,
            rawPreviousRecord: true,
            rawSeasons: true,
            team: { select: { name: true } },
            player: { select: { name: true } },
          },
        },
      },
    });
    if (!batch || batch.status !== ImportBatchStatus.confirmed) return;

    const data = json({
      importedAt: batch.confirmedAt,
      filename: batch.filename,
      rows: batch.rows.map((row) => ({
        line: row.lineNumber,
        teamId: row.teamId,
        team: row.team?.name ?? row.rawTeam,
        playerId: row.playerId,
        player: row.player?.name ?? row.rawPlayer,
        rowType: row.rowType,
        birdYears: row.rawBirdYears,
        contractType: row.rawContractType,
        signedVia: row.rawSignedVia,
        signedSeason: row.rawSignedSeason,
        previousRecord: row.rawPreviousRecord,
        seasons: row.rawSeasons,
      })),
    });
    const key = {
      leagueId_seasonStartYear_section: {
        leagueId: batch.leagueId,
        seasonStartYear: batch.seasonStartYear,
        section: ArchiveSection.importStart,
      },
    };
    await this.prisma.leagueSeasonArchive.upsert({
      where: key,
      create: {
        leagueId: batch.leagueId,
        seasonStartYear: batch.seasonStartYear,
        section: ArchiveSection.importStart,
        data,
      },
      update: { data, createdAt: new Date() },
    });
  }

  private build(leagueId: number, year: number, section: ArchiveSection) {
    switch (section) {
      case ArchiveSection.settings:
        return this.settingsSection(leagueId, year);
      case ArchiveSection.standings:
        return this.standingsSection(leagueId, year);
      case ArchiveSection.teams:
        return this.teamsSection(leagueId, year);
      case ArchiveSection.contracts:
        return this.contractsSection(leagueId, year);
      case ArchiveSection.freeAgency:
        return this.freeAgencySection(leagueId, year);
      case ArchiveSection.draft:
        return this.draftSection(leagueId, year);
      case ArchiveSection.rankings:
        return this.rankingsSection(leagueId, year);
      default:
        return {};
    }
  }

  /** Cap, tax line, aprons, roster rules, scoring, and that season's calendar. */
  private async settingsSection(leagueId: number, year: number) {
    const [league, settings, cap, calendar] = await Promise.all([
      this.prisma.league.findUniqueOrThrow({
        where: { id: leagueId },
        select: {
          name: true,
          logo: true,
          teamCount: true,
          scoringType: true,
          draftType: true,
          visibility: true,
        },
      }),
      this.prisma.leagueSettings.findUnique({ where: { leagueId } }),
      this.cap.forLeague(leagueId, year),
      this.prisma.leagueCalendarEvent.findMany({
        where: { leagueId, season: seasonLabel(year) },
        orderBy: [{ startDate: 'asc' }, { id: 'asc' }],
      }),
    ]);
    return { league, settings, cap, calendar };
  }

  /** Final record and standing for each team, playoff results, champion. */
  private async standingsSection(leagueId: number, year: number) {
    const [table, playoffs] = await Promise.all([
      this.standings.table(leagueId, year),
      this.standings.playoffs(leagueId, year, seasonLabel(year)),
    ]);
    const final = playoffs.series.find(
      (row) => row.round === 'Championship' && row.winnerId,
    );
    const champion = final
      ? [final.home, final.away].find((side) => side?.teamId === final.winnerId)
      : undefined;
    return {
      table,
      playoffs,
      champion: champion
        ? { teamId: champion.teamId, team: champion.team }
        : null,
    };
  }

  /**
   * Each team's name, owner and logo that season, its season-end cap sheet
   * (the Teams page's own figures), exceptions left, tax status and frozen
   * picks.
   */
  private async teamsSection(leagueId: number, year: number) {
    const [list, salaries, taxSeasons, frozenPicks] = await Promise.all([
      this.teams.list(leagueId),
      this.salaries.overview(leagueId, year),
      this.prisma.teamTaxSeason.findMany({
        where: { leagueId, seasonStartYear: year },
      }),
      this.prisma.draftPick.findMany({
        where: { leagueId, frozenInSeason: year },
        select: {
          id: true,
          seasonStartYear: true,
          round: true,
          originalTeamId: true,
          currentTeamId: true,
          frozenReason: true,
        },
      }),
    ]);
    const positions: unknown[] = [];
    for (const team of list.teams) {
      positions.push(await this.ctx.teamPosition(leagueId, team.id, year));
    }
    return { list, salaries, positions, taxSeasons, frozenPicks };
  }

  /**
   * Every contract that ran in the season (and any that ended in it), with
   * its seasons, options and how they were decided, how it was signed and how
   * it ended, the trades that moved it, and each player's years of service
   * and Bird years at the end of the season.
   */
  private async contractsSection(leagueId: number, year: number) {
    const window = await seasonWindow(this.prisma, leagueId, year);
    const range = windowFilter(window);
    const [contracts, players, trades, years] = await Promise.all([
      this.prisma.contract.findMany({
        where: {
          leagueId,
          startSeasonStartYear: { lte: year },
          OR: [
            { endSeasonStartYear: { gte: year } },
            { endedAt: range ?? { not: null } },
          ],
        },
        orderBy: { id: 'asc' },
        include: {
          years: { orderBy: { seasonStartYear: 'asc' } },
          team: { select: { name: true, abbr: true } },
          leaguePlayer: {
            select: { playerId: true, player: { select: { name: true } } },
          },
        },
      }),
      this.prisma.leaguePlayer.findMany({
        where: { leagueId },
        select: {
          id: true,
          playerId: true,
          teamId: true,
          status: true,
          birdYears: true,
          birdRightsTeamId: true,
          player: { select: { name: true, ...SERVICE_SELECT } },
        },
      }),
      this.prisma.tradeAsset.findMany({
        where: {
          leaguePlayerId: { not: null },
          trade: {
            leagueId,
            status: TradeStatus.processed,
            ...(range ? { processedAt: range } : {}),
          },
        },
        select: {
          leaguePlayerId: true,
          fromTeamId: true,
          toTeamId: true,
          tradeId: true,
          trade: { select: { processedAt: true } },
        },
      }),
      serviceYearsFor(this.prisma, leagueId),
    ]);

    return {
      contracts: contracts.map((contract) => ({
        ...contract,
        playerId: contract.leaguePlayer.playerId,
        player: contract.leaguePlayer.player.name,
        teamName: contract.team.name,
        trades: trades
          .filter((row) => row.leaguePlayerId === contract.leaguePlayerId)
          .map((row) => ({
            tradeId: row.tradeId,
            fromTeamId: row.fromTeamId,
            toTeamId: row.toTeamId,
            at: row.trade.processedAt,
          })),
        leaguePlayer: undefined,
        team: undefined,
      })),
      players: players.map((row) => ({
        leaguePlayerId: row.id,
        playerId: row.playerId,
        name: row.player.name,
        teamId: row.teamId,
        status: row.status,
        birdYears: row.birdYears,
        birdRightsTeamId: row.birdRightsTeamId,
        yearsOfService: leagueYearsOfService(row.player, years),
      })),
    };
  }

  /**
   * Each free agent's asking range, the offers he got and where he signed.
   * Offer details are private to the commissioner: the read route strips them
   * for everyone else.
   */
  private async freeAgencySection(leagueId: number, year: number) {
    const window = await seasonWindow(this.prisma, leagueId, year);
    const range = windowFilter(window);
    const [market, profiles, offers, classic] = await Promise.all([
      this.prisma.dfaMarket.findUnique({
        where: {
          leagueId_seasonStartYear: { leagueId, seasonStartYear: year },
        },
      }),
      this.prisma.dfaProfile.findMany({
        where: { leagueId, market: { seasonStartYear: year } },
        select: {
          leaguePlayerId: true,
          status: true,
          rank: true,
          age: true,
          yearsOfService: true,
          isRestricted: true,
          homeTeamId: true,
          marketValue: true,
          ask: true,
          floor: true,
          rangeLow: true,
          rangeHigh: true,
          yearsWanted: true,
          enteredAt: true,
          decidedAt: true,
          chosenOfferId: true,
          decisionNote: true,
          leaguePlayer: {
            select: { playerId: true, player: { select: { name: true } } },
          },
        },
      }),
      this.prisma.dfaOffer.findMany({
        where: { leagueId, seasonStartYear: year },
        orderBy: { id: 'asc' },
      }),
      this.prisma.freeAgencyOffer.findMany({
        where: { leagueId, ...(range ? { createdAt: range } : {}) },
        orderBy: { id: 'asc' },
      }),
    ]);

    const signedTeam = new Map(
      offers
        .filter((offer) => offer.signedAt)
        .map((offer) => [offer.leaguePlayerId, offer.teamId]),
    );
    for (const offer of classic) {
      if (offer.status === 'accepted') {
        signedTeam.set(offer.leaguePlayerId, offer.teamId);
      }
    }

    return {
      market,
      freeAgents: profiles.map((profile) => ({
        ...profile,
        playerId: profile.leaguePlayer.playerId,
        player: profile.leaguePlayer.player.name,
        signedTeamId: signedTeam.get(profile.leaguePlayerId) ?? null,
        leaguePlayer: undefined,
      })),
      offers,
      classicOffers: classic,
    };
  }

  /** Draft order, every pick and who was taken, traded picks, frozen picks. */
  private async draftSection(leagueId: number, year: number) {
    const window = await seasonWindow(this.prisma, leagueId, year);
    const range = windowFilter(window);
    const [drafts, picks, events, frozen] = await Promise.all([
      this.prisma.leagueDraft.findMany({
        where: { leagueId, seasonStartYear: year },
        include: {
          slots: {
            orderBy: { overall: 'asc' },
            include: {
              team: { select: { name: true } },
              player: { select: { name: true } },
            },
          },
        },
      }),
      this.prisma.draftPick.findMany({
        where: { leagueId, seasonStartYear: year },
        orderBy: [{ round: 'asc' }, { id: 'asc' }],
      }),
      this.prisma.draftPickEvent.findMany({
        where: { pick: { leagueId }, ...(range ? { createdAt: range } : {}) },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.draftPick.findMany({
        where: { leagueId, frozenInSeason: year },
      }),
    ]);
    return { drafts, picks, tradedPicks: events, frozenPicks: frozen };
  }

  /** Each player's locked Avora rank and Contract Rank, and the honors. */
  private async rankingsSection(leagueId: number, year: number) {
    const players = await this.prisma.leaguePlayer.findMany({
      where: { leagueId },
      select: { playerId: true },
    });
    const ids = players.map((row) => row.playerId);
    const [scores, honors, priorHonors] = await Promise.all([
      this.prisma.playerSeasonScore.findMany({
        where: { season: year, playerId: { in: ids } },
        select: {
          playerId: true,
          gamesPlayed: true,
          score: true,
          liveRank: true,
          contractRank: true,
          contractScore: true,
          contractSource: true,
          carriedFromSeason: true,
          lockedAt: true,
          player: { select: { name: true } },
        },
        orderBy: { liveRank: 'asc' },
      }),
      this.prisma.playerHonor.findMany({
        where: { season: year },
        include: { player: { select: { name: true } } },
      }),
      this.prisma.leaguePriorHonor.findMany({
        where: { leagueId, season: year },
        include: { player: { select: { name: true } } },
      }),
    ]);
    return { scores, honors, priorHonors };
  }

  // -------------------------------------------------------------------------
  // Reading
  // -------------------------------------------------------------------------

  /** The league's seasons: the current one, then every archived one. */
  async seasons(leagueId: number) {
    const [league, rows, rollovers] = await Promise.all([
      this.prisma.league.findFirst({
        where: { id: leagueId, isDeleted: false },
        select: { season: true },
      }),
      this.prisma.leagueSeasonArchive.findMany({
        where: { leagueId },
        select: { seasonStartYear: true, section: true, createdAt: true },
      }),
      this.prisma.leagueRollover.findMany({
        where: { leagueId },
        select: { fromSeasonStartYear: true },
      }),
    ]);
    if (!league) throw new AppError(HttpStatus.NOT_FOUND, 'League not found');
    const current = parseSeasonLabel(league.season);

    const years = new Set<number>(rows.map((row) => row.seasonStartYear));
    for (const row of rollovers) years.add(row.fromSeasonStartYear);
    if (current !== null) years.add(current);

    return {
      currentSeasonStartYear: current,
      seasons: [...years]
        .sort((a, b) => b - a)
        .map((year) => ({
          seasonStartYear: year,
          label: seasonLabel(year),
          current: year === current,
          sections: rows
            .filter((row) => row.seasonStartYear === year)
            .map((row) => row.section),
          archivedAt:
            rows.find(
              (row) =>
                row.seasonStartYear === year &&
                row.section !== ArchiveSection.importStart,
            )?.createdAt ?? null,
        })),
    };
  }

  /** One saved section. Free agency offers are the commissioner's only. */
  async section(
    leagueId: number,
    seasonStartYear: number,
    section: ArchiveSection,
    canManageLeague: boolean,
  ) {
    const row = await this.prisma.leagueSeasonArchive.findUnique({
      where: {
        leagueId_seasonStartYear_section: {
          leagueId,
          seasonStartYear,
          section,
        },
      },
      select: { data: true, createdAt: true },
    });
    if (!row) {
      throw new AppError(
        HttpStatus.NOT_FOUND,
        `${seasonLabel(seasonStartYear)} has no saved ${section} yet.`,
      );
    }
    let data = row.data as Record<string, unknown>;
    if (section === ArchiveSection.freeAgency && !canManageLeague) {
      data = { ...data, offers: [], classicOffers: [], private: true };
    }
    return {
      seasonStartYear,
      label: seasonLabel(seasonStartYear),
      section,
      savedAt: row.createdAt,
      data,
    };
  }

  /**
   * A player's full history in this league: every contract (with the teams
   * it was with), his trades, and each archived season's team, years of
   * service, Bird years, locked ranks and honors.
   */
  async player(leagueId: number, playerId: number) {
    const leaguePlayer = await this.prisma.leaguePlayer.findUnique({
      where: { leagueId_playerId: { leagueId, playerId } },
      select: { id: true, player: { select: { name: true } } },
    });
    if (!leaguePlayer) {
      throw new AppError(HttpStatus.NOT_FOUND, 'Player not in this league');
    }

    const [contracts, trades, waivers, archived, imported] = await Promise.all([
      this.prisma.contract.findMany({
        where: { leagueId, leaguePlayerId: leaguePlayer.id },
        orderBy: [{ startSeasonStartYear: 'asc' }, { id: 'asc' }],
        select: {
          id: true,
          teamId: true,
          contractType: true,
          signedVia: true,
          source: true,
          signedSeasonStartYear: true,
          startSeasonStartYear: true,
          endSeasonStartYear: true,
          rfaOnExpiry: true,
          qualifyingOfferStatus: true,
          isActive: true,
          endedHow: true,
          endedAt: true,
          declinedOption: true,
          createdAt: true,
          team: { select: { name: true } },
          years: {
            orderBy: { seasonStartYear: 'asc' },
            select: {
              seasonStartYear: true,
              salary: true,
              optionType: true,
              optionDecision: true,
              optionAutoDecided: true,
            },
          },
        },
      }),
      this.prisma.tradeAsset.findMany({
        where: {
          leaguePlayerId: leaguePlayer.id,
          trade: { leagueId, status: TradeStatus.processed },
        },
        select: {
          fromTeamId: true,
          toTeamId: true,
          tradeId: true,
          trade: { select: { processedAt: true } },
        },
      }),
      this.prisma.waiver.findMany({
        where: { leagueId, leaguePlayerId: leaguePlayer.id },
        select: { teamId: true, createdAt: true },
      }),
      this.prisma.leagueSeasonArchive.findMany({
        where: {
          leagueId,
          section: {
            in: [ArchiveSection.contracts, ArchiveSection.rankings],
          },
        },
        orderBy: { seasonStartYear: 'desc' },
        select: { seasonStartYear: true, section: true, data: true },
      }),
      this.prisma.leagueSeasonArchive.findFirst({
        where: { leagueId, section: ArchiveSection.importStart },
        select: { seasonStartYear: true, data: true },
      }),
    ]);

    const teamIds = new Set<number>();
    for (const row of trades) {
      teamIds.add(row.fromTeamId);
      teamIds.add(row.toTeamId);
    }
    const teamNames = new Map(
      (
        await this.prisma.team.findMany({
          where: { id: { in: [...teamIds] } },
          select: { id: true, name: true },
        })
      ).map((team) => [team.id, team.name]),
    );

    type ArchivedPlayer = {
      playerId: number;
      teamId: number | null;
      birdYears: number;
      yearsOfService: number | null;
    };
    type ArchivedScore = {
      playerId: number | null;
      liveRank: number | null;
      contractRank: number | null;
    };
    const seasons = new Map<
      number,
      {
        seasonStartYear: number;
        label: string;
        teamId: number | null;
        birdYears: number | null;
        yearsOfService: number | null;
        avoraRank: number | null;
        contractRank: number | null;
      }
    >();
    const seasonRow = (year: number) => {
      let row = seasons.get(year);
      if (!row) {
        row = {
          seasonStartYear: year,
          label: seasonLabel(year),
          teamId: null,
          birdYears: null,
          yearsOfService: null,
          avoraRank: null,
          contractRank: null,
        };
        seasons.set(year, row);
      }
      return row;
    };
    for (const row of archived) {
      const data = row.data as {
        players?: ArchivedPlayer[];
        scores?: ArchivedScore[];
      };
      if (row.section === ArchiveSection.contracts) {
        const me = data.players?.find((p) => p.playerId === playerId);
        if (me) {
          const season = seasonRow(row.seasonStartYear);
          season.teamId = me.teamId;
          season.birdYears = me.birdYears;
          season.yearsOfService = me.yearsOfService;
        }
      } else {
        const me = data.scores?.find((s) => s.playerId === playerId);
        if (me) {
          const season = seasonRow(row.seasonStartYear);
          season.avoraRank = me.liveRank;
          season.contractRank = me.contractRank;
        }
      }
    }

    const importRows =
      (
        imported?.data as {
          rows?: { playerId: number | null }[];
        } | null
      )?.rows?.filter((row) => row.playerId === playerId) ?? [];

    return {
      playerId,
      name: leaguePlayer.player.name,
      contracts: contracts.map((contract) => ({
        ...contract,
        teamName: contract.team.name,
        team: undefined,
      })),
      trades: trades.map((row) => ({
        tradeId: row.tradeId,
        fromTeamId: row.fromTeamId,
        fromTeam: teamNames.get(row.fromTeamId) ?? null,
        toTeamId: row.toTeamId,
        toTeam: teamNames.get(row.toTeamId) ?? null,
        at: row.trade.processedAt,
      })),
      waivers,
      seasons: [...seasons.values()].sort(
        (a, b) => b.seasonStartYear - a.seasonStartYear,
      ),
      imported: importRows.length
        ? { seasonStartYear: imported?.seasonStartYear, rows: importRows }
        : null,
    };
  }

  /** Logs and swallows nothing: a rollover that cannot archive must stop. */
  logSaved(leagueId: number, seasonStartYear: number, count: number) {
    this.logger.log(
      `League ${leagueId}: archived ${count} section(s) of ${seasonLabel(seasonStartYear)}`,
    );
  }
}
