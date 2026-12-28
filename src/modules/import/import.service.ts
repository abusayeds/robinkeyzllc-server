import { HttpStatus, Injectable } from '@nestjs/common';
import {
  CapHoldRule,
  ContractSource,
  ContractType,
  GuaranteeType,
  ImportBatchStatus,
  ImportRowType,
  LeaguePlayerStatus,
  NameMatchStatus,
  Prisma,
  RosterSlotType,
} from '@prisma/client';
import { AppError } from '../../common/errors/appError';
import { HistoryService } from '../history/history.service';
import { PrismaService } from '../../prisma/prisma.service';
import { PlayerService } from '../player/player.service';
import { normalizePlayerName } from '../player/player.normalize';
import { AverageSalaryService } from '../cap/average-salary.service';
import { CapHoldService } from '../cap/cap-hold.service';
import { ParsedCell, parseSalaryCell } from './import.cells';
import { readImportFile } from './import.csv';
import { buildImportReadme } from './import.readme';
import {
  ClassifiedRow,
  classifyRow,
  findCrossRowIssues,
  isFreeAgentTeam,
  parseSeasonLabel,
  readContractType,
  readSignedVia,
  RowIssue,
  seasonLabel,
  findRecordIssues,
  recordText,
  teamRecordsOf,
} from './import.rows';

/** How many future seasons the generated template offers, per the client's example. */
const TEMPLATE_SEASONS = 6;

type ResolvedRow = ClassifiedRow & {
  playerId: number | null;
  teamId: number | null;
  matchStatus: NameMatchStatus;
  matchMethod: ReturnType<typeof String> | null;
  matchConfidence: number | null;
  candidates: unknown[];
};

