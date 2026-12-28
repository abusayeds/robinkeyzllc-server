import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import * as webpush from 'web-push';
import { AppError } from '../../common/errors/appError';
import { PrismaService } from '../../prisma/prisma.service';
import { withLeague } from './push.link';

/** Older unsent notifications are marked done without a push. */
const PUSH_WINDOW_MS = 30 * 60_000;
const BATCH = 200;

/**
 * Web push (spec §14): every free agency notification is push + in-app, no
 * email. Each browser or device the owner allows is one subscription, so
 * push can be on for a phone and off for a laptop. Android Chrome, desktop
 * Chrome / Edge / Firefox / Safari push directly; an iPhone only once AVORA
 * is added to the Home Screen (iOS 16.4+).
 *
 * Notifications are an outbox: modules write the in-app row (often inside
 * their own transaction) and this job pushes it afterwards, so a move that
 * rolls back never pushes anything.
 */
@Injectable()
export class PushService {
  private readonly logger = new Logger(PushService.name);
  private configured: boolean | null = null;
  private running = false;

  constructor(private readonly prisma: PrismaService) {}

  /** VAPID keys come from .env; without them push is off and nothing fails. */
  private configure(): boolean {
    if (this.configured !== null) return this.configured;
    const publicKey = process.env.VAPID_PUBLIC_KEY;
    const privateKey = process.env.VAPID_PRIVATE_KEY;
    // Web push accepts only an https: or mailto: subject; anything else
    // (e.g. http://localhost) falls back to a placeholder with one warning.
    const raw = process.env.VAPID_SUBJECT?.trim();
    const fallback = 'mailto:noreply@localhost';
    const subject = raw && /^(https:|mailto:)/i.test(raw) ? raw : fallback;
    if (raw && subject !== raw) {
      this.logger.warn(
        `VAPID_SUBJECT must start with https: or mailto: (got "${raw}"); using ${fallback}.`,
      );
    }
    if (!publicKey || !privateKey) {
      this.logger.warn('VAPID keys are not set: web push is off.');
      this.configured = false;
      return false;
    }
    try {
      webpush.setVapidDetails(subject, publicKey, privateKey);
    } catch (error) {
      // Bad keys: turn push off once instead of failing every 30 seconds.
      this.logger.error(`Web push is off: ${(error as Error).message}`);
      this.configured = false;
      return false;
    }
    this.configured = true;
    return true;
  }

  publicKey() {
    return { publicKey: process.env.VAPID_PUBLIC_KEY ?? null };
  }

  async subscribe(
    userId: number,
    input: {
      endpoint: string;
      keys: { p256dh: string; auth: string };
      userAgent?: string | null;
    },
  ) {
    if (!/^https:\/\//.test(input.endpoint)) {
      throw new AppError(HttpStatus.BAD_REQUEST, 'Not a push endpoint.');
    }
    // An endpoint belongs to one browser: if another user signed in on it,
    // the device now belongs to whoever subscribed last.
    await this.prisma.pushSubscription.upsert({
      where: { endpoint: input.endpoint },
      create: {
        userId,
        endpoint: input.endpoint,
        p256dh: input.keys.p256dh,
        auth: input.keys.auth,
        userAgent: input.userAgent?.slice(0, 300) ?? null,
      },
      update: {
        userId,
        p256dh: input.keys.p256dh,
        auth: input.keys.auth,
        userAgent: input.userAgent?.slice(0, 300) ?? null,
        failedAt: null,
      },
    });
    return { subscribed: true };
  }

  async unsubscribe(userId: number, endpoint: string) {
    const { count } = await this.prisma.pushSubscription.deleteMany({
      where: { userId, endpoint },
    });
    return { subscribed: false, removed: count };
  }

  /** Whether this device (endpoint) is subscribed, and how many devices are. */
  async status(userId: number, endpoint?: string) {
    const rows = await this.prisma.pushSubscription.findMany({
      where: { userId },
      select: { endpoint: true, userAgent: true, createdAt: true },
    });
    return {
      enabled: this.configure(),
      thisDevice: endpoint ? rows.some((r) => r.endpoint === endpoint) : false,
      devices: rows.length,
    };
  }

