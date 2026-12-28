import { HttpStatus, Injectable } from '@nestjs/common';
import { ContractSource, NewsItemType } from '@prisma/client';
import { AppError } from '../../common/errors/appError';
import { PrismaService } from '../../prisma/prisma.service';
import { seasonLabel } from '../../utils/season';

/**
 * V8 item 14 — the player card's Bio tab: his details, and everything he did
 * in this league (moves and league news about him), newest first. Injury
 * reports are left out.
 */

export type BioItem = {
  date: string;
  kind: 'transaction' | 'news';
  tag: string;
  text: string;
};

type NewsTeam = {
  name: string;
  players?: { name: string }[];
  picks?: { label: string }[];
};

const POSITION: Record<string, string> = {
  G: 'Guard',
  F: 'Forward',
  C: 'Center',
  PG: 'Point Guard',
  SG: 'Shooting Guard',
  SF: 'Small Forward',
  PF: 'Power Forward',
};

/** "G-F" → "Guard-Forward". Anything unknown is shown as given. */
export function positionName(position: string | null): string | null {
  if (!position) return null;
  return position
    .split('-')
    .map((part) => POSITION[part.trim()] ?? part.trim())
    .join('-');
}

function ageFrom(birthdate: Date, today = new Date()): number {
  let age = today.getUTCFullYear() - birthdate.getUTCFullYear();
  const month = today.getUTCMonth() - birthdate.getUTCMonth();
  if (month < 0 || (month === 0 && today.getUTCDate() < birthdate.getUTCDate()))
    age -= 1;
  return age;
}

const usd = (value: number) => `$${Math.round(value).toLocaleString('en-US')}`;

