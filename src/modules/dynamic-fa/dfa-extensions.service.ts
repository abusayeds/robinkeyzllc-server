import { HttpStatus, Injectable } from '@nestjs/common';
import {
  ContractOptionType,
  ContractSource,
  ContractType,
  DfaFunding,
  DfaOffer,
  DfaOfferKind,
  DfaOfferStatus,
  DfaReply,
  GuaranteeType,
  LeaguePlayerStatus,
  NewsItemSource,
  NewsItemType,
  OptionDecision,
  Prisma,
  SignedVia,
} from '@prisma/client';
import { AppError } from '../../common/errors/appError';
import { PrismaService } from '../../prisma/prisma.service';
import { ContractActionsService } from '../contract-actions/contract-actions.service';
import { NewsPublisher } from '../news/news.publisher';
import {
  DfaContextService,
  etMidnight,
  LeagueClock,
} from './dfa-context.service';
import { DfaMarketService } from './dfa-market.service';
import { DfaNotifyService } from './dfa-notify.service';
import { DfaOffersService } from './dfa-offers.service';
import { DfaStrengthService } from './dfa-strength.service';
import { isFranchiseIcon, type Motivation } from './engine/agent';
import { yearsWanted } from './engine/ask';
import {
  addMonths,
  EXTENSION_OFFERS_PER_SEASON,
  EXTENSION_TRADE_BLOCK_MONTHS,
  extensionAnswer,
  extensionKindFor,
  extensionLimit,
  extensionLimitLabel,
  extensionWindow,
} from './engine/negotiation';
import {
  fixToLegal,
  fromYear1,
  lengthLimits,
  maxSalary,
  money,
  over38Problem,
  salaryProblems,
  shortMoney,
  type SalaryRules,
} from './engine/salary';
import {
  offerValue,
  visibleOfferValue,
  type ScoringTable,
  type Tier,
} from './engine/scoring';

export type ExtensionInput = {
  salaries: number[];
  playerOption?: boolean;
  teamOption?: boolean;
};

/**
 * §8 / §19 extensions on the same player agent: his ask (no market
 * temperature), the Year 1 limit (140% rule, Rose rule, supermax), the NBA
 * timing rule, 3 offers per team per season, no counters, signed at once.
 */