  /** A test push to every device of this user. */
  async test(userId: number) {
    const sent = await this.sendToUser(userId, {
      title: 'AVORA',
      body: 'Push notifications are on for this device.',
      url: '/notifications',
    });
    return { sent };
  }

  private async sendToUser(
    userId: number,
    payload: {
      title: string;
      body: string;
      url: string | null;
      tag?: string;
      leagueId?: number | null;
    },
  ) {
    if (!this.configure()) return 0;
    const subs = await this.prisma.pushSubscription.findMany({
      where: { userId },
    });
    let sent = 0;
    for (const sub of subs) {
      try {
        await webpush.sendNotification(
          {
            endpoint: sub.endpoint,
            keys: { p256dh: sub.p256dh, auth: sub.auth },
          },
          JSON.stringify(payload),
          { TTL: 24 * 3600 },
        );
        sent += 1;
        await this.prisma.pushSubscription.update({
          where: { id: sub.id },
          data: { lastUsedAt: new Date(), failedAt: null },
        });
      } catch (error) {
        const status = (error as { statusCode?: number }).statusCode;
        if (status === 404 || status === 410) {
          // The browser dropped the subscription: forget it.
          await this.prisma.pushSubscription.delete({ where: { id: sub.id } });
        } else {
          await this.prisma.pushSubscription.update({
            where: { id: sub.id },
            data: { failedAt: new Date() },
          });
          this.logger.warn(
            `Push to subscription ${sub.id} failed (${status ?? 'network'}).`,
          );
        }
      }
    }
    return sent;
  }

  /** Sends what the outbox holds. Every 30 seconds; one run at a time. */
  @Cron(CronExpression.EVERY_30_SECONDS, { name: 'web-push-outbox' })
  async flush() {
    if (this.running) return;
    this.running = true;
    try {
      const cutoff = new Date(Date.now() - PUSH_WINDOW_MS);
      await this.prisma.notification.updateMany({
        where: { pushedAt: null, createdAt: { lt: cutoff } },
        data: { pushedAt: new Date() },
      });
      if (!this.configure()) {
        await this.prisma.notification.updateMany({
          where: { pushedAt: null },
          data: { pushedAt: new Date() },
        });
        return;
      }
      for (;;) {
        const rows = await this.prisma.notification.findMany({
          where: { pushedAt: null },
          orderBy: { id: 'asc' },
          take: BATCH,
          select: {
            id: true,
            userId: true,
            title: true,
            detail: true,
            link: true,
            type: true,
            leagueId: true,
          },
        });
        if (rows.length === 0) break;
        const leagueNames = await this.leagueNames(rows);
        // Claimed first, so a slow push never sends the same row twice.
        await this.prisma.notification.updateMany({
          where: { id: { in: rows.map((r) => r.id) }, pushedAt: null },
          data: { pushedAt: new Date() },
        });
        for (const row of rows) {
          // V8 item 8: the league is the title, and its link carries the
          // league so tapping it switches the app there first.
          const league = row.leagueId ? leagueNames.get(row.leagueId) : null;
          await this.sendToUser(row.userId, {
            title: league ?? row.title,
            body: row.detail,
            url: withLeague(row.link, league ? row.leagueId : null),
            tag: `n${row.id}`,
            leagueId: row.leagueId,
          });
        }
        if (rows.length < BATCH) break;
      }
    } catch (error) {
      this.logger.error(`Push outbox failed: ${(error as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  private async leagueNames(rows: { leagueId: number | null }[]) {
    const ids = [
      ...new Set(rows.map((r) => r.leagueId).filter((id) => id !== null)),
    ];
    if (ids.length === 0) return new Map<number, string>();
    const leagues = await this.prisma.league.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true },
    });
    return new Map(leagues.map((l) => [l.id, l.name]));
  }
}
