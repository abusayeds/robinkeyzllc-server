import { HttpStatus, Injectable } from '@nestjs/common';
import { AppError } from '../../common/errors/appError';
import { PrismaService } from '../../prisma/prisma.service';
import { parseSeasonLabel } from '../../utils/season';
import { playerDeal } from '../../utils/deal';
import { PlayerStatsService } from '../nba/player-stats.service';
import { leagueYearsOfService, serviceYearsFor } from '../league/service-years';

/**
 * Everything one player card shows, in one read.
 *
 * League-scoped although the player is global, because half of the card is the
 * league's own: his contract, his bird years, the team that holds him. The
 * other half — bio, season averages, career table, game log — is the same for
 * every league and comes off the shared tables.
 *
 * Replaces the card's own invented data. It used to build a game log and a
 * career history from a hash of the player id, which meant three screens drew
 * five fictional games and five fictional seasons for every player.
 */

/** Only ever shown, so it is worked out here rather than stored anywhere. */
function ageFrom(birthdate: Date | null): number | null {
  if (!birthdate) return null;

  const today = new Date();
  let age = today.getUTCFullYear() - birthdate.getUTCFullYear();

  const monthDiff = today.getUTCMonth() - birthdate.getUTCMonth();
  const beforeBirthday =
    monthDiff < 0 ||
    (monthDiff === 0 && today.getUTCDate() < birthdate.getUTCDate());
  if (beforeBirthday) age -= 1;

  return age;
}

/**
 * "2021 Rd 1 Pk 14", or null when nothing is known.
 *
 * balldontlie leaves all three blank for an undrafted player, and leaves the
 * round and the pick blank for some international ones, so each part is only
 * added when it is there. A player with a draft year and nothing else reads
 * "2021" rather than "2021 Rd null".
 */
function draftInfo(player: {
  draftYear: number | null;
  draftRound: number | null;
  draftNumber: number | null;
}): string | null {
  if (player.draftYear === null) return null;

  const parts = [String(player.draftYear)];
  if (player.draftRound !== null) parts.push(`Rd ${player.draftRound}`);
  if (player.draftNumber !== null) parts.push(`Pk ${player.draftNumber}`);

  return parts.join(' ');
}

@Injectable()
export class PlayerProfileService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly stats: PlayerStatsService,
  ) {}

  async profile(leagueId: number, playerId: number) {
    const league = await this.prisma.league.findFirst({
      where: { id: leagueId, isDeleted: false },
      select: { season: true },
    });
    if (!league) {
      throw new AppError(HttpStatus.NOT_FOUND, 'League not found');
    }

    const seasonStartYear =
      parseSeasonLabel(league.season) ?? new Date().getUTCFullYear();

    const player = await this.prisma.player.findUnique({
      where: { id: playerId },
      select: {
        id: true,
        name: true,
        firstName: true,
        lastName: true,
        position: true,
        height: true,
        weight: true,
        college: true,
        country: true,
        birthdate: true,
        headshot: true,
        draftYear: true,
        draftRound: true,
        draftNumber: true,
        yearsOfService: true,
        yearsOfServiceEstimated: true,
        yearsOfServiceOverride: true,
        isActive: true,
        nbaTeam: { select: { abbreviation: true, fullName: true } },
        injury: {
          select: { status: true, description: true, returnDate: true },
        },
      },
    });
    if (!player) {
      throw new AppError(HttpStatus.NOT_FOUND, 'Player not found');
    }

    // Null for a player this league has never held — a draft board asks about
    // the whole pool, so that is the normal case rather than an error.
    const membership = await this.prisma.leaguePlayer.findUnique({
      where: { leagueId_playerId: { leagueId, playerId } },
      select: {
        id: true,
        status: true,
        slotType: true,
        birdYears: true,
        team: { select: { id: true, name: true, abbr: true, logo: true } },
        contracts: {
          where: { isActive: true },
          select: {
            id: true,
            contractType: true,
            signedVia: true,
            source: true,
            signedSeasonStartYear: true,
            startSeasonStartYear: true,
            endSeasonStartYear: true,
            rfaOnExpiry: true,
            years: {
              select: {
                seasonStartYear: true,
                salary: true,
                capHit: true,
                optionType: true,
                guaranteeType: true,
                guaranteedAmount: true,
              },
              orderBy: { seasonStartYear: 'asc' },
            },
          },
        },
      },
    });

    // The headline averages come from the feed's own season row, not from
    // totalling the game lines in this database: those only cover the nights
    // this deployment has pulled, so a player with two stored games averaged
    // out over two games.
    const [career, gameLog, published] = await Promise.all([
      this.stats.career(playerId),
      this.stats.gameLog(playerId),
      this.stats.seasonAverages([playerId], seasonStartYear),
    ]);

    // V7 item 15: his current deal with any extension added after it.
    const contract = playerDeal(membership?.contracts ?? []);

    return {
      seasonStartYear,
      player: {
        id: player.id,
        name: player.name,
        firstName: player.firstName,
        lastName: player.lastName,
        position: player.position,
        nbaTeam: player.nbaTeam?.abbreviation ?? null,
        nbaTeamName: player.nbaTeam?.fullName ?? null,
        height: player.height,
        weight: player.weight,
        college: player.college,
        country: player.country,
        // A birthdate is the better answer and wins: it stays right as the
        // season runs on, where the feed's figure is his age at the time the
        // season's row was published. Until one is imported, the feed's is
        // what keeps the card from showing a dash.
        age:
          ageFrom(player.birthdate) ??
          published.get(playerId)?.age ??
          career.find((row) => row.age !== null)?.age ??
          null,
        experience: leagueYearsOfService(
          player,
          await serviceYearsFor(this.prisma, leagueId),
        ),
        experienceIsEstimated: player.yearsOfServiceEstimated,
        draftInfo: draftInfo(player),
        headshot: player.headshot,
        isActive: player.isActive,
      },
      injury: player.injury,
      league: membership
        ? {
            leaguePlayerId: membership.id,
            status: membership.status,
            slotType: membership.slotType,
            birdYears: membership.birdYears,
            team: membership.team,
          }
        : null,
      contract: contract
        ? {
            id: contract.id,
            type: contract.contractType,
            signedVia: contract.signedVia,
            source: contract.source,
            signedSeasonStartYear: contract.signedSeasonStartYear,
            startSeasonStartYear: contract.startSeasonStartYear,
            endSeasonStartYear: contract.endSeasonStartYear,
            years:
              contract.endSeasonStartYear - contract.startSeasonStartYear + 1,
            // Counted from this league's season, not from the first year of
            // the deal: what an owner wants to know is how long he is held
            // for from here.
            yearsRemaining: Math.max(
              0,
              contract.endSeasonStartYear - seasonStartYear + 1,
            ),
            rfaOnExpiry: contract.rfaOnExpiry,
            seasons: contract.years,
          }
        : null,
      // The league's own season, as the feed publishes it. The career table
      // is the fallback for a season the feed has no row for — a backfilled
      // past season, or a league running ahead of the real calendar.
      seasonAverages:
        published.get(playerId) ??
        career.find((row) => row.season === seasonStartYear) ??
        career[0] ??
        null,
      career,
      gameLog,
    };
  }
}