@Injectable()
export class DfaExtensionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ctx: DfaContextService,
    private readonly market: DfaMarketService,
    private readonly offers: DfaOffersService,
    private readonly strength: DfaStrengthService,
    private readonly notify: DfaNotifyService,
    private readonly news: NewsPublisher,
    private readonly contractActions: ContractActionsService,
  ) {}

  /** Everything about one player's extension, or why it isn't possible. */
  async state(
    leagueId: number,
    teamId: number,
    leaguePlayerId: number,
    now = new Date(),
  ) {
    const clock = await this.ctx.requireDynamic(leagueId, now);
    const lp = await this.prisma.leaguePlayer.findFirst({
      where: {
        id: leaguePlayerId,
        leagueId,
        teamId,
        status: LeaguePlayerStatus.rostered,
      },
      select: {
        id: true,
        birdYears: true,
        supermaxEligible: true,
        rookieMax30Eligible: true,
        player: {
          select: { name: true, yearsOfService: true, birthdate: true },
        },
        contracts: {
          where: { isActive: true },
          orderBy: { endSeasonStartYear: 'desc' },
          select: {
            id: true,
            contractType: true,
            createdAt: true,
            source: true,
            signedSeasonStartYear: true,
            startSeasonStartYear: true,
            endSeasonStartYear: true,
            years: {
              orderBy: { seasonStartYear: 'asc' },
              select: {
                seasonStartYear: true,
                salary: true,
                optionType: true,
                optionDecision: true,
              },
            },
          },
        },
      },
    });
    if (!lp)
      throw new AppError(
        HttpStatus.NOT_FOUND,
        'That player isn’t on your active roster.',
      );
    const name = lp.player.name;
    const blocked = (reason: string) => ({
      eligible: false as const,
      reason,
      name,
    });
    if (lp.contracts.length > 1)
      return blocked(
        `${name} already has an extension signed on top of his current deal.`,
      );
    const contract = lp.contracts[0];
    if (!contract) return blocked(`${name} has no contract to extend.`);

    const facts = (await this.market.facts([leaguePlayerId])).get(
      leaguePlayerId,
    )!;
    // V6: the ask comes from Avora's season blend, which leaves out the
    // current season until he has 15 games. The rank season is kept for the
    // CSV fallback only.
    const inSeason = now >= clock.inSeasonAt && now < clock.nextLeagueYearAt;
    const rankSeason = inSeason
      ? clock.seasonStartYear
      : clock.seasonStartYear - 1;
    const currentSalary =
      contract.years.find((y) => y.seasonStartYear === clock.seasonStartYear)
        ?.salary ??
      contract.years[contract.years.length - 1]?.salary ??
      0;
    const finalYearSalary =
      contract.years.find(
        (y) => y.seasonStartYear === contract.endSeasonStartYear,
      )?.salary ?? currentSalary;
    const priced = await this.market.price({
      leagueId,
      seasonStartYear: clock.seasonStartYear,
      f: facts,
      now,
      temperaturePct: 0,
      temperature: null,
      forExtension: true,
      currentSalary,
      rankSeason,
    });

    // Minimum-track players (ask at his minimum) can't extend. V6 rule 14:
    // an unranked player asks his minimum too, so he is on that track.
    const kind = extensionKindFor(
      contract.contractType,
      priced.ask.ask <= priced.minimum,
    );
    if (!kind) {
      return blocked(
        contract.contractType === ContractType.twoWay
          ? 'Two-way players can’t be extended; convert him to a standard contract instead.'
          : 'Veteran minimum and minimum-track players can’t be extended.',
      );
    }
    const dates = clock.dates;
    const window = extensionWindow({
      kind,
      now,
      leagueYear: clock.seasonStartYear,
      endSeasonStartYear: contract.endSeasonStartYear,
      signedSeasonStartYear: contract.signedSeasonStartYear,
      // Only a contract signed in the app has a real signing date: an
      // imported, traded or claimed row was created when it was loaded or
      // moved, so those fall back to the season it was signed in.
      signedAt:
        contract.source === ContractSource.signing ? contract.createdAt : null,
      firstSeasonStartYear: contract.startSeasonStartYear,
      rookieDeadline: etMidnight(dates.rookieExtensionDeadline.start),
      newLeagueYearDate: clock.nextLeagueYearAt,
    });
    if (!window.open) return blocked(window.reason);

    // Motivation: rolled at his first extension eligibility, carried into FA.
    const trait = await this.market.traitFor(
      { ...facts, teamId, birdRightsTeamId: teamId },
      priced.age,
    );
    const cap = priced.cap;
    const max = maxSalary({
      salaryCap: cap.salaryCap,
      yearsOfService: facts.yearsOfService,
      previousFinalYearSalary: finalYearSalary,
      honorsEligible: priced.honorsEligible,
      supermaxEligible: lp.supermaxEligible,
      ownTeam: true,
      signAndTrade: false,
      rookieExtension: kind === 'rookie',
    });
    const limitInput = {
      finalYearSalary,
      leagueAverageSalary: cap.averagePlayerSalary,
      maxSalary: max.amount,
      rookieExtension: kind === 'rookie',
    };
    const limit = extensionLimit(limitInput);
    const yearsLeft = contract.endSeasonStartYear - clock.seasonStartYear + 1;
    const length = lengthLimits({
      dealKind: kind === 'rookie' ? 'rookieExtension' : 'veteranExtension',
      funding: 'birdRights',
      contractKind: 'standard',
      ownTeam: true,
      bird: 'full',
      yearsLeftOnCurrent: yearsLeft,
    });
    const strengths = await this.strength.forToday(
      leagueId,
      clock.seasonStartYear,
      now,
    );
    const tier: Tier = strengths.get(teamId)?.tier ?? 'middle';
    const existing = await this.prisma.dfaOffer.findUnique({
      where: {
        kind_leaguePlayerId_teamId_seasonStartYear: {
          kind: DfaOfferKind.extension,
          leaguePlayerId,
          teamId,
          seasonStartYear: clock.seasonStartYear,
        },
      },
    });
    const yearsWithTeam = lp.birdYears;
    const age = priced.age;
    const wants = Math.min(
      length.max,
      Math.max(
        length.min,
        yearsWanted({ age, ownTeamWithBird: true, oldPlayerDraw: 0.25 }),
      ),
    );
    const startSeason = contract.endSeasonStartYear + 1;
    const rules: SalaryRules = {
      year1Cap: limit,
      year1CapReason: `his extension limit (${money(limit)})`,
      minimum: priced.minimum,
      maxChangePct: 8,
      minYears: length.min,
      maxYears: length.max,
      lengthReason: length.why,
    };
    const { tuning } = await this.market.agentSettings();
    return {
      eligible: true as const,
      name,
      clock,
      kind,
      window: window.reason,
      contract,
      startSeason,
      finalYearSalary,
      ask: priced.ask.ask,
      // V6: "Ask based on previous season" while he has under 15 games.
      askUsesPreviousSeason: priced.ask.market.askUsesPreviousSeason,
      rank: priced.rank,
      isTop15: priced.isTop15,
      limit,
      limitRule: max.rule,
      // V7 item 3: the rule that set the limit, for the Year 1 limit line.
      limitLabel: extensionLimitLabel(limitInput, max.rule),
      max: max.amount,
      rules,
      wants,
      wantsOption: priced.isTop15 || age >= 31,
      tier,
      trait,
      motivation: trait.motivation as Motivation,
      franchiseIcon: isFranchiseIcon(
        trait.motivation as Motivation,
        age,
        yearsWithTeam,
      ),
      yearsWithTeam,
      age,
      birthdate: facts.birthdate,
      existing,
      offersLeft: EXTENSION_OFFERS_PER_SEASON - (existing?.offersUsed ?? 0),
      tuning,
    };
  }

  valueOf(
    s: Extract<
      Awaited<ReturnType<DfaExtensionsService['state']>>,
      { eligible: true }
    >,
    teamId: number,
    input: ExtensionInput,
  ) {
    return offerValue(
      {
        teamId,
        salaries: input.salaries,
        twoWay: false,
        hasPlayerOption: !!input.playerOption,
        hasTeamOptionOrPartial: !!input.teamOption,
        isHomeTeam: true,
        tier: s.tier,
        burnedBridge: false,
      },
      {
        yearsWanted: s.wants,
        wantsPlayerOption: s.wantsOption,
        isTop15: s.isTop15,
        motivation: s.motivation,
        yearsWithTeam: s.yearsWithTeam,
      },
      s.tuning.scoring,
    );
  }

  /**
   * V6: what the owner can see (length, options, home team), for the live
   * check and the refill by years. His motivation and the team's tier count
   * only in his answer (valueOf).
   */
  visibleValueOf(
    s: {
      wants: number;
      wantsOption: boolean;
      isTop15: boolean;
      tuning: { scoring: ScoringTable };
    },
    input: Pick<ExtensionInput, 'salaries' | 'playerOption' | 'teamOption'>,
  ) {
    return visibleOfferValue(
      {
        salaries: input.salaries,
        twoWay: false,
        hasPlayerOption: !!input.playerOption,
        hasTeamOptionOrPartial: !!input.teamOption,
        isHomeTeam: true,
      },
      {
        yearsWanted: s.wants,
        wantsPlayerOption: s.wantsOption,
        isTop15: s.isTop15,
      },
      s.tuning.scoring,
    );
  }

  /** The extension screen (§20): exact ask, filled in; or the most he can be offered. */
  async screen(
    leagueId: number,
    teamId: number,
    leaguePlayerId: number,
    userId: number,
  ) {
    await this.offers.assertTeamMember(leagueId, teamId, userId);
    const s = await this.state(leagueId, teamId, leaguePlayerId);
    if (!s.eligible) return s;
    const askAbove = s.ask > s.limit;
    const salaries = askAbove
      ? fromYear1(s.limit, s.wants, 'rising', 8)
      : fromYear1(s.ask, s.wants, 'flat', 0);
    return {
      eligible: true,
      name: s.name,
      kind: s.kind,
      window: s.window,
      rank: s.rank,
      ask: s.ask,
      askUsesPreviousSeason: s.askUsesPreviousSeason,
      yearsWanted: s.wants,
      wantsOption: s.wantsOption,
      limit: s.limit,
      limitRule: s.limitLabel,
      max: s.max,
      startSeason: s.startSeason,
      rules: s.rules,
      legalChangePcts: Array.from({ length: 9 }, (_, i) => i),
      offersLeft: s.offersLeft,
      // §20: changing the years refills to his ask at that length.
      neededByYears: [1, 2, 3, 4, 5].map((n) => {
        const pct = this.visibleValueOf(s, {
          salaries: Array.from({ length: n }, () => 1),
          playerOption: s.wantsOption && n > 1,
          teamOption: false,
        }).adjustments.reduce((t, a) => t + a.pct, 0);
        return { years: n, average: Math.round(s.ask / (1 + pct / 100)) };
      }),
      fill: {
        salaries,
        shape: askAbove ? 'rising' : 'flat',
        changePct: askAbove ? 8 : 0,
        playerOption: s.wantsOption && salaries.length > 1,
        note: askAbove
          ? 'This is the most you can offer. He may choose to wait for free agency.'
          : null,
      },
      note: 'The current season doesn’t change: the extension starts the season after his current deal ends.',
      lastOffer: s.existing ? this.offers.ownView(s.existing) : null,
      // V6: every extension offer this season, newest first, with his answer.
      previousOffers: s.existing
        ? await this.offers.previousOffers({
            leagueId,
            teamId,
            leaguePlayerId,
            seasonStartYear: s.existing.seasonStartYear,
            extension: true,
          })
        : [],
    };
  }

  /**
   * Live check (§20). V7 item 4: pass or fail only. No percentage and no
   * offer value, so ticking terms on and off can't reveal the hidden
   * adjustments (team option, home team, Loyal, motivation).
   */
  liveCheck(s: { ask: number }, value: number) {
    if (value >= s.ask) return { ok: true, text: 'Meets his ask.' };
    return { ok: false, text: 'Below his ask. He’ll turn this down.' };
  }

  async preview(
    leagueId: number,
    teamId: number,
    leaguePlayerId: number,
    userId: number,
    input: ExtensionInput,
  ) {
    await this.offers.assertTeamMember(leagueId, teamId, userId);
    const s = await this.state(leagueId, teamId, leaguePlayerId);
    if (!s.eligible) return { problems: [s.reason] };
    const problems = this.problems(s, input);
    const v = this.visibleValueOf(s, input);
    return {
      problems,
      // The Fix to nearest legal amounts button (§20).
      fixed: problems.length ? fixToLegal(input.salaries, s.rules) : null,
      liveCheck: this.liveCheck(s, v.value),
      capImpact: await this.offers.extensionCapImpact(
        leagueId,
        teamId,
        leaguePlayerId,
        s.startSeason,
        input.salaries,
      ),
    };
  }

  problems(
    s: Extract<
      Awaited<ReturnType<DfaExtensionsService['state']>>,
      { eligible: true }
    >,
    input: ExtensionInput,
  ) {
    const out = salaryProblems(input.salaries, s.rules).map((p) => p.message);
    if (input.playerOption && input.teamOption)
      out.push(
        'An offer can carry a player option or a team option, not both.',
      );
    const over38 = over38Problem({
      years: input.salaries.length,
      startSeasonStartYear: s.startSeason,
      birthdate: s.birthdate,
    });
    if (over38) out.push(over38);
    return out;
  }

  async send(
    leagueId: number,
    teamId: number,
    leaguePlayerId: number,
    userId: number,
    input: ExtensionInput,
    now = new Date(),
  ) {
    await this.offers.assertTeamMember(leagueId, teamId, userId);
    const s = await this.state(leagueId, teamId, leaguePlayerId, now);
    if (!s.eligible) throw new AppError(HttpStatus.BAD_REQUEST, s.reason);
    if (s.existing && s.existing.status === DfaOfferStatus.sent) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'Your last extension offer is still waiting on his answer.',
      );
    }
    if (s.offersLeft <= 0) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        `You have used all ${EXTENSION_OFFERS_PER_SEASON} extension offers for him this season.`,
      );
    }
    const problems = this.problems(s, input);
    if (problems.length)
      throw new AppError(HttpStatus.BAD_REQUEST, problems.join(' '));
    const v = this.valueOf(s, teamId, input);
    const seq = (s.existing?.offersUsed ?? 0) + 1;
    // V6: an extension is answered the moment it is sent. Only while free
    // agency is paused does it wait, and the next tick answers it.
    const due = now;
    const data = {
      status: DfaOfferStatus.sent,
      funding: DfaFunding.birdRights,
      contractType: ContractType.standard,
      salaries: input.salaries,
      playerOption: !!input.playerOption,
      teamOption: !!input.teamOption,
      guarantees: input.salaries.map(() => 'full'),
      value: v.value,
      aav: Math.round(v.aav),
      adjustments: v.adjustments as unknown as Prisma.InputJsonValue,
      sentAt: now,
      replyDueAt: due,
      reply: null,
      repliedAt: null,
      message: null,
      createdById: userId,
    };
    const row = await this.prisma.$transaction(async (tx) => {
      const saved = s.existing
        ? await tx.dfaOffer.update({
            where: { id: s.existing.id },
            data: { ...data, offersUsed: seq },
          })
        : await tx.dfaOffer.create({
            data: {
              ...data,
              leagueId,
              leaguePlayerId,
              teamId,
              kind: DfaOfferKind.extension,
              seasonStartYear: s.clock.seasonStartYear,
              offersUsed: 1,
            },
          });
      await this.offers.logRevision(tx, saved.id, 'sent', saved.status, saved);
      return saved;
    });
    if (s.clock.paused) return this.offers.ownView(row);
    await this.answer(s.clock, row, now, false);
    const answered = await this.prisma.dfaOffer.findUniqueOrThrow({
      where: { id: row.id },
    });
    return this.offers.ownView(answered);
  }

  /** Answers extension offers still waiting (sent while free agency was paused). */
  async processReplies(clock: LeagueClock, now = new Date()) {
    if (clock.paused) return 0;
    const due = await this.prisma.dfaOffer.findMany({
      where: {
        leagueId: clock.leagueId,
        kind: DfaOfferKind.extension,
        status: DfaOfferStatus.sent,
        replyDueAt: { lte: now },
      },
    });
    for (const offer of due) await this.answer(clock, offer, now, true);
    return due.length;
  }

  /** He signs if the offer meets what he'll accept; otherwise "Not enough". */
  async answer(
    clock: LeagueClock,
    offer: DfaOffer,
    now: Date,
    notifyTeam: boolean,
  ) {
    const s = await this.state(
      clock.leagueId,
      offer.teamId,
      offer.leaguePlayerId,
      now,
    ).catch(() => null);
    if (!s || !s.eligible) {
      await this.prisma.dfaOffer.update({
        where: { id: offer.id },
        data: {
          status: DfaOfferStatus.declined,
          reply: DfaReply.declined,
          repliedAt: now,
          message:
            s && !s.eligible ? s.reason : 'He can no longer be extended.',
        },
      });
      return;
    }
    // Re-scored now: his ask may have moved with a rankings import.
    const v = this.valueOf(s, offer.teamId, offer);
    const most = fromYear1(s.limit, offer.salaries.length, 'rising', 8);
    const mostValue = this.valueOf(s, offer.teamId, {
      salaries: most,
      playerOption: offer.playerOption,
      teamOption: offer.teamOption,
    }).value;
    const answer = extensionAnswer({
      ask: s.ask,
      limit: s.limit,
      value: v.value,
      maxOfferValue: mostValue,
      motivation: s.motivation,
      tier: s.tier,
      franchiseIcon: s.franchiseIcon,
    });
    if (!answer.agreed) {
      await this.prisma.$transaction(async (tx) => {
        const row = await tx.dfaOffer.update({
          where: { id: offer.id },
          data: {
            status: DfaOfferStatus.declined,
            reply: DfaReply.notEnough,
            repliedAt: now,
            message: answer.message,
            value: v.value,
          },
        });
        await this.offers.logRevision(
          tx,
          row.id,
          'declined',
          row.status,
          row,
          answer.message,
        );
      });
      if (notifyTeam) {
        await this.notify.teams(
          clock.leagueId,
          [offer.teamId],
          `Extension: ${s.name}`,
          answer.message,
          '/my-team/contracts',
        );
      }
      return;
    }
    await this.signExtension(clock, s, offer, now);
  }

  /** Signed immediately: new years added, option picked up, 6-month trade block, news. */
  async signExtension(
    clock: LeagueClock,
    s: Extract<
      Awaited<ReturnType<DfaExtensionsService['state']>>,
      { eligible: true }
    >,
    offer: {
      id: number;
      teamId: number;
      leaguePlayerId: number;
      leagueId: number;
      salaries: number[];
      playerOption: boolean;
      teamOption: boolean;
      value: number;
    },
    now: Date,
  ) {
    // Player option in his final year: signing counts as picking it up.
    const finalYear = s.contract.years.find(
      (y) => y.seasonStartYear === s.contract.endSeasonStartYear,
    );
    if (
      finalYear?.optionType === ContractOptionType.player &&
      finalYear.optionDecision === null
    ) {
      await this.contractActions.agentDecidesOption(
        clock.leagueId,
        s.contract.id,
        finalYear.seasonStartYear,
        OptionDecision.exercised,
      );
    }
    const team = await this.prisma.team.findUniqueOrThrow({
      where: { id: offer.teamId },
      select: { id: true, name: true, abbr: true, logo: true },
    });
    const last = offer.salaries.length - 1;
    const total = offer.salaries.reduce((a, b) => a + b, 0);
    await this.prisma.$transaction(async (tx) => {
      const contract = await tx.contract.create({
        data: {
          leagueId: clock.leagueId,
          leaguePlayerId: offer.leaguePlayerId,
          teamId: offer.teamId,
          // Rookie-scale extensions are saved as Standard; a 35% deal uses Supermax.
          contractType:
            s.limitRule === '35% supermax'
              ? ContractType.supermax
              : ContractType.standard,
          signedVia: SignedVia.birdRights,
          source: ContractSource.signing,
          signedSeasonStartYear: clock.seasonStartYear,
          startSeasonStartYear: s.startSeason,
          endSeasonStartYear: s.startSeason + last,
          years: {
            create: offer.salaries.map((salary, i) => ({
              seasonStartYear: s.startSeason + i,
              salary,
              capHit: salary,
              optionType:
                i === last
                  ? offer.playerOption
                    ? ContractOptionType.player
                    : offer.teamOption
                      ? ContractOptionType.team
                      : null
                  : null,
              guaranteeType: GuaranteeType.full,
            })),
          },
        },
        select: { id: true },
      });
      // V7 item 15: he is under contract for the extension's seasons, so
      // the cap hold waiting for the season after his current deal comes off.
      await tx.capHold.deleteMany({
        where: {
          leaguePlayerId: offer.leaguePlayerId,
          seasonStartYear: { gte: s.startSeason, lte: s.startSeason + last },
        },
      });
      await tx.leaguePlayer.update({
        where: { id: offer.leaguePlayerId },
        data: {
          tradeBlockedUntil: addMonths(now, EXTENSION_TRADE_BLOCK_MONTHS),
          tradeBlockReason: 'Signed an extension: no trades for 6 months.',
        },
      });
      const row = await tx.dfaOffer.update({
        where: { id: offer.id },
        data: {
          status: DfaOfferStatus.signed,
          reply: DfaReply.agreed,
          repliedAt: now,
          signedAt: now,
          contractId: contract.id,
          message: 'Agreed.',
        },
      });
      await this.offers.logRevision(tx, row.id, 'signed', row.status, row);
      await this.news.publishSentence(tx, {
        leagueId: clock.leagueId,
        type: NewsItemType.extension,
        sourceType: NewsItemSource.dfaOffer,
        sourceId: offer.id,
        sentence: `Julian Cross: ${s.name} agrees to a ${offer.salaries.length}-year, ${shortMoney(total)} extension with the ${team.name}.`,
        team: {
          teamId: team.id,
          name: team.name,
          abbr: team.abbr,
          logo: team.logo,
        },
        player: {
          name: s.name,
          position: null,
          salary: offer.salaries[0],
          throughSeasonStartYear: s.startSeason + last,
        },
      });
    });
    await this.notify.teams(
      clock.leagueId,
      [offer.teamId],
      `Extension signed: ${s.name}`,
      `${s.name} agreed to your extension. It is signed; he can’t be traded for 6 months.`,
      '/my-team/contracts',
    );
  }
}
