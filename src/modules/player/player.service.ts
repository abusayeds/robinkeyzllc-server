import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AppError } from '../../common/errors/appError';
import { PrismaService } from '../../prisma/prisma.service';
import { BirthdateRow, readBirthdateFile } from './player.birthdates';
import { normalizePlayerName } from './player.normalize';
import {
  NameMatchMethod,
  NameMatchStatus,
  NameMatch,
  PlayerCandidate,
} from './player.types';

/**
 * A trigram score at or above this is treated as the same player without
 * asking. Set deliberately high: a wrong auto-match is silent, while a row
 * sent for review costs the commissioner one click.
 */
const AUTO_ACCEPT = 0.9;

/** How many near misses the preview offers when it cannot decide. */
const CANDIDATE_LIMIT = 3;

/** How many birthdates go into one UPDATE. The client's file is one chunk. */
const BIRTHDATE_CHUNK = 1000;

/** A birthdate row the Super Admin has to look at. */
type BirthdateProblem = {
  lineNumber: number;
  player: string;
  birthdate: string;
  status: NameMatchStatus | 'invalid' | 'conflict';
  message: string;
  candidates: PlayerCandidate[];
};

const PLAYER_SELECT = {
  id: true,
  name: true,
  position: true,
  draftYear: true,
  nbaTeam: { select: { abbreviation: true } },
} satisfies Prisma.PlayerSelect;

type PlayerRow = Prisma.PlayerGetPayload<{ select: typeof PLAYER_SELECT }>;

type FuzzyRow = {
  id: number;
  name: string;
  position: string | null;
  draftYear: number | null;
  nbaTeam: string | null;
  confidence: number;
};

