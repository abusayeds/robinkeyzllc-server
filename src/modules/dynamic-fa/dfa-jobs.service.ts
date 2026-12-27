import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import {
  ContractOptionType,
  DfaOfferKind,
  DfaOfferStatus,
  DfaProfileStatus,
  DfaTemperature,
  FreeAgencyStyle,
  NewsItemSource,
  NewsItemType,
  OptionDecision,
  Prisma,
} from '@prisma/client';
import { AppError } from '../../common/errors/appError';
import { PrismaService } from '../../prisma/prisma.service';
import { ContractActionsService } from '../contract-actions/contract-actions.service';
import { NewsPublisher } from '../news/news.publisher';
import {
  DAY,
  DfaContextService,
  etDay,
  HOUR,
  LeagueClock,
  LIVE_STATUSES,
} from './dfa-context.service';
import { DfaDecisionsService } from './dfa-decisions.service';
import { DfaLeaksService } from './dfa-leaks.service';
import { DfaMarketService } from './dfa-market.service';
import { DfaNotifyService } from './dfa-notify.service';
import { DfaOffersService } from './dfa-offers.service';
import { DfaSigningService } from './dfa-signing.service';
import { DfaStrengthService } from './dfa-strength.service';
import { DfaExtensionsService } from './dfa-extensions.service';
import { DfaTradesService } from './dfa-trades.service';
import { optsOut } from './engine/agent';
import { NEARING_DECISION_HOURS } from './engine/negotiation';
import { isHot } from './engine/scoring';
import { replyDelayHours } from './engine/agent';

/**
 * Every clock in Dynamic Free Agency (spec §2, §17 "Scheduled jobs"):
 * milestones, agent replies, decisions, 24-hour clocks, match windows, the
 * 7-day auto-sign, the Oct 6 QO auto-sign, option decisions, leaks and
 * reminders run every minute; team strength and the daily ask/floor drops
 * at 3:00 AM ET.
 */