/** "Kevin Huerter and a 2028 2nd round pick", from one side of a trade. */
function listOf(team: NewsTeam): string {
  const items = [
    ...(team.players ?? []).map((player) => player.name),
    ...(team.picks ?? []).map(
      (pick) =>
        `a ${pick.label.replace(/ Pick$/, ' pick').replace('Round', 'round')}`,
    ),
  ];
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/** A trade in his words: who got him, from whom, for what. */
export function tradeText(teams: NewsTeam[], name: string): string | null {
  const to = teams.find((team) =>
    (team.players ?? []).some((player) => player.name === name),
  );
  if (!to) return null;
  const others = teams.filter((team) => team !== to);
  if (others.length === 0) return `Traded to ${to.name}`;
  const from = others.map((team) => team.name).join(' and ');
  const back = others.map(listOf).filter(Boolean).join('; ');
  return `Traded to ${to.name} from ${from}${back ? ` for ${back}` : ''}`;
}

/** "Julian Cross: …", "Courtside Daily: …" — a reporter's line. */
const INSIDER = /^(Julian Cross|Courtside Daily):/;

const TAG: Partial<Record<NewsItemType, string>> = {
  trade: 'Trade',
  signing: 'Signed',
  extension: 'Extension',
  waiver: 'Waived',
  claim: 'Claimed',
  offerSheet: 'Offer sheet',
  draftPick: 'Drafted',
};

@Injectable()
export class PlayerBioService {
  constructor(private readonly prisma: PrismaService) {}

  async bio(leagueId: number, playerId: number) {
    const player = await this.prisma.player.findUnique({
      where: { id: playerId },
      select: {
        name: true,
        lastName: true,
        position: true,
        height: true,
        weight: true,
        college: true,
        country: true,
        draftYear: true,
        draftRound: true,
        draftNumber: true,
        birthdate: true,
        yearsOfService: true,
        nbaTeam: { select: { city: true, name: true } },
      },
    });
    if (!player) throw new AppError(HttpStatus.NOT_FOUND, 'Player not found');

    // Player details: each one only when it is known.
    const draft =
      player.draftYear === null
        ? null
        : [
            String(player.draftYear),
            [
              player.draftRound !== null ? `Rd ${player.draftRound}` : null,
              player.draftNumber !== null ? `Pick ${player.draftNumber}` : null,
            ]
              .filter(Boolean)
              .join(', '),
          ]
            .filter(Boolean)
            .join(' · ');
    const details = [
      { label: 'Position', value: positionName(player.position) },
      { label: 'NBA team', value: player.nbaTeam?.city ?? null },
      { label: 'Height', value: player.height },
      {
        label: 'Weight',
        value: player.weight ? `${player.weight} lbs` : null,
      },
      {
        label: 'Born',
        value: player.birthdate
          ? `${player.birthdate.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })} · Age ${ageFrom(player.birthdate)}`
          : null,
      },
      { label: 'College', value: player.college },
      { label: 'Draft', value: draft },
      {
        label: 'Experience',
        value:
          player.yearsOfService !== null
            ? `${player.yearsOfService} year${player.yearsOfService === 1 ? '' : 's'}`
            : null,
      },
      { label: 'Country', value: player.country },
    ].filter(
      (row): row is { label: string; value: string } =>
        typeof row.value === 'string' && row.value.trim() !== '',
    );

    const leaguePlayer = await this.prisma.leaguePlayer.findFirst({
      where: { leagueId, playerId },
      select: { id: true },
    });

    const items: BioItem[] = [];
    // The team that traded him away first: where he was before any trade.
    // The news is newest first, so the last one written is the oldest.
    let firstTradedFrom: string | null = null;

    // Moves and league news about him, from the league's own news feed.
    const news = await this.prisma.leagueNewsItem.findMany({
      where: { leagueId },
      orderBy: { createdAt: 'desc' },
      select: {
        type: true,
        sourceType: true,
        autoHeadline: true,
        customHeadline: true,
        payload: true,
        createdAt: true,
      },
    });
    for (const row of news) {
      const payload = (row.payload ?? {}) as {
        teams?: NewsTeam[];
        summary?: string | null;
      };
      const teams = payload.teams ?? [];
      const headline = row.customHeadline ?? row.autoHeadline;
      const named = teams.some((team) =>
        (team.players ?? []).some((one) => one.name === player.name),
      );
      const date = row.createdAt.toISOString();

      if (row.sourceType === 'playerOption' && named) {
        items.push({
          date,
          kind: 'transaction',
          tag: 'Option',
          text: payload.summary ?? headline,
        });
        continue;
      }
      const tag = TAG[row.type];
      if (tag && named) {
        const team = teams.find((one) =>
          (one.players ?? []).some((p) => p.name === player.name),
        );
        let text = headline;
        if (row.type === NewsItemType.trade) {
          text = tradeText(teams, player.name) ?? headline;
          const others = teams.filter((one) => one !== team);
          if (others.length === 1) firstTradedFrom = others[0].name;
        } else if (
          row.type === NewsItemType.signing &&
          team &&
          payload.summary &&
          // An insider's sentence ("Julian Cross: …") is a report, not terms.
          !INSIDER.test(payload.summary)
        ) {
          text = `Signed with ${team.name}: ${payload.summary.replace(/\.$/, '')}`;
        }
        // One move is sometimes posted twice (the agent's report and the
        // signing itself): keep one per kind per day.
        const day = date.slice(0, 10);
        const twin = items.find(
          (item) => item.tag === tag && item.date.slice(0, 10) === day,
        );
        if (twin) {
          // The terms read better than the headline; keep those.
          if (!twin.text.includes(':') && text.includes(':')) twin.text = text;
          continue;
        }
        items.push({ date, kind: 'transaction', tag, text });
        continue;
      }
      // League news that names him (insider reports); never injuries.
      if (
        (row.type === NewsItemType.leak || row.type === NewsItemType.market) &&
        headline.includes(player.name) &&
        !/injur/i.test(headline)
      ) {
        items.push({ date, kind: 'news', tag: 'News', text: headline });
      }
    }

    if (leaguePlayer) {
      // On a team when the league was imported (or seeded by the startup draft).
      const first = await this.prisma.contract.findFirst({
        where: {
          leaguePlayerId: leaguePlayer.id,
          source: { in: [ContractSource.import, ContractSource.startupSeed] },
        },
        orderBy: { id: 'asc' },
        select: {
          source: true,
          createdAt: true,
          endSeasonStartYear: true,
          team: { select: { name: true } },
          years: {
            orderBy: { seasonStartYear: 'asc' },
            take: 1,
            select: { salary: true },
          },
        },
      });
      if (first?.team) {
        const salary = first.years[0]?.salary;
        items.push({
          date: first.createdAt.toISOString(),
          kind: 'transaction',
          tag: 'Signed',
          // A contract moves with him in a trade, so its team is today's.
          text: `On ${firstTradedFrom ?? first.team.name} at ${first.source === ContractSource.import ? 'league import' : 'the startup draft'}${salary !== undefined ? `: ${usd(salary)} through ${seasonLabel(first.endSeasonStartYear)}` : ''}`,
        });
      }

      // On the trade block now.
      const listing = await this.prisma.tradeBlockEntry.findUnique({
        where: { leaguePlayerId: leaguePlayer.id },
        select: { createdAt: true, team: { select: { name: true } } },
      });
      if (listing) {
        items.push({
          date: listing.createdAt.toISOString(),
          kind: 'news',
          tag: 'News',
          text: `${listing.team.name} put ${player.lastName} on the trade block`,
        });
      }
    }

    items.sort((a, b) => b.date.localeCompare(a.date));
    return { details, items };
  }
}