@Injectable()
export class PlayerService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Resolves a page of imported names to real players.
   *
   * Written to answer a whole file rather than a row: an import carries a few
   * hundred names, and a per-row round trip would be a few hundred round
   * trips. Exact names and aliases are each settled in one query for the whole
   * batch, and only the leftovers — usually a handful — need a trigram search
   * of their own, because ordering by similarity cannot be batched.
   */
  async matchNames(inputs: string[]): Promise<NameMatch[]> {
    const normalizedByInput = new Map<string, string>();
    for (const input of inputs) {
      normalizedByInput.set(input, normalizePlayerName(input));
    }

    const normalized = [...new Set(normalizedByInput.values())].filter(Boolean);
    if (normalized.length === 0) {
      return inputs.map((input) => this.notFound(input, ''));
    }

    const [exactRows, aliasRows] = await Promise.all([
      this.prisma.player.findMany({
        where: { nameNormalized: { in: normalized } },
        select: { ...PLAYER_SELECT, nameNormalized: true },
      }),
      this.prisma.playerAlias.findMany({
        where: { aliasNormalized: { in: normalized } },
        select: { aliasNormalized: true, player: { select: PLAYER_SELECT } },
      }),
    ]);

    // Grouped rather than keyed, because two different players can normalise
    // to the same string. That collision is the whole reason step 4 of the
    // client's rules exists, so it must survive into the result.
    const exactByName = new Map<string, PlayerRow[]>();
    for (const row of exactRows) {
      const bucket = exactByName.get(row.nameNormalized) ?? [];
      bucket.push(row);
      exactByName.set(row.nameNormalized, bucket);
    }

    const aliasByName = new Map<string, PlayerRow>();
    for (const row of aliasRows) {
      aliasByName.set(row.aliasNormalized, row.player);
    }

    const unresolved = normalized.filter(
      (name) => !exactByName.has(name) && !aliasByName.has(name),
    );

    const fuzzyByName = new Map<string, FuzzyRow[]>();
    for (const name of unresolved) {
      fuzzyByName.set(name, await this.fuzzyCandidates(name));
    }

    return inputs.map((input) => {
      const name = normalizedByInput.get(input) ?? '';
      if (!name) return this.notFound(input, name);

      const exact = exactByName.get(name);
      if (exact?.length === 1) {
        return this.matched(input, name, exact[0].id, NameMatchMethod.exact, 1);
      }
      if (exact && exact.length > 1) {
        // Never auto-matched, however confident the string looks.
        return {
          input,
          normalized: name,
          status: NameMatchStatus.needsReview,
          method: null,
          confidence: null,
          playerId: null,
          candidates: exact.map((row) => this.toCandidate(row, 1)),
        };
      }

      const alias = aliasByName.get(name);
      if (alias) {
        return this.matched(input, name, alias.id, NameMatchMethod.alias, 1);
      }

      const candidates = fuzzyByName.get(name) ?? [];
      if (candidates.length === 0) return this.notFound(input, name);

      const [best, second] = candidates;
      // A clear winner only counts as clear when nothing else is close to it.
      const isClear =
        best.confidence >= AUTO_ACCEPT &&
        (!second || second.confidence < AUTO_ACCEPT);

      if (isClear) {
        return this.matched(
          input,
          name,
          best.id,
          NameMatchMethod.fuzzy,
          best.confidence,
        );
      }

      return {
        input,
        normalized: name,
        status: NameMatchStatus.needsReview,
        method: null,
        confidence: null,
        playerId: null,
        candidates: candidates.map((row) => ({
          id: row.id,
          name: row.name,
          position: row.position,
          draftYear: row.draftYear,
          nbaTeam: row.nbaTeam,
          confidence: row.confidence,
        })),
      };
    });
  }

  /**
   * Records what a commissioner decided about a name the matcher could not
   * place, so the next import places it without asking.
   *
   * The alias is global, like the player it points at. That is what makes it
   * worth storing, and also why the account that created it is kept.
   */
  /**
   * Creates a player the NBA feed has never heard of, from a name alone.
   *
   * A dynasty league holds people the API does not: a two-way signing it has
   * not caught up with, an overseas prospect, a name spelled a way no alias
   * covers. The import page offers this rather than making the commissioner
   * delete the row, so the roster he actually has can be entered.
   *
   * There is no `bdlPlayerId`, which is what marks him as league-only. If the
   * feed later carries him, the sync matches on the normalised name and fills
   * the rest in.
   */
  async createFromName(input: string) {
    const name = input.trim().replace(/\s+/g, ' ');
    const nameNormalized = normalizePlayerName(name);
    if (!name || !nameNormalized) {
      throw new AppError(HttpStatus.BAD_REQUEST, 'That name is empty.');
    }

    // One name can normalise to the same string as a real player, and that is
    // exactly the case the commissioner should resolve by picking him instead
    // of creating a second row for the same person.
    const clash = await this.prisma.player.findFirst({
      where: { nameNormalized },
      select: { id: true, name: true },
    });
    if (clash) {
      throw new AppError(
        HttpStatus.CONFLICT,
        `${clash.name} is already in the player pool. Pick him instead of creating a new player.`,
      );
    }

    const parts = name.split(' ');
    const firstName = parts[0];
    // Everything after the first word, so "Shai Gilgeous-Alexander" and
    // "Juan Carlos Navarro" both keep their whole surname.
    const lastName = parts.slice(1).join(' ') || parts[0];

    return this.prisma.player.create({
      data: { firstName, lastName, name, nameNormalized },
      select: { id: true, name: true, nameNormalized: true },
    });
  }

  async rememberAlias(playerId: number, input: string, createdById?: number) {
    const aliasNormalized = normalizePlayerName(input);
    if (!aliasNormalized) {
      throw new AppError(HttpStatus.BAD_REQUEST, 'That name is empty.');
    }

    const player = await this.prisma.player.findUnique({
      where: { id: playerId },
      select: { id: true, name: true, nameNormalized: true },
    });
    if (!player) {
      throw new AppError(HttpStatus.NOT_FOUND, 'Player not found');
    }

    // The player's own name already matches on its own; storing it as an alias
    // would be a row that can never be read.
    if (player.nameNormalized === aliasNormalized) return player;

    const existing = await this.prisma.playerAlias.findUnique({
      where: { aliasNormalized },
      select: { playerId: true, player: { select: { name: true } } },
    });

    if (existing && existing.playerId !== playerId) {
      throw new AppError(
        HttpStatus.CONFLICT,
        `"${input}" already points at ${existing.player.name}. Remove that alias before pointing it somewhere else.`,
      );
    }

    if (!existing) {
      await this.prisma.playerAlias.create({
        data: { playerId, alias: input, aliasNormalized, createdById },
      });
    }

    return player;
  }

  /**
   * The preview's own search box, for when the commissioner knows who the row
   * meant and the matcher did not. Exact and prefix hits come first; a
   * trigram pass catches the rest.
   */
  async search(query: string, limit = 10) {
    const normalized = normalizePlayerName(query);
    if (!normalized) return [];

    const rows = await this.prisma.$queryRaw<FuzzyRow[]>`
      SELECT p."id",
             p."name",
             p."position",
             p."draftYear",
             t."abbreviation" AS "nbaTeam",
             GREATEST(
               similarity(p."nameNormalized", ${normalized}),
               CASE WHEN p."nameNormalized" LIKE ${normalized + '%'} THEN 0.95 ELSE 0 END
             ) AS "confidence"
      FROM "Player" p
      LEFT JOIN "NbaTeam" t ON t."id" = p."nbaTeamId"
      WHERE p."nameNormalized" % ${normalized}
         OR p."nameNormalized" LIKE ${'%' + normalized + '%'}
      ORDER BY "confidence" DESC, p."name" ASC
      LIMIT ${limit}
    `;

    return rows;
  }

  async findOne(playerId: number) {
    const player = await this.prisma.player.findUnique({
      where: { id: playerId },
      include: {
        nbaTeam: true,
        aliases: { select: { id: true, alias: true } },
      },
    });
    if (!player) {
      throw new AppError(HttpStatus.NOT_FOUND, 'Player not found');
    }
    return player;
  }

  /**
   * Loads birthdates from the Super Admin's two-column file.
   *
   * balldontlie does not carry a birthdate, so this is the only way one ever
   * reaches a player row. It is global, not per league, and the client asked
   * for it to run once for the whole platform and then again for each rookie
   * class — so it is written to be re-run safely: a name already carrying the
   * same date is reported as unchanged rather than written again.
   *
   * `dryRun` reads the file and reports exactly what would happen without
   * touching a row.
   */
  async importBirthdates(text: string, dryRun: boolean) {
    const file = readBirthdateFile(text);
    if (file.fileIssues.length > 0) {
      throw new AppError(HttpStatus.BAD_REQUEST, file.fileIssues.join(' '));
    }

    const problems: BirthdateProblem[] = [];
    const readable: BirthdateRow[] = [];

    for (const row of file.rows) {
      if (row.issue || (!row.birthdate && row.experience === null)) {
        problems.push({
          lineNumber: row.lineNumber,
          player: row.player,
          birthdate: row.rawBirthdate,
          status: 'invalid',
          message: row.issue ?? 'The row could not be read.',
          candidates: [],
        });
        continue;
      }
      readable.push(row);
    }

    const matches = await this.matchNames(readable.map((row) => row.player));

    // playerId -> the first row that claimed it, so a second row naming the
    // same player with a different date can be reported instead of one
    // silently overwriting the other.
    const claimed = new Map<number, BirthdateRow>();
    const resolved: { row: BirthdateRow; playerId: number }[] = [];

    readable.forEach((row, index) => {
      const match = matches[index];

      if (match.status === NameMatchStatus.notFound) {
        problems.push({
          lineNumber: row.lineNumber,
          player: row.player,
          birthdate: row.rawBirthdate,
          status: NameMatchStatus.notFound,
          message: `No player matches "${row.player}".`,
          candidates: [],
        });
        return;
      }
      if (match.status === NameMatchStatus.needsReview || !match.playerId) {
        problems.push({
          lineNumber: row.lineNumber,
          player: row.player,
          birthdate: row.rawBirthdate,
          status: NameMatchStatus.needsReview,
          message: `More than one player could be "${row.player}".`,
          candidates: match.candidates,
        });
        return;
      }

      const first = claimed.get(match.playerId);
      if (first) {
        if (first.birthdate?.getTime() !== row.birthdate?.getTime()) {
          problems.push({
            lineNumber: row.lineNumber,
            player: row.player,
            birthdate: row.rawBirthdate,
            status: 'conflict',
            message: `Line ${first.lineNumber} gives the same player a different birthdate (${first.rawBirthdate}).`,
            candidates: [],
          });
        } else if (first.experience !== row.experience) {
          problems.push({
            lineNumber: row.lineNumber,
            player: row.player,
            birthdate: row.rawBirthdate,
            status: 'conflict',
            message: `Line ${first.lineNumber} gives the same player different experience (${first.rawExperience || 'blank'}).`,
            candidates: [],
          });
        }
        // A repeat of the same figures is harmless, and is already queued.
        return;
      }

      claimed.set(match.playerId, row);
      resolved.push({ row, playerId: match.playerId });
    });

    const existing = await this.prisma.player.findMany({
      where: { id: { in: resolved.map((item) => item.playerId) } },
      select: { id: true, birthdate: true, yearsOfService: true },
    });
    const storedById = new Map(existing.map((player) => [player.id, player]));

    // A blank cell leaves what is stored alone. Only a figure that is both
    // given and different counts as a change, so re-importing the same file
    // reports nothing to do.
    const changes = resolved.filter(({ row, playerId }) => {
      const stored = storedById.get(playerId);
      const dateChanged =
        row.birthdate !== null &&
        stored?.birthdate?.getTime() !== row.birthdate.getTime();
      const yearsChanged =
        row.experience !== null && stored?.yearsOfService !== row.experience;
      return dateChanged || yearsChanged;
    });

    if (!dryRun && changes.length > 0) {
      const dates = changes.filter(({ row }) => row.birthdate !== null);
      if (dates.length > 0) {
        await this.writeBirthdates(
          dates.map(({ row, playerId }) => ({
            playerId,
            birthdate: row.birthdate as Date,
          })),
        );
      }

      const years = changes.filter(({ row }) => row.experience !== null);
      if (years.length > 0) {
        await this.writeExperience(
          years.map(({ row, playerId }) => ({
            playerId,
            yearsOfService: row.experience as number,
          })),
        );
      }
    }

    return {
      dryRun,
      rowCount: file.rows.length,
      applied: dryRun ? 0 : changes.length,
      wouldChange: changes.length,
      unchanged: resolved.length - changes.length,
      needsReview: problems.filter(
        (problem) => problem.status === NameMatchStatus.needsReview,
      ).length,
      notFound: problems.filter(
        (problem) => problem.status === NameMatchStatus.notFound,
      ).length,
      invalid: problems.filter((problem) => problem.status === 'invalid')
        .length,
      conflicts: problems.filter((problem) => problem.status === 'conflict')
        .length,
      ignoredColumns: file.ignoredColumns,
      // Only the rows that need a human. A matched row has nothing to say, and
      // five hundred of them would bury the handful that do.
      problems: problems.sort((a, b) => a.lineNumber - b.lineNumber),
    };
  }

  /**
   * One statement per chunk rather than one per player: a few hundred
   * round trips would outlast an interactive transaction, and this is already
   * atomic without one.
   */
  /**
   * Years of service, entered by hand.
   *
   * The estimated flag is cleared with it: a figure a Super Admin typed is
   * the answer, and the nightly derivation from played seasons must never
   * overwrite it afterwards.
   */
  private async writeExperience(
    updates: { playerId: number; yearsOfService: number }[],
  ) {
    for (let i = 0; i < updates.length; i += BIRTHDATE_CHUNK) {
      const chunk = updates.slice(i, i + BIRTHDATE_CHUNK);
      const values = Prisma.join(
        chunk.map(
          (update) =>
            Prisma.sql`(${update.playerId}::int, ${update.yearsOfService}::int)`,
        ),
      );

      await this.prisma.$executeRaw`
        UPDATE "Player" AS p
        SET "yearsOfService" = v."yearsOfService",
            "yearsOfServiceEstimated" = false,
            "yearsOfServiceOverride" = true
        FROM (VALUES ${values}) AS v("id", "yearsOfService")
        WHERE p."id" = v."id"
      `;
    }
  }

  private async writeBirthdates(
    updates: { playerId: number; birthdate: Date }[],
  ) {
    for (let i = 0; i < updates.length; i += BIRTHDATE_CHUNK) {
      const chunk = updates.slice(i, i + BIRTHDATE_CHUNK);
      const values = Prisma.join(
        chunk.map(
          (update) =>
            Prisma.sql`(${update.playerId}::int, ${update.birthdate}::date)`,
        ),
      );

      await this.prisma.$executeRaw`
        UPDATE "Player" AS p
        SET "birthdate" = v."birthdate"
        FROM (VALUES ${values}) AS v("id", "birthdate")
        WHERE p."id" = v."id"
      `;
    }
  }

  private async fuzzyCandidates(normalized: string) {
    return this.prisma.$queryRaw<FuzzyRow[]>`
      SELECT p."id",
             p."name",
             p."position",
             p."draftYear",
             t."abbreviation" AS "nbaTeam",
             similarity(p."nameNormalized", ${normalized}) AS "confidence"
      FROM "Player" p
      LEFT JOIN "NbaTeam" t ON t."id" = p."nbaTeamId"
      WHERE p."nameNormalized" % ${normalized}
      ORDER BY "confidence" DESC, p."name" ASC
      LIMIT ${CANDIDATE_LIMIT}
    `;
  }

  private toCandidate(row: PlayerRow, confidence: number): PlayerCandidate {
    return {
      id: row.id,
      name: row.name,
      position: row.position,
      draftYear: row.draftYear,
      nbaTeam: row.nbaTeam?.abbreviation ?? null,
      confidence,
    };
  }

  private matched(
    input: string,
    normalized: string,
    playerId: number,
    method: NameMatch['method'],
    confidence: number,
  ): NameMatch {
    return {
      input,
      normalized,
      status: NameMatchStatus.matched,
      method,
      confidence,
      playerId,
      candidates: [],
    };
  }

  private notFound(input: string, normalized: string): NameMatch {
    return {
      input,
      normalized,
      status: NameMatchStatus.notFound,
      method: null,
      confidence: null,
      playerId: null,
      candidates: [],
    };
  }
}
