import { CalendarKey, CalendarPhase } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';

export type TradeDeadline = {
  title: string;
  startDate: Date;
  endDate: Date | null;
};

/**
 * The league's trade deadline for a season: also its Tax Day (V5).
 *
 * The calendar has more than one trades-phase date. The default template
 * puts "Trade Eligibility Date" in December ahead of "Fantasy Trade Deadline"
 * in February, so taking the first trades event, as this used to, closed
 * trading two months early. A trades event named as a deadline wins; failing
 * that, the last trades event of the season, since a deadline ends trading.
 */
export async function findTradeDeadline(
  prisma: PrismaService,
  leagueId: number,
  season: string,
): Promise<TradeDeadline | null> {
  const events = await prisma.leagueCalendarEvent.findMany({
    where: { leagueId, season, phase: CalendarPhase.trades },
    select: { key: true, title: true, startDate: true, endDate: true },
    orderBy: { startDate: 'asc' },
  });
  if (events.length === 0) return null;

  // V6 — the date keyed as the trade deadline wins over any title.
  return (
    events.find((event) => event.key === CalendarKey.tradeDeadline) ??
    events.find((event) => /deadline/i.test(event.title)) ??
    events[events.length - 1]
  );
}

/** When a deadline has passed: the end of its span, or its day. */
export function deadlinePassed(deadline: TradeDeadline, now = new Date()) {
  return (deadline.endDate ?? deadline.startDate) < now;
}
