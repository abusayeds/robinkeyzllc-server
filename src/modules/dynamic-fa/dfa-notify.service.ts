import { Injectable } from '@nestjs/common';
import { LeagueRole, NotificationType, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';

type Db = Prisma.TransactionClient | PrismaService;

/**
 * Spec §14: every free agency notification is push + in-app, never email.
 * The in-app row is written here; the push job sends it from the outbox.
 * A player's updates go only to owners with a live offer for him.
 */
@Injectable()
export class DfaNotifyService {
  constructor(private readonly prisma: PrismaService) {}

  async ownersOf(teamIds: number[], db: Db = this.prisma) {
    if (teamIds.length === 0) return [];
    const rows = await db.teamMember.findMany({
      where: { teamId: { in: teamIds } },
      select: { userId: true, teamId: true },
    });
    return rows;
  }

  async teams(
    leagueId: number,
    teamIds: number[],
    title: string,
    detail: string,
    link: string | null = '/league/free-agency?tab=my-offers',
    db: Db = this.prisma,
  ) {
    const owners = await this.ownersOf([...new Set(teamIds)], db);
    const users = [...new Set(owners.map((o) => o.userId))];
    if (users.length === 0) return;
    await db.notification.createMany({
      data: users.map((userId) => ({
        userId,
        leagueId,
        type: NotificationType.freeAgency,
        title,
        detail,
        link,
      })),
    });
  }

  /**
   * Every member of the league (deadline reminders, pause, temperature).
   * V6: league news, so it pushes but stays out of the notifications panel.
   */
  async league(
    leagueId: number,
    title: string,
    detail: string,
    link: string | null = '/league/free-agency',
    db: Db = this.prisma,
  ) {
    const members = await db.leagueMember.findMany({
      where: { leagueId },
      select: { userId: true },
    });
    if (members.length === 0) return;
    await db.notification.createMany({
      data: members.map((m) => ({
        userId: m.userId,
        leagueId,
        type: NotificationType.freeAgency,
        title,
        detail,
        link,
        newsOnly: true,
      })),
    });
  }

  async commissioners(
    leagueId: number,
    title: string,
    detail: string,
    link: string | null = '/league/free-agency',
    db: Db = this.prisma,
  ) {
    const rows = await db.leagueMember.findMany({
      where: {
        leagueId,
        role: { in: [LeagueRole.commissioner, LeagueRole.coCommissioner] },
      },
      select: { userId: true },
    });
    if (rows.length === 0) return;
    await db.notification.createMany({
      data: rows.map((m) => ({
        userId: m.userId,
        leagueId,
        type: NotificationType.freeAgency,
        title,
        detail,
        link,
      })),
    });
  }

  /** Sends a notice once per league and key (reminders, one-time posts). */
  async once(leagueId: number, key: string, send: () => Promise<void>) {
    const { count } = await this.prisma.dfaNoticeSent.createMany({
      data: { leagueId, key },
      skipDuplicates: true,
    });
    if (count === 0) return false;
    await send();
    return true;
  }
}
