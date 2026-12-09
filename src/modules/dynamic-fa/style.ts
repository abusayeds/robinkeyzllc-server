import { HttpStatus } from '@nestjs/common';
import {
  DfaOfferStatus,
  FreeAgencyOfferStatus,
  FreeAgencyStyle,
} from '@prisma/client';
import { AppError } from '../../common/errors/appError';
import { PrismaService } from '../../prisma/prisma.service';
import { parseSeasonLabel } from '../../utils/season';
import { ruleDatesFor } from '../league/rule-dates';
import { etMidnight } from './dfa-context.service';

export async function freeAgencyStyleOf(
  prisma: PrismaService,
  leagueId: number,
) {
  const s = await prisma.leagueSettings.findUnique({
    where: { leagueId },
    select: { freeAgencyStyle: true },
  });
  return s?.freeAgencyStyle ?? FreeAgencyStyle.dynamic;
}

/**
 * The auction-style routes (open offers the commissioner accepts or declines,
 * the owner-entered rank) don't exist in a Dynamic Free Agency league: there
 * the player agent decides and nobody sees another team's live offers (§15).
 */
export async function assertAuctionStyle(
  prisma: PrismaService,
  leagueId: number,
) {
  if ((await freeAgencyStyleOf(prisma, leagueId)) === FreeAgencyStyle.dynamic) {
    throw new AppError(
      HttpStatus.BAD_REQUEST,
      'This league runs Dynamic Free Agency: offers go to the player agent from the free agency page.',
    );
  }
}

/** Old extension route: in a dynamic league extensions go to the player agent. */
export async function assertNoDynamicExtensions(
  prisma: PrismaService,
  leagueId: number,
) {
  if ((await freeAgencyStyleOf(prisma, leagueId)) === FreeAgencyStyle.dynamic) {
    throw new AppError(
      HttpStatus.BAD_REQUEST,
      'This league runs Dynamic Free Agency: extension offers go to the player agent from the Extensions screen.',
    );
  }
}

const HOUR_MS = 3_600_000;

/**
 * Client answer 6: a league can switch auction ↔ Dynamic any time before the
 * moratorium; it is locked from the moratorium until the new league year
 * (Apr 19). Anything pending blocks the switch; nothing is cancelled.
 */
export async function styleSwitchState(
  prisma: PrismaService,
  leagueId: number,
  now = new Date(),
) {
  const league = await prisma.league.findFirst({
    where: { id: leagueId },
    select: {
      season: true,
      settings: { select: { moratoriumHours: true, freeAgencyStyle: true } },
    },
  });
  const seasonStartYear =
    parseSeasonLabel(league?.season ?? '') ?? now.getUTCFullYear();
  const [dates, next] = await Promise.all([
    ruleDatesFor(prisma, leagueId, seasonStartYear),
    ruleDatesFor(prisma, leagueId, seasonStartYear + 1),
  ]);
  const openAt = etMidnight(dates.freeAgencyStart.start);
  const lockFrom = new Date(
    openAt.getTime() - (league?.settings?.moratoriumHours ?? 72) * HOUR_MS,
  );
  const lockUntil = etMidnight(next.leagueYearStart.start);
  const locked = now >= lockFrom && now < lockUntil;

  // What has to be finished first, in plain words.
  const pending: string[] = [];
  const [faOffers, dfaOffers, groups] = await Promise.all([
    prisma.freeAgencyOffer.count({
      where: {
        leagueId,
        status: {
          in: [
            FreeAgencyOfferStatus.pending,
            FreeAgencyOfferStatus.awaitingMatch,
          ],
        },
      },
    }),
    prisma.dfaOffer.groupBy({
      by: ['status'],
      where: {
        leagueId,
        status: {
          in: [
            DfaOfferStatus.sent,
            DfaOfferStatus.countered,
            DfaOfferStatus.final,
            DfaOfferStatus.agreed,
            DfaOfferStatus.matchWindow,
            DfaOfferStatus.awaitingApproval,
          ],
        },
      },
      _count: { _all: true },
    }),
    prisma.dfaOfferGroup.count({
      where: { leagueId, pendingOfferId: { not: null } },
    }),
  ]);
  if (faOffers)
    pending.push(
      `${faOffers} auction offer${faOffers === 1 ? '' : 's'} still pending or awaiting a match`,
    );
  const label: Partial<Record<DfaOfferStatus, string>> = {
    sent: 'offer waiting for the agent’s reply',
    countered: 'countered offer still open',
    final: 'final offer waiting for a decision',
    agreed: 'agreed deal waiting to be confirmed',
    matchWindow: 'offer sheet in its match window',
    awaitingApproval: 'sign-and-trade waiting for approval',
  };
  for (const g of dfaOffers) {
    const n = g._count._all;
    pending.push(n + ' × ' + label[g.status]);
  }
  if (groups)
    pending.push(
      `${groups} priority group${groups === 1 ? '' : 's'} waiting for a team’s answer`,
    );

  return {
    style: league?.settings?.freeAgencyStyle ?? FreeAgencyStyle.dynamic,
    canSwitch: !locked && pending.length === 0,
    locked,
    lockFrom,
    lockUntil,
    pending,
  };
}

export async function assertStyleSwitchAllowed(
  prisma: PrismaService,
  leagueId: number,
  now = new Date(),
) {
  const s = await styleSwitchState(prisma, leagueId, now);
  const fmt = (d: Date) =>
    d.toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      timeZone: 'America/New_York',
    });
  if (s.locked) {
    throw new AppError(
      HttpStatus.BAD_REQUEST,
      `Free agency style is locked from the moratorium until ${fmt(s.lockUntil)}.`,
    );
  }
  if (s.pending.length) {
    throw new AppError(
      HttpStatus.BAD_REQUEST,
      `Finish these first: ${s.pending.join('; ')}.`,
    );
  }
}