@Injectable()
export class ImportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly playerService: PlayerService,
    private readonly averageSalary: AverageSalaryService,
    private readonly capHolds: CapHoldService,
    private readonly history: HistoryService,
  ) {}

  /**
   * Reads an uploaded file and stores it as a preview. Nothing reaches a
   * roster here: the commissioner has to confirm, and cannot until every row
   * is matched and every issue is gone.
   *
   * A league keeps one preview at a time. Uploading again replaces it, which
   * is what the client means by "re-upload any time before the deadline".
   */
  async preview(
    leagueId: number,
    userId: number,
    filename: string,
    text: string,
  ) {
    const file = readImportFile(text);
    if (file.fileIssues.length > 0) {
      throw new AppError(HttpStatus.BAD_REQUEST, file.fileIssues.join(' '));
    }

    const classified = file.rows.map(classifyRow);
    const resolved = await this.resolveRows(leagueId, classified);

    const crossRow = findCrossRowIssues(resolved);
    // Dynamic FA §17: bad or conflicting Previous Records.
    const recordIssues = findRecordIssues(resolved);
    const rows = resolved.map((row) => ({
      ...row,
      issues: [
        ...row.issues,
        ...(crossRow.get(row.lineNumber) ?? []),
        ...(recordIssues.get(row.lineNumber) ?? []),
      ],
    }));

    const seasonStartYear = file.seasons[0];

    const batch = await this.prisma.$transaction(async (tx) => {
      // One preview per league. The old rows go with it, by cascade.
      await tx.importBatch.deleteMany({
        where: { leagueId, status: ImportBatchStatus.preview },
      });

      return tx.importBatch.create({
        data: {
          leagueId,
          uploadedById: userId,
          filename,
          seasonStartYear,
          rowCount: rows.length,
          matchedCount: rows.filter(
            (r) => r.matchStatus === NameMatchStatus.matched,
          ).length,
          issueCount: rows.reduce((total, r) => total + r.issues.length, 0),
          rows: {
            create: rows.map((row) => ({
              lineNumber: row.lineNumber,
              rawTeam: row.team,
              rawPlayer: row.player,
              rawBirdYears: row.birdYears || null,
              rawContractType: row.contractType || null,
              rawSignedVia: row.signedVia || null,
              rawSignedSeason: row.signedSeason || null,
              rawPreviousRecord: row.previousRecord?.trim() || null,
              rawSeasons: row.seasons as Prisma.InputJsonValue,
              rowType: row.rowType,
              matchStatus: row.matchStatus,
              matchMethod: row.matchMethod as never,
              matchConfidence: row.matchConfidence,
              playerId: row.playerId,
              teamId: row.teamId,
              issues: {
                list: row.issues,
                candidates: row.candidates,
              } as unknown as Prisma.InputJsonValue,
            })),
          },
        },
        select: { id: true },
      });
    });

    return this.getPreview(leagueId, batch.id, file.ignoredColumns);
  }

  async getPreview(
    leagueId: number,
    batchId: number,
    ignoredColumns: string[] = [],
  ) {
    const batch = await this.prisma.importBatch.findFirst({
      where: { id: batchId, leagueId },
      include: {
        rows: { orderBy: { lineNumber: 'asc' } },
        uploadedBy: { select: { id: true, name: true } },
      },
    });
    if (!batch) {
      throw new AppError(HttpStatus.NOT_FOUND, 'Import not found');
    }

    const blocking = batch.rows.filter(
      (row) =>
        row.matchStatus !== NameMatchStatus.matched ||
        this.issuesOf(row.issues).length > 0,
    ).length;

    // Dynamic FA §17: last season's records, and the teams still missing one
    // (without a record for every team, team strength is 100% roster).
    const records = teamRecordsOf(batch.rows, isFreeAgentTeam);
    const teams = await this.prisma.team.findMany({
      where: { leagueId },
      select: { id: true, name: true, abbr: true },
      orderBy: { name: 'asc' },
    });
    const previousRecords = records.size
      ? {
          seasonStartYear: batch.seasonStartYear - 1,
          teams: teams.map((t) => ({
            team: t,
            record: records.has(t.id) ? recordText(records.get(t.id)!) : null,
          })),
          missingTeams: teams
            .filter((t) => !records.has(t.id))
            .map((t) => t.name),
        }
      : null;

    return {
      ...batch,
      ignoredColumns,
      previousRecords,
      // The one number the Confirm button is gated on.
      readyToConfirm: blocking === 0 && batch.rows.length > 0,
      blockingRowCount: blocking,
    };
  }

  async currentPreview(leagueId: number) {
    const batch = await this.prisma.importBatch.findFirst({
      where: { leagueId, status: ImportBatchStatus.preview },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    });
    return batch ? this.getPreview(leagueId, batch.id) : null;
  }

  /**
   * The commissioner says who a row really meant. The answer is stored as an
   * alias, so the same spelling matches by itself next time.
   */
  async resolveRow(
    leagueId: number,
    batchId: number,
    rowId: number,
    choice: { playerId?: number; createPlayer?: boolean },
    userId: number,
  ) {
    const row = await this.prisma.importRow.findFirst({
      where: { id: rowId, batchId, batch: { leagueId } },
    });
    if (!row) {
      throw new AppError(HttpStatus.NOT_FOUND, 'Import row not found');
    }

    let playerId = choice.playerId;

    if (choice.createPlayer) {
      if (playerId) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          'Either pick an existing player or create a new one, not both.',
        );
      }
      const created = await this.playerService.createFromName(row.rawPlayer);
      playerId = created.id;
    }

    if (!playerId) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'Pick a player for this row, or ask for one to be created.',
      );
    }

    await this.matchRow(row, playerId, userId);
    await this.recount(batchId);
    return this.getPreview(leagueId, batchId);
  }

  /**
   * V6 import page: creates players for several unmatched rows at once. Rows
   * with the same name share one new player. A row that can't be created (its
   * name is already in the player pool) is skipped and reported, so it can be
   * picked instead.
   */
  async createPlayersForRows(
    leagueId: number,
    batchId: number,
    rowIds: number[],
    userId: number,
  ) {
    const ids = [...new Set(rowIds)];
    const rows = await this.prisma.importRow.findMany({
      where: {
        id: { in: ids },
        batchId,
        batch: { leagueId, status: ImportBatchStatus.preview },
      },
      orderBy: { lineNumber: 'asc' },
    });
    if (rows.length !== ids.length) {
      throw new AppError(HttpStatus.NOT_FOUND, 'Import row not found');
    }

    const createdByName = new Map<string, number>();
    const skipped: { lineNumber: number; message: string }[] = [];
    for (const row of rows) {
      if (row.matchStatus === NameMatchStatus.matched) continue;
      const key = normalizePlayerName(row.rawPlayer);
      try {
        let playerId = createdByName.get(key);
        if (!playerId) {
          playerId = (await this.playerService.createFromName(row.rawPlayer))
            .id;
          createdByName.set(key, playerId);
        }
        await this.matchRow(row, playerId, userId);
      } catch (error) {
        skipped.push({
          lineNumber: row.lineNumber,
          message:
            error instanceof AppError
              ? error.message
              : 'This player could not be created.',
        });
      }
    }

    await this.recount(batchId);
    return {
      ...(await this.getPreview(leagueId, batchId)),
      created: createdByName.size,
      skipped,
    };
  }

  /** Points a row at its player and stores the spelling as an alias. */
  private async matchRow(
    row: { id: number; rawPlayer: string; issues: Prisma.JsonValue },
    playerId: number,
    userId: number,
  ) {
    await this.playerService.rememberAlias(playerId, row.rawPlayer, userId);

    // The name question is answered, so its issue goes with it.
    //
    // The preview blocks Confirm on a row that still carries any issue, not
    // only on an unmatched one, so leaving "No NBA player matches ..." behind
    // kept the Import button disabled after the player had just been created —
    // and the only way past it was to delete the file and upload it again,
    // which matched by the alias this method had already written.
    //
    // Only the player issues are dropped. A bad salary or an unknown team is
    // a different problem and is still waiting.
    const remaining = this.issuesOf(row.issues).filter(
      (issue) => issue.field !== 'player',
    );

    await this.prisma.importRow.update({
      where: { id: row.id },
      data: {
        playerId,
        matchStatus: NameMatchStatus.matched,
        matchMethod: null,
        matchConfidence: 1,
        issues: {
          list: remaining,
          // The candidate list was the question. It is answered.
          candidates: [],
        } as unknown as Prisma.InputJsonValue,
      },
    });
  }

  async cancel(leagueId: number, batchId: number) {
    const batch = await this.prisma.importBatch.findFirst({
      where: { id: batchId, leagueId, status: ImportBatchStatus.preview },
      select: { id: true },
    });
    if (!batch) {
      throw new AppError(HttpStatus.NOT_FOUND, 'Import not found');
    }
    await this.prisma.importBatch.delete({ where: { id: batch.id } });
  }

  /**
   * Writes the preview into the league.
   *
   * A confirmed import **replaces** whatever the league held before, which is
   * what the client specified: re-importing is how a commissioner corrects a
   * file, and leaving the old rows behind would double every roster.
   */
  async confirm(leagueId: number, batchId: number) {
    const preview = await this.getPreview(leagueId, batchId);
    if (preview.status !== ImportBatchStatus.preview) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'This import has already been confirmed.',
      );
    }
    if (!preview.readyToConfirm) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        `${preview.blockingRowCount} row(s) still need attention before this import can be confirmed.`,
      );
    }

    await this.prisma.$transaction(async (tx) => {
      // Order matters only for readability: every one of these cascades from
      // the league anyway.
      await tx.capHold.deleteMany({ where: { leagueId } });
      await tx.deadMoney.deleteMany({ where: { leagueId } });
      await tx.contract.deleteMany({ where: { leagueId } });
      await tx.leaguePlayer.deleteMany({ where: { leagueId } });

      for (const row of preview.rows) {
        const seasons = row.rawSeasons as Record<string, string>;
        const cells = this.cellsOf(seasons);

        // Read back from the team column rather than stored, so a league
        // imported before free agents were supported still reads correctly.
        const freeAgent = isFreeAgentTeam(row.rawTeam);

        // A free agent belongs to nobody: he joins the pool and that is all.
        // Money against him would have to belong to a team, and there isn't
        // one — a cap hold is the team holding his rights, which is a
        // different row type.
        if (freeAgent) {
          await tx.leaguePlayer.create({
            data: {
              leagueId,
              playerId: row.playerId!,
              teamId: null,
              status: LeaguePlayerStatus.freeAgent,
              birdYears: Number(row.rawBirdYears ?? 0) || 0,
              slotType: RosterSlotType.standard,
            },
          });
          continue;
        }

        if (row.rowType === ImportRowType.deadCap) {
          for (const [year, cell] of cells) {
            if (cell.kind !== 'deadMoney') continue;
            await tx.deadMoney.create({
              data: {
                leagueId,
                teamId: row.teamId!,
                playerId: row.playerId!,
                seasonStartYear: year,
                amount: cell.amount,
                isStretched: cell.isStretched,
              },
            });
          }
          continue;
        }

        const contractType = this.contractTypeOf(row.rawContractType);
        const isTwoWay = contractType === ContractType.twoWay;

        const leaguePlayer = await tx.leaguePlayer.create({
          data: {
            leagueId,
            playerId: row.playerId!,
            teamId: row.teamId,
            status:
              row.rowType === ImportRowType.rights
                ? LeaguePlayerStatus.rightsHeld
                : LeaguePlayerStatus.rostered,
            birdYears: Number(row.rawBirdYears ?? 0) || 0,
            slotType: isTwoWay
              ? RosterSlotType.twoWay
              : RosterSlotType.standard,
          },
          select: { id: true },
        });

        const salaryYears = [...cells].filter(
          ([, cell]) => cell.kind === 'salary',
        );
        const holdYears = [...cells].filter(
          ([, cell]) => cell.kind === 'capHold',
        );

        if (salaryYears.length > 0) {
          const years = salaryYears.map(([year]) => year);
          await tx.contract.create({
            data: {
              leagueId,
              leaguePlayerId: leaguePlayer.id,
              teamId: row.teamId!,
              contractType,
              signedVia: this.signedViaOf(row.rawSignedVia),
              source: ContractSource.import,
              signedSeasonStartYear: this.seasonOf(row.rawSignedSeason),
              startSeasonStartYear: Math.min(...years),
              endSeasonStartYear: Math.max(...years),
              // A qualifying offer anywhere on the row says he leaves this
              // contract as a restricted free agent.
              rfaOnExpiry: holdYears.some(
                ([, cell]) => cell.kind === 'capHold' && cell.isQualifyingOffer,
              ),
              years: {
                create: salaryYears.map(([year, cell]) => {
                  const salary = cell.kind === 'salary' ? cell : null;
                  return {
                    seasonStartYear: year,
                    salary: salary?.amount ?? 0,
                    // A two-way deal is carried at zero so it never counts
                    // against the cap.
                    capHit: isTwoWay ? 0 : (salary?.amount ?? 0),
                    optionType: salary?.optionType ?? null,
                    guaranteeType: salary?.guaranteeType ?? GuaranteeType.full,
                    guaranteedAmount: salary?.guaranteedAmount ?? null,
                  };
                }),
              },
            },
          });
        }

        for (const [year, cell] of holdYears) {
          if (cell.kind !== 'capHold') continue;
          // V6 — a two-way player carries no cap hold.
          if (isTwoWay) continue;

          // A typed "12000000 CH" is the commissioner's figure and is kept.
          if (!cell.isQualifyingOffer && cell.amount !== null) {
            await tx.capHold.create({
              data: {
                leagueId,
                teamId: row.teamId!,
                leaguePlayerId: leaguePlayer.id,
                seasonStartYear: year,
                amount: cell.amount,
                isQualifyingOffer: false,
                rule: CapHoldRule.entered,
                basis: 'Entered by the commissioner',
                offContractType: contractType,
              },
            });
            continue;
          }

          // V6 — a bare "CH", or a "QO", is worked out by the cap hold rules
          // once the league average is locked below. His previous salary is
          // the season before on this row, or the NBA figure on file.
          const before = cells.get(year - 1);
          const previousSalary =
            before?.kind === 'salary'
              ? before.amount
              : ((
                  await tx.playerContractReference.findUnique({
                    where: {
                      playerId_seasonStartYear: {
                        playerId: row.playerId!,
                        seasonStartYear: year - 1,
                      },
                    },
                    select: { salary: true },
                  })
                )?.salary ?? null);

          await tx.capHold.create({
            data: {
              leagueId,
              teamId: row.teamId!,
              leaguePlayerId: leaguePlayer.id,
              seasonStartYear: year,
              amount: 0,
              isQualifyingOffer: cell.isQualifyingOffer,
              // "4500000 QO": the offer he was made, which the hold can't go
              // under. A bare QO is worked out from his salary.
              qualifyingOffer: cell.isQualifyingOffer ? cell.amount : null,
              rule: CapHoldRule.unknown,
              previousSalary,
              offContractType: contractType,
            },
          });
        }
      }

      // Dynamic FA §17: last season's records rank teams in year one.
      const records = teamRecordsOf(preview.rows, isFreeAgentTeam);
      for (const [teamId, rec] of records) {
        await tx.teamRecordEntry.upsert({
          where: {
            teamId_seasonStartYear: {
              teamId,
              seasonStartYear: preview.seasonStartYear - 1,
            },
          },
          create: {
            leagueId,
            teamId,
            seasonStartYear: preview.seasonStartYear - 1,
            ...rec,
          },
          update: rec,
        });
      }

      await tx.importBatch.update({
        where: { id: batchId },
        data: { status: ImportBatchStatus.confirmed, confirmedAt: new Date() },
      });

      // The league now holds real contracts, so its setup mode is settled.
      await tx.leagueSettings.updateMany({
        where: { leagueId },
        data: { setupLocked: true },
      });
    });

    // V5 — an import league's first-season Average Player Salary is locked
    // from the salaries just imported, with no 104.5% added: they already
    // are this season's. A re-import before the deadline replaces it.
    const league = await this.prisma.league.findUnique({
      where: { id: leagueId },
      select: { season: true },
    });
    const seasonStartYear = parseSeasonLabel(league?.season ?? '');
    if (seasonStartYear) {
      await this.averageSalary.lockFirstSeason(leagueId, seasonStartYear);
    }

    // V6 — now the average is locked, fill in every bare "CH" and "QO".
    // Before this they were saved at $0.
    const holdSeasons = await this.prisma.capHold.findMany({
      where: { leagueId },
      distinct: ['seasonStartYear'],
      select: { seasonStartYear: true },
    });
    for (const { seasonStartYear: season } of holdSeasons) {
      await this.capHolds.recalculate(leagueId, season);
    }

    // V8 item 4: the imported rosters and contracts are the league's
    // starting snapshot in its history archive.
    await this.history.archiveImport(batchId);

    return this.getPreview(leagueId, batchId);
  }

  private async resolveRows(
    leagueId: number,
    rows: ClassifiedRow[],
  ): Promise<ResolvedRow[]> {
    const teams = await this.prisma.team.findMany({
      where: { leagueId },
      select: { id: true, name: true, abbr: true },
    });

    // Abbreviation or full name, either case — the client said both work.
    const teamByKey = new Map<string, number>();
    for (const team of teams) {
      teamByKey.set(team.abbr.trim().toUpperCase(), team.id);
      teamByKey.set(team.name.trim().toUpperCase(), team.id);
    }

    const matches = await this.playerService.matchNames(
      rows.map((row) => row.player),
    );

    return rows.map((row, index) => {
      const match = matches[index];
      const issues: RowIssue[] = [...row.issues];

      const teamId = row.isFreeAgent
        ? null
        : (teamByKey.get(row.team.trim().toUpperCase()) ?? null);

      // "Free Agent" in the team column is a destination, not a missing team.
      if (!row.isFreeAgent && row.team.trim() && teamId === null) {
        issues.push({
          field: 'team',
          message: `No team in this league is called "${row.team.trim()}".`,
          fix: "Use one of the league's team abbreviations, or create that team first.",
        });
      }

      if (match.status === NameMatchStatus.notFound) {
        issues.push({
          field: 'player',
          message: `No NBA player matches "${row.player.trim()}".`,
          fix: 'Search for the right player, or create him from this name — a dynasty league holds people the NBA feed does not.',
        });
      }
      if (match.status === NameMatchStatus.needsReview) {
        issues.push({
          field: 'player',
          message: `More than one player could be "${row.player.trim()}".`,
          fix: 'Pick the right one from the candidates.',
        });
      }

      return {
        ...row,
        issues,
        playerId: match.playerId,
        teamId,
        matchStatus: match.status,
        matchMethod: match.method,
        matchConfidence: match.confidence,
        candidates: match.candidates,
      };
    });
  }

  private async recount(batchId: number) {
    const rows = await this.prisma.importRow.findMany({
      where: { batchId },
      select: { matchStatus: true, issues: true },
    });

    await this.prisma.importBatch.update({
      where: { id: batchId },
      data: {
        matchedCount: rows.filter(
          (r) => r.matchStatus === NameMatchStatus.matched,
        ).length,
        issueCount: rows.reduce(
          (total, r) => total + this.issuesOf(r.issues).length,
          0,
        ),
      },
    });
  }

  private issuesOf(stored: Prisma.JsonValue): RowIssue[] {
    if (!stored || typeof stored !== 'object' || Array.isArray(stored))
      return [];
    const list = (stored as { list?: unknown }).list;
    return Array.isArray(list) ? (list as RowIssue[]) : [];
  }

  /**
   * Cells are re-read from the raw text rather than stored alongside it. The
   * parsed form is derived, and keeping two copies invites them to disagree
   * once a commissioner edits a row.
   */
  private cellsOf(seasons: Record<string, string>) {
    const out = new Map<number, ParsedCell>();
    for (const [year, raw] of Object.entries(seasons)) {
      out.set(Number(year), parseSalaryCell(raw));
    }
    return out;
  }

  private contractTypeOf(raw: string | null) {
    return readContractType(raw);
  }

  private signedViaOf(raw: string | null) {
    return readSignedVia(raw);
  }

  private seasonOf(raw: string | null): number | null {
    return raw?.trim() ? parseSeasonLabel(raw) : null;
  }

  /** Exposed for the preview's column headers. */
  seasonLabel = seasonLabel;

  /**
   * The blank file a commissioner downloads, with this league's own season
   * columns already labelled — the client asked for the template to be
   * generated per league rather than handed out as a fixed file.
   */
  async template(leagueId: number) {
    const league = await this.prisma.league.findFirst({
      where: { id: leagueId, isDeleted: false },
      select: { name: true, season: true },
    });
    if (!league) {
      throw new AppError(HttpStatus.NOT_FOUND, 'League not found');
    }

    const start =
      parseSeasonLabel(league.season) ?? new Date().getUTCFullYear();

    const seasons = Array.from({ length: TEMPLATE_SEASONS }, (_, i) =>
      seasonLabel(start + i),
    );

    const header = [
      'team',
      'player',
      'bird_years',
      ...seasons,
      'contract_type',
      'signed_via',
      'signed_season',
      // Optional (V6 page 42): last season's team record, W-L or W-L-T, on
      // at least one row per team.
      'previous_year',
    ];

    return {
      filename: `${league.name.replace(/[^\w-]+/g, '-')}-player-import.csv`,
      // Only the header. Example rows in a template get imported by accident,
      // and the client's examples are real players.
      csv: `${header.join(',')}\n`,
      readmeFilename: `${league.name.replace(/[^\w-]+/g, '-')}-player-import-README.csv`,
      readme: buildImportReadme(seasons),
    };
  }
}