@Injectable()
export class DfaJobsService {
  private readonly logger = new Logger(DfaJobsService.name);
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly ctx: DfaContextService,
    private readonly market: DfaMarketService,
    private readonly offers: DfaOffersService,
    private readonly decisions: DfaDecisionsService,
    private readonly signing: DfaSigningService,
    private readonly strength: DfaStrengthService,
    private readonly leaks: DfaLeaksService,
    private readonly notify: DfaNotifyService,
    private readonly contractActions: ContractActionsService,
    private readonly extensions: DfaExtensionsService,
    private readonly snt: DfaTradesService,
    private readonly news: NewsPublisher,
  ) {}

  async dynamicLeagueIds() {
    const rows = await this.prisma.league.findMany({
      where: {
        isDeleted: false,
        settings: { freeAgencyStyle: FreeAgencyStyle.dynamic },
      },
      select: { id: true },
    });
    return rows.map((r) => r.id);
  }

  @Cron('0 * * * * *', { name: 'dfa-tick' })
  async tickAll() {
    if (this.running) return;
    this.running = true;
    try {
      for (const id of await this.dynamicLeagueIds()) {
        try {
          await this.tick(id);
        } catch (error) {
          this.logger.error(
            `DFA tick failed for league ${id}: ${(error as Error).stack ?? error}`,
          );
        }
      }
    } finally {
      this.running = false;
    }
  }

  /** One pass over one league. Safe to run any number of times. */
  async tick(leagueId: number, now = new Date()) {
    const clock = await this.ctx.clock(leagueId, now);
    if (clock.style !== FreeAgencyStyle.dynamic) return;
    const market = await this.ctx.market(leagueId, clock.seasonStartYear);

    await this.reminders(clock, now);
    // V6 5.1: a 10-day contract ends on time, paused market or not.
    await this.signing.expireTenDays(clock, now);
    if (clock.paused) return;

    // Extensions run all year (final-year veterans until the new league year).
    await this.extensions.processReplies(clock, now);

    // V8 item 1: in-season rules follow the league's own Start of Regular
    // Season, read now. A market switched to in-season before that date
    // (a league made while its calendar still had other dates, or a date
    // the commissioner moved later) goes back to offseason free agency.
    if ((market.inSeasonAt || market.startedLate) && now < clock.inSeasonAt) {
      await this.backToOffseason(clock, now, market.id);
      market.inSeasonAt = null;
      market.startedLate = false;
    }

    if (clock.phase === 'beforeOwnWindow') {
      await this.playerOptions(clock, now);
      return;
    }
    if (clock.phase === 'closed') {
      await this.close(clock, now);
      await this.signing.runDeadlines(clock, now);
      await this.snt.runDeadlines(leagueId, now);
      return;
    }

    // Own free agent window opened: hidden values lock for every free agent.
    if (!market.lockedAt) {
      // V6: the season blend preset locks with the hidden values, before
      // anyone is priced.
      if (!market.blendPreset) {
        const preset = await this.market.blendPresetFor(
          leagueId,
          clock.seasonStartYear,
        );
        await this.prisma.dfaMarket.update({
          where: { id: market.id },
          data: { blendPreset: preset },
        });
        market.blendPreset = preset;
      }
      await this.profileAll(clock, now);
      await this.prisma.dfaMarket.update({
        where: { id: market.id },
        data: { lockedAt: now },
      });
    } else {
      // Later entrants (waived, released, new NBA players) get theirs now.
      const missing = await this.market.profileMissing(leagueId, market.id);
      for (const id of missing)
        await this.market.ensureProfile(leagueId, id, clock, now);
      // V6: a birthdate import or a years-of-service edit reaches profiles
      // already on the market (every 5 minutes; the commissioner's own edit
      // is applied at once by the salary module).
      if (now.getUTCMinutes() % 5 === 0) {
        await this.market.syncFacts(market.id, now);
        await this.market.syncHonors(market.id);
      }
      // V6 Phase 2: a market locked before presets existed locks its preset
      // now, so a later league setting change waits for next season.
      if (!market.blendPreset) {
        const preset = await this.market.blendPresetFor(
          leagueId,
          clock.seasonStartYear,
        );
        await this.prisma.dfaMarket.update({
          where: { id: market.id },
          data: { blendPreset: preset },
        });
        market.blendPreset = preset;
      }
      // V6 Phase 2: profiles priced before the pay curve are priced again,
      // once (a no-op afterwards).
      await this.market.repriceToV6(market.id, now);
    }

    await this.playerOptions(clock, now);

    // Moratorium: market temperature; own-window offers carry over.
    if (
      (clock.phase === 'moratorium' ||
        clock.phase === 'open' ||
        clock.phase === 'inSeason') &&
      !market.moratoriumAt
    ) {
      await this.openMoratorium(clock, now);
    }

    await this.decisions.processReplies(clock, now);

    if (clock.phase === 'moratorium') {
      await this.decisions.openingAlerts(clock, now);
    }

    const inSeasonMode = clock.phase === 'inSeason';
    if (clock.phase === 'open') {
      const fresh = await this.ctx.market(leagueId, clock.seasonStartYear);
      if (!fresh.openedAt) await this.openFreeAgency(clock, now);
      await this.rolling(clock, now);
    }
    if (inSeasonMode) {
      const fresh = await this.ctx.market(leagueId, clock.seasonStartYear);
      if (!fresh.inSeasonAt) await this.switchToInSeason(clock, now, fresh.id);
      await this.inSeasonClocks(clock, now);
    }

    await this.decisions.runPriorityTimeouts(clock, now);
    await this.decisions.runMatchWindows(clock, now);
    await this.signing.runDeadlines(clock, now);
    await this.snt.runDeadlines(leagueId, now);
    await this.decisions.runCompliance(clock, now);
    await this.leaksHourly(clock, now);
  }

  // -------------------------------------------------------------------------
  // Milestones
  // -------------------------------------------------------------------------

  async profileAll(clock: LeagueClock, now: Date) {
    const ids = await this.market.freeAgentIds(clock.leagueId);
    for (const id of ids) {
      try {
        await this.market.ensureProfile(clock.leagueId, id, clock, now);
      } catch (error) {
        this.logger.warn(
          `Profile for league player ${id} failed: ${(error as Error).message}`,
        );
      }
    }
  }

  async openMoratorium(clock: LeagueClock, now: Date) {
    const market = await this.ctx.market(clock.leagueId, clock.seasonStartYear);
    const t = await this.market.computeTemperature(
      clock.leagueId,
      clock.seasonStartYear,
    );
    await this.prisma.dfaMarket.update({
      where: { id: market.id },
      data: {
        moratoriumAt: now,
        temperature: t.temperature as DfaTemperature,
        temperatureRatio: t.ratio,
        temperaturePct: t.adjustmentPct,
        temperatureAt: now,
        buyingPower: BigInt(Math.round(t.buyingPower)),
        totalMarketValue: BigInt(Math.round(t.totalMarketValue)),
      },
    });
    const profiles = await this.prisma.dfaProfile.findMany({
      where: { marketId: market.id, status: DfaProfileStatus.onMarket },
      select: { id: true },
    });
    for (const p of profiles)
      await this.market.reprice(p.id, t.adjustmentPct, false);

    // §8: no deal by the moratorium → the team's last own-window offer stays
    // live and counts as its first free agency offer.
    const own = await this.prisma.dfaOffer.findMany({
      where: {
        leagueId: clock.leagueId,
        seasonStartYear: clock.seasonStartYear,
        kind: DfaOfferKind.ownWindow,
        status: { in: [DfaOfferStatus.sent, DfaOfferStatus.declined] },
      },
      include: { profile: true },
    });
    for (const o of own) {
      if (!o.profile || o.profile.status !== DfaProfileStatus.onMarket)
        continue;
      const exists = await this.prisma.dfaOffer.findUnique({
        where: {
          kind_leaguePlayerId_teamId_seasonStartYear: {
            kind: DfaOfferKind.freeAgency,
            leaguePlayerId: o.leaguePlayerId,
            teamId: o.teamId,
            seasonStartYear: o.seasonStartYear,
          },
        },
      });
      if (exists) continue;
      const due = new Date(
        now.getTime() + replyDelayHours(o.profile.seed, `carry:${o.id}`) * HOUR,
      );
      await this.prisma.$transaction(async (tx) => {
        const row = await tx.dfaOffer.create({
          data: {
            leagueId: o.leagueId,
            leaguePlayerId: o.leaguePlayerId,
            teamId: o.teamId,
            profileId: o.profileId,
            kind: DfaOfferKind.freeAgency,
            seasonStartYear: o.seasonStartYear,
            status: DfaOfferStatus.sent,
            funding: o.funding,
            contractType: o.contractType,
            salaries: o.salaries,
            shape: o.shape,
            changePct: o.changePct,
            playerOption: o.playerOption,
            teamOption: o.teamOption,
            guarantees: o.guarantees,
            guaranteedAmounts: o.guaranteedAmounts,
            twoWay: o.twoWay,
            value: o.value,
            aav: o.aav,
            adjustments: o.adjustments as Prisma.InputJsonValue,
            offersUsed: 1,
            sentAt: now,
            replyDueAt: due,
            createdById: o.createdById,
          },
        });
        await this.offers.logRevision(
          tx,
          row.id,
          'carried over from the own free agent window',
          row.status,
          row,
        );
        await tx.dfaOffer.update({
          where: { id: o.id },
          data: {
            status: DfaOfferStatus.withdrawn,
            withdrawnBy: 'system',
            withdrawnAt: now,
            closedReason: 'Carried over as the first free agency offer.',
          },
        });
      });
    }

    const teamsWithSpace = await this.teamsWithSignificantSpace(clock);
    await this.leaks.temperaturePost(
      clock,
      t.temperature,
      teamsWithSpace,
      market.id,
    );
    await this.notify.league(
      clock.leagueId,
      'Moratorium open',
      `Free agency offers are open (no deals until free agency opens). Market temperature: ${t.temperature}.`,
    );
  }

  async teamsWithSignificantSpace(clock: LeagueClock) {
    const teams = await this.prisma.team.findMany({
      where: { leagueId: clock.leagueId },
      select: { id: true },
    });
    let n = 0;
    for (const t of teams) {
      const pos = await this.ctx.teamPosition(
        clock.leagueId,
        t.id,
        clock.seasonStartYear,
      );
      // "Significant": at least the non-taxpayer mid-level in room.
      if (pos.capRoom >= pos.cap.nonTaxpayerMle) n += 1;
    }
    return n;
  }

  /** Free agency opens: decisions begin; the opening news wave. */
  async openFreeAgency(clock: LeagueClock, now: Date) {
    const market = await this.ctx.market(clock.leagueId, clock.seasonStartYear);
    await this.prisma.dfaMarket.update({
      where: { id: market.id },
      data: { openedAt: now },
    });
    const profiles = await this.prisma.dfaProfile.findMany({
      where: {
        marketId: market.id,
        status: DfaProfileStatus.onMarket,
        OR: [{ minimumTrack: true }, { decisionAt: { lte: now } }],
      },
      select: { id: true },
    });
    const wave: number[] = [];
    for (const p of profiles) {
      const r = await this.decisions.decide(clock, p.id, now, { wave: true });
      if (r === 'agreed') {
        const prof = await this.prisma.dfaProfile.findUnique({
          where: { id: p.id },
          select: { chosenOfferId: true },
        });
        if (prof?.chosenOfferId) wave.push(prof.chosenOfferId);
      }
    }
    await this.decisions.publishWave(clock, wave);
    await this.notify.league(
      clock.leagueId,
      'Free agency is open',
      wave.length > 0
        ? `Free agency is officially open: ${wave.length} player${wave.length === 1 ? '' : 's'} agreed on opening day.`
        : 'Free agency is officially open: players can now agree to deals.',
    );
  }

  /**
   * The rolling offseason market (§6 decision clock): hot players wait out
   * their patience; otherwise an offer at his ask, or patience running out
   * with an offer above his floor, starts the 12-hour alert; then he decides.
   */
  async rolling(clock: LeagueClock, now: Date) {
    const market = await this.ctx.market(clock.leagueId, clock.seasonStartYear);
    const profiles = await this.prisma.dfaProfile.findMany({
      where: { marketId: market.id, status: DfaProfileStatus.onMarket },
      include: {
        leaguePlayer: { select: { player: { select: { name: true } } } },
      },
    });
    for (const p of profiles) {
      if (p.minimumTrack) {
        if (p.clockEndsAt && p.clockEndsAt <= now) {
          await this.decisions.decide(clock, p.id, now);
          await this.prisma.dfaProfile.updateMany({
            where: { id: p.id, status: DfaProfileStatus.onMarket },
            data: { clockEndsAt: null },
          });
        }
        continue;
      }
      if (p.decisionAt && p.decisionAt <= now) {
        await this.decisions.decide(clock, p.id, now);
        continue;
      }
      if (p.nearingAlertAt) continue;
      const { candidates } = await this.decisions.candidates(clock, p, now);
      if (candidates.length === 0) continue;
      const best = this.decisions.pick(p, candidates);
      if (!best) continue;
      const hot = isHot(
        candidates.map((c) => ({ teamId: c.teamId, value: c.value })),
        p.floor,
      );
      const patienceOver = !p.patienceEndsAt || p.patienceEndsAt <= now;
      const reachesAsk = best.value >= p.ask;
      if ((reachesAsk && !hot) || patienceOver) {
        const at = new Date(now.getTime() + NEARING_DECISION_HOURS * HOUR);
        await this.decisions.alertNearing(clock, p, at, now);
        await this.leaks.nearDecision(
          clock,
          p.leaguePlayerId,
          p.leaguePlayer.player.name,
        );
      }
    }
  }

  /** §12 switch: temperature again (asks only fall), 24-hour clocks, limits reset. */
  async switchToInSeason(clock: LeagueClock, now: Date, marketId: number) {
    const t = await this.market.computeTemperature(
      clock.leagueId,
      clock.seasonStartYear,
    );
    await this.prisma.dfaMarket.update({
      where: { id: marketId },
      data: {
        inSeasonAt: now,
        inSeasonTempAt: now,
        temperature: t.temperature as DfaTemperature,
        temperatureRatio: t.ratio,
        temperaturePct: t.adjustmentPct,
        temperatureAt: now,
      },
    });
    const profiles = await this.prisma.dfaProfile.findMany({
      where: { marketId, status: DfaProfileStatus.onMarket },
      select: { id: true },
    });
    for (const p of profiles) {
      // V6: every free agent still unsigned when the regular season starts
      // moves to the minimum track (his old ask and daily drops end).
      await this.market.toMinimumTrack(p.id);
      const live = await this.prisma.dfaOffer.count({
        where: {
          profileId: p.id,
          status: { in: LIVE_STATUSES },
          kind: DfaOfferKind.freeAgency,
        },
      });
      await this.prisma.dfaProfile.update({
        where: { id: p.id },
        data: {
          nearingAlertAt: null,
          decisionAt: null,
          clockEndsAt: live > 0 ? new Date(now.getTime() + 24 * HOUR) : null,
        },
      });
    }
    // Offer limits reset to the in-season rule (2 per team per player).
    await this.prisma.dfaOffer.updateMany({
      where: {
        leagueId: clock.leagueId,
        seasonStartYear: clock.seasonStartYear,
        kind: DfaOfferKind.freeAgency,
        status: { in: LIVE_STATUSES },
      },
      data: { offersUsed: 1, finalUsed: false },
    });
    await this.prisma.dfaOffer.updateMany({
      where: {
        leagueId: clock.leagueId,
        seasonStartYear: clock.seasonStartYear,
        kind: DfaOfferKind.freeAgency,
        status: {
          notIn: [
            ...LIVE_STATUSES,
            DfaOfferStatus.agreed,
            DfaOfferStatus.signed,
          ],
        },
      },
      data: { offersUsed: 0 },
    });
    await this.leaks.temperaturePost(
      clock,
      t.temperature,
      await this.teamsWithSignificantSpace(clock),
      marketId,
    );
    await this.notify.league(
      clock.leagueId,
      'In-season free agency',
      'The regular season has started: every unsigned free agent now asks for his minimum on a 1–2 year deal, and every offer starts a 24-hour decision clock. No sign-and-trades.',
    );
  }

  /**
   * V8 item 1: undo an in-season switch that came before the league's own
   * Start of Regular Season. Free agents leave the minimum track and get
   * their real asking ranges and years again; in-season decision clocks end.
   */
  async backToOffseason(clock: LeagueClock, now: Date, marketId: number) {
    // Asks first, then the market: if pricing stops part way, the next tick
    // still sees the in-season flags and finishes the job.
    const repriced = await this.market.leaveMinimumTrack(marketId, clock, now);
    await this.prisma.dfaMarket.update({
      where: { id: marketId },
      data: { inSeasonAt: null, inSeasonTempAt: null, startedLate: false },
    });
    this.logger.log(
      `League ${clock.leagueId}: back to offseason free agency (${repriced} asks restored)`,
    );
  }

  /** §12: alert 12 hours before the clock ends; decide when it ends. */
  async inSeasonClocks(clock: LeagueClock, now: Date) {
    const market = await this.ctx.market(clock.leagueId, clock.seasonStartYear);
    const profiles = await this.prisma.dfaProfile.findMany({
      where: {
        marketId: market.id,
        status: DfaProfileStatus.onMarket,
        clockEndsAt: { not: null },
      },
    });
    for (const p of profiles) {
      const ends = p.clockEndsAt!;
      if (ends <= now) {
        await this.decisions.decide(clock, p.id, now);
        await this.prisma.dfaProfile.updateMany({
          where: { id: p.id, status: DfaProfileStatus.onMarket },
          data: { clockEndsAt: null, nearingAlertAt: null, decisionAt: null },
        });
      } else if (
        !p.nearingAlertAt &&
        !p.minimumTrack &&
        ends.getTime() - now.getTime() <= NEARING_DECISION_HOURS * HOUR
      ) {
        await this.decisions.alertNearing(clock, p, ends, now);
      }
    }
  }

  /** Free agency closes (fantasy playoffs start, or the trade deadline). */
  async close(clock: LeagueClock, now: Date) {
    const market = await this.prisma.dfaMarket.findUnique({
      where: {
        leagueId_seasonStartYear: {
          leagueId: clock.leagueId,
          seasonStartYear: clock.seasonStartYear,
        },
      },
    });
    if (!market || market.closedAt || !market.openedAt) return;
    const live = await this.prisma.dfaOffer.findMany({
      where: {
        leagueId: clock.leagueId,
        seasonStartYear: clock.seasonStartYear,
        status: { in: LIVE_STATUSES },
        kind: { not: DfaOfferKind.extension },
      },
      select: { id: true },
    });
    await this.prisma.$transaction(async (tx) => {
      await this.offers.systemWithdraw(
        tx,
        live.map((l) => l.id),
        'Free agency closed.',
        now,
      );
      await tx.dfaProfile.updateMany({
        where: { marketId: market.id, status: DfaProfileStatus.onMarket },
        data: { status: DfaProfileStatus.closed },
      });
      await tx.dfaMarket.update({
        where: { id: market.id },
        data: { closedAt: now },
      });
    });
    await this.notify.league(
      clock.leagueId,
      'Free agency closed',
      'Free agency is closed for this league year. Live offers were withdrawn.',
    );
  }

  // -------------------------------------------------------------------------
  // Player options at the deadline (§4)
  // -------------------------------------------------------------------------

  async playerOptions(clock: LeagueClock, now: Date) {
    if (now < clock.optionDeadlineAt) return;
    const market = await this.ctx.market(clock.leagueId, clock.seasonStartYear);
    if (market.optionsDoneAt) return;
    // V8 item 3: options are decided after the rollover, so the deadline
    // decides the new current season's options.
    const optionYear = clock.seasonStartYear;
    const years = await this.prisma.contractYear.findMany({
      where: {
        seasonStartYear: optionYear,
        optionType: ContractOptionType.player,
        optionDecision: null,
        contract: { leagueId: clock.leagueId, isActive: true },
      },
      select: {
        salary: true,
        contract: {
          select: {
            id: true,
            teamId: true,
            leaguePlayerId: true,
            leaguePlayer: {
              select: { player: { select: { name: true, position: true } } },
            },
            team: { select: { id: true, name: true, abbr: true, logo: true } },
          },
        },
      },
    });
    for (const y of years) {
      const c = y.contract;
      try {
        const f = (await this.market.facts([c.leaguePlayerId])).get(
          c.leaguePlayerId,
        );
        if (!f) continue;
        const priced = await this.market.price({
          leagueId: clock.leagueId,
          seasonStartYear: clock.seasonStartYear,
          f,
          now,
          temperaturePct: 0,
          temperature: null,
        });
        const out = optsOut(priced.ask.ask, y.salary);
        await this.contractActions.agentDecidesOption(
          clock.leagueId,
          c.id,
          optionYear,
          out ? OptionDecision.declined : OptionDecision.exercised,
        );
        // V7 item 13: the decision appears in League News too.
        const name = c.leaguePlayer.player.name;
        const season = `${optionYear}-${String((optionYear + 1) % 100).padStart(2, '0')}`;
        await this.prisma.$transaction((tx) =>
          this.news.publishSentence(tx, {
            leagueId: clock.leagueId,
            type: NewsItemType.market,
            sourceType: NewsItemSource.playerOption,
            sourceId: c.id,
            sentence: out
              ? `${name} opts out of his ${season} player option and becomes a free agent. The ${c.team.name} hold his rights.`
              : `${name} opts in to his ${season} player option with the ${c.team.name}.`,
            team: c.team
              ? {
                  teamId: c.team.id,
                  name: c.team.name,
                  abbr: c.team.abbr,
                  logo: c.team.logo,
                }
              : null,
            player: {
              name,
              position: c.leaguePlayer.player.position,
              salary: y.salary,
              throughSeasonStartYear: out ? null : optionYear,
            },
          }),
        );
        await this.notify.teams(
          clock.leagueId,
          [c.teamId],
          out ? 'Player option: opted out' : 'Player option: opted in',
          out
            ? `${c.leaguePlayer.player.name} opted out of his player option and becomes a free agent; your team holds his rights.`
            : `${c.leaguePlayer.player.name} picked up his player option.`,
          '/my-team/contracts',
        );
      } catch (error) {
        this.logger.warn(
          `Player option for contract ${c.id} failed: ${(error as Error).message}`,
        );
      }
    }
    await this.prisma.dfaMarket.update({
      where: { id: market.id },
      data: { optionsDoneAt: now },
    });
  }

  // -------------------------------------------------------------------------
  // 3:00 AM ET: team strength and the daily drops (§4, §6)
  // -------------------------------------------------------------------------

  @Cron('0 3 * * *', { name: 'dfa-daily', timeZone: 'America/New_York' })
  async dailyAll() {
    for (const id of await this.dynamicLeagueIds()) {
      try {
        await this.daily(id);
      } catch (error) {
        this.logger.error(
          `DFA daily failed for league ${id}: ${(error as Error).message}`,
        );
      }
    }
  }

  async daily(leagueId: number, now = new Date()) {
    const clock = await this.ctx.clock(leagueId, now);
    await this.strength.refresh(leagueId, clock.seasonStartYear, now);
    if (clock.paused) return;
    if (clock.phase !== 'open' && clock.phase !== 'inSeason') return;
    const market = await this.ctx.market(leagueId, clock.seasonStartYear);
    const today = etDay(now);
    const profiles = await this.prisma.dfaProfile.findMany({
      where: {
        marketId: market.id,
        status: DfaProfileStatus.onMarket,
        minimumTrack: false,
        OR: [{ patienceEndsAt: null }, { patienceEndsAt: { lte: now } }],
      },
    });
    for (const p of profiles) {
      if (p.lastDropAt && etDay(p.lastDropAt).getTime() === today.getTime())
        continue;
      if (p.ask <= p.minSalary && p.floor <= p.minSalary) continue;
      await this.market.dropOnce(p.id, now);
    }
  }

  // -------------------------------------------------------------------------
  // Deadline reminders (§14): 7 days and 1 day before each owner deadline
  // -------------------------------------------------------------------------

  async reminders(clock: LeagueClock, now: Date) {
    const deadlines: { key: string; label: string; at: Date }[] = [
      {
        key: 'teamOptions',
        label: 'Team and player option deadline',
        at: clock.optionDeadlineAt,
      },
      { key: 'qo', label: 'Qualifying offer deadline', at: clock.qoDeadlineAt },
      { key: 'moratorium', label: 'Moratorium opens', at: clock.moratoriumAt },
      { key: 'faOpens', label: 'Free agency opens', at: clock.openAt },
      {
        key: 'compliance',
        label: 'Compliance deadline (unsigned QO players sign their QO)',
        at: clock.complianceAt,
      },
    ];
    for (const d of deadlines) {
      for (const days of [7, 1]) {
        const sendAt = d.at.getTime() - days * DAY;
        // Only inside the hour after it's due, so a late-created league
        // doesn't get a burst of stale reminders.
        if (now.getTime() < sendAt || now.getTime() > sendAt + 6 * HOUR)
          continue;
        await this.notify.once(
          clock.leagueId,
          `remind:${clock.seasonStartYear}:${d.key}:${days}`,
          () =>
            this.notify.league(
              clock.leagueId,
              `${days === 1 ? 'Tomorrow' : 'In 7 days'}: ${d.label}`,
              `${d.label}: ${d.at.toISOString().slice(0, 10)} (${days === 1 ? '1 day' : '7 days'} from now).`,
            ),
        );
      }
    }
  }

  async leaksHourly(clock: LeagueClock, now: Date) {
    const key = `leakrun:${clock.seasonStartYear}:${Math.floor(now.getTime() / HOUR)}`;
    await this.notify.once(clock.leagueId, key, async () => {
      await this.leaks.run(clock, now);
    });
  }

  // -------------------------------------------------------------------------
  // §15 Pause free agency (commissioner)
  // -------------------------------------------------------------------------

  async pause(leagueId: number, userId: number, now = new Date()) {
    const clock = await this.ctx.requireDynamic(leagueId, now);
    const market = await this.ctx.market(leagueId, clock.seasonStartYear);
    if (market.pausedAt)
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'Free agency is already paused.',
      );
    await this.prisma.dfaMarket.update({
      where: { id: market.id },
      data: { pausedAt: now, pausedById: userId },
    });
    await this.notify.league(
      leagueId,
      'Free agency paused',
      'The commissioner paused free agency. Every clock is frozen until it resumes.',
    );
    return { paused: true, pausedAt: now };
  }

  async resume(leagueId: number, now = new Date()) {
    const clock = await this.ctx.requireDynamic(leagueId, now);
    const market = await this.ctx.market(leagueId, clock.seasonStartYear);
    if (!market.pausedAt)
      throw new AppError(HttpStatus.BAD_REQUEST, 'Free agency isn’t paused.');
    const ms = now.getTime() - market.pausedAt.getTime();
    const secs = ms / 1000;
    // Every deadline moves forward by the paused time.
    await this.prisma.$transaction([
      this.prisma.$executeRaw`UPDATE "DfaProfile" SET
          "patienceEndsAt" = "patienceEndsAt" + make_interval(secs => ${secs}),
          "decisionAt" = "decisionAt" + make_interval(secs => ${secs}),
          "clockEndsAt" = "clockEndsAt" + make_interval(secs => ${secs}),
          "lastDropAt" = "lastDropAt" + make_interval(secs => ${secs})
        WHERE "marketId" = ${market.id} AND "status" = 'onMarket'`,
      this.prisma.$executeRaw`UPDATE "DfaOffer" SET
          "replyDueAt" = "replyDueAt" + make_interval(secs => ${secs}),
          "cooldownUntil" = "cooldownUntil" + make_interval(secs => ${secs}),
          "confirmDeadline" = "confirmDeadline" + make_interval(secs => ${secs}),
          "matchDeadline" = "matchDeadline" + make_interval(secs => ${secs}),
          "matchReminderAt" = "matchReminderAt" + make_interval(secs => ${secs})
        WHERE "leagueId" = ${leagueId} AND "status"::text IN ('sent','countered','final','agreed','matchWindow','awaitingApproval','withdrawn')`,
      this.prisma.$executeRaw`UPDATE "DfaOfferGroup" SET
          "pendingDeadline" = "pendingDeadline" + make_interval(secs => ${secs})
        WHERE "leagueId" = ${leagueId} AND "pendingDeadline" IS NOT NULL`,
      this.prisma.dfaMarket.update({
        where: { id: market.id },
        data: {
          pausedAt: null,
          pausedById: null,
          totalPausedMs: { increment: BigInt(Math.round(ms)) },
        },
      }),
    ]);
    await this.notify.league(
      leagueId,
      'Free agency resumed',
      `The commissioner resumed free agency. Every deadline moved forward by ${Math.round((ms / HOUR) * 10) / 10} hours.`,
    );
    return { paused: false, shiftedMs: ms };
  }
}
