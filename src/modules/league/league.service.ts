import { HttpStatus, Injectable } from '@nestjs/common';
import { copyGlobalContracts } from '../draft/league-contracts';
import {
  assertStyleSwitchAllowed,
  styleSwitchState,
} from '../dynamic-fa/style';
import {
  LeagueActivityKind,
  LeagueRole,
  Prisma,
  SeasonBlendPreset,
} from '@prisma/client';
import { NewsPublisher } from '../news/news.publisher';
import { describeChanges, formatDate } from './activity-summary';
import { PrismaService } from 'src/prisma/prisma.service';
import { AppError } from '../../common/errors/appError';
import { parseSeasonLabel } from '../../utils/season';
import { CapService } from '../cap/cap.service';
import { AverageSalaryService } from '../cap/average-salary.service';
import { CapHoldService } from '../cap/cap-hold.service';
import { NotificationService } from '../notification/notification.service';
import {
  buildDefaultCalendar,
  nextSeason,
  seasonStartYear,
} from './calendar.template';
import { ruleDatesFor } from './rule-dates';
import {
  CreateCalendarEventDto,
  UpdateCalendarEventDto,
} from './dto/calendar-event.dto';
import { AddCoCommissionerDto } from './dto/co-commissioner.dto';
import { CreateLeagueDto } from './dto/create-league.dto';
import { UpdateLeagueSettingsDto } from './dto/update-league-settings.dto';
import { UpdateLeagueDto } from './dto/update-league.dto';
import {
  TCapThresholds,
  TLeagueMember,
  TLeagueSummary,
  TUiLeagueRole,
} from './league.types';

const DEFAULT_TEAM_COUNT = 12;

@Injectable()
export class LeagueService {
  constructor(
    private prisma: PrismaService,
    private readonly notificationService: NotificationService,
    private readonly capService: CapService,
    private readonly averageSalary: AverageSalaryService,
    private readonly capHolds: CapHoldService,
    private readonly news: NewsPublisher,
  ) {}
  private currentSeason(now = new Date()) {
    const year = now.getFullYear();
    const startYear = now.getMonth() >= 9 ? year : year - 1;
    const endShort = String((startYear + 1) % 100).padStart(2, '0');
    return `${startYear}-${endShort}`;
  }
  private toUiRoles(leagueRole: LeagueRole, hasTeam: boolean): TUiLeagueRole[] {
    const roles: TUiLeagueRole[] = [];

    if (hasTeam) roles.push('Team Owner');
    if (leagueRole !== LeagueRole.member) roles.push('Commissioner');

    return roles;
  }

  async createLeague(userId: number, payload: CreateLeagueDto) {
    const season = this.currentSeason();

    // Teams are not created here. teamCount only caps how many the
    // commissioner may add later from the league office.
    const league = await this.prisma.league.create({
      data: {
        name: payload.name.trim(),
        logo: payload.logo?.trim() || null,
        teamCount: payload.teamCount ?? DEFAULT_TEAM_COUNT,
        season,
        scoringType: payload.scoringType,
        draftType: payload.draftType,
        visibility: payload.visibility,
        createdById: userId,
        members: {
          create: {
            userId,
            role: LeagueRole.commissioner,
          },
        },
        // Created empty so every column takes its schema default. The
        // settings page then always has a row to read.
        settings: { create: {} },
        // The commissioner starts from the standard league calendar and edits
        // it from there, rather than typing nineteen dates by hand.
        calendarEvents: { create: buildDefaultCalendar(season) },
      },
    });

    // V5 — a startup league's first-season Average Player Salary is locked at
    // creation from the NBA's starting salaries (the Super Admin's contract
    // reference). If those are not loaded yet it is locked the first time the
    // league's cap is read once they are. A league that switches to import
    // has it replaced when its import is confirmed.
    const seasonStartYear = parseSeasonLabel(season);
    if (seasonStartYear) {
      await this.averageSalary.lockStartupSeason(league.id, seasonStartYear);
      // Dynamic FA §16: the league's own copy of the global contracts.
      await copyGlobalContracts(this.prisma, league.id, seasonStartYear);
    }

    return this.toSummary(league, LeagueRole.commissioner, null);
  }

  async myLeagues(userId: number): Promise<TLeagueSummary[]> {
    const memberships = await this.prisma.leagueMember.findMany({
      where: {
        userId,
        league: { isDeleted: false },
      },
      include: { league: true },
      orderBy: { createdAt: 'desc' },
    });

    if (!memberships.length) return [];

    const teamMemberships = await this.prisma.teamMember.findMany({
      where: {
        userId,
        leagueId: { in: memberships.map((m) => m.leagueId) },
      },
      include: { team: { select: { id: true, name: true, logo: true } } },
    });

    const teamByLeague = new Map(
      teamMemberships.map((membership) => [membership.leagueId, membership]),
    );

    return memberships.map((membership) =>
      this.toSummary(
        membership.league,
        membership.role,
        teamByLeague.get(membership.leagueId) ?? null,
      ),
    );
  }

  private toSummary(
    league: Prisma.LeagueGetPayload<object>,
    leagueRole: LeagueRole,
    teamMembership: {
      role: string;
      team: { id: number; name: string; logo: string | null };
    } | null,
  ): TLeagueSummary {
    return {
      id: league.id,
      name: league.name,
      logo: league.logo,
      teamCount: league.teamCount,
      season: league.season,
      scoringType: league.scoringType,
      draftType: league.draftType,
      visibility: league.visibility,
      leagueRole,
      roles: this.toUiRoles(leagueRole, Boolean(teamMembership)),
      team: teamMembership
        ? {
            id: teamMembership.team.id,
            name: teamMembership.team.name,
            logo: teamMembership.team.logo,
            role: teamMembership.role,
          }
        : null,
      createdAt: league.createdAt,
    };
  }

  async updateLeague(leagueId: number, payload: UpdateLeagueDto) {
    const data: Prisma.LeagueUpdateInput = {};
    if (payload.name !== undefined) data.name = payload.name.trim();
    if (payload.logo !== undefined) data.logo = payload.logo?.trim() || null;
    if (payload.visibility !== undefined) data.visibility = payload.visibility;

    if (!Object.keys(data).length) {
      throw new AppError(HttpStatus.BAD_REQUEST, 'Nothing to update.');
    }

    const league = await this.prisma.league.update({
      where: { id: leagueId },
      data,
    });

    return {
      id: league.id,
      name: league.name,
      logo: league.logo,
      visibility: league.visibility,
      teamCount: league.teamCount,
      season: league.season,
    };
  }

  /**
   * Every league on the platform, for the Super Admin.
   *
   * Soft-deleted leagues are included rather than hidden: an administrator
   * looking for a league that has disappeared needs to find it, and the
   * status says what happened to it.
   */
  async allLeagues() {
    const leagues = await this.prisma.league.findMany({
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        name: true,
        logo: true,
        season: true,
        teamCount: true,
        visibility: true,
        isDeleted: true,
        createdAt: true,
        createdBy: { select: { id: true, name: true, email: true } },
        settings: { select: { setupLocked: true, setupMode: true } },
        _count: { select: { teams: true, members: true, leaguePlayers: true } },
      },
    });

    // The commissioner is a role on LeagueMember, not a column on League,
    // so it is looked up once for all of them rather than per row.
    const commissioners = await this.prisma.leagueMember.findMany({
      where: { role: LeagueRole.commissioner },
      select: {
        leagueId: true,
        user: { select: { id: true, name: true, email: true } },
      },
    });
    const byLeagueId = new Map(
      commissioners.map((row) => [row.leagueId, row.user]),
    );

    return leagues.map((league) => ({
      id: league.id,
      name: league.name,
      logo: league.logo,
      season: league.season,
      visibility: league.visibility,
      teamCount: league.teamCount,
      teams: league._count.teams,
      members: league._count.members,
      players: league._count.leaguePlayers,
      // Falls back to whoever created it: a league always has a creator,
      // and the commissioner row can be missing if membership was edited.
      commissioner: byLeagueId.get(league.id) ?? league.createdBy,
      // AVORA has no status column. A league is being set up until players
      // have been brought in, which is exactly what setupLocked marks.
      status: league.isDeleted
        ? 'Archived'
        : league.settings?.setupLocked
          ? 'Active'
          : 'Draft',
      createdAt: league.createdAt,
    }));
  }
  async getSettings(leagueId: number) {
    // Leagues created before the settings table existed have no row, so one
    // is written on first read rather than failing.
    const settings = await this.prisma.leagueSettings.upsert({
      where: { leagueId },
      update: {},
      create: { leagueId },
    });

    return this.toSettingsPayload(
      settings,
      await this.seasonStartYearOf(leagueId),
    );
  }

  async updateSettings(
    leagueId: number,
    payload: UpdateLeagueSettingsDto,
    userId: number | null = null,
  ) {
    const existing = await this.prisma.leagueSettings.upsert({
      where: { leagueId },
      update: {},
      create: { leagueId },
    });

    // Switching mode after the first import or draft would orphan every
    // contract already entered, so it is refused once locked.
    if (
      payload.setupMode !== undefined &&
      payload.setupMode !== existing.setupMode &&
      existing.setupLocked
    ) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'League setup can no longer be changed because players have already been brought in.',
      );
    }

    // Client answer 6: auction ↔ Dynamic only before the moratorium, never
    // with anything pending.
    if (
      payload.freeAgencyStyle !== undefined &&
      payload.freeAgencyStyle !== existing.freeAgencyStyle
    ) {
      await assertStyleSwitchAllowed(this.prisma, leagueId);
    }

    // Article 2 — CapService reads useCustomCapNumbers + customSalaryCap, not
    // the legacy salaryCap column alone. A commissioner typing a figure on
    // Salary Cap Settings must land in those fields or every roster/FA/trade
    // page keeps showing the Super Admin CapYear (or zero) forever.
    const { salaryCap, ...rest } = payload;
    const data: Prisma.LeagueSettingsUpdateInput = { ...rest };

    if (salaryCap !== undefined) {
      data.salaryCap = salaryCap;
      if (salaryCap > 0) {
        data.useCustomCapNumbers = true;
        data.customSalaryCap = salaryCap;
        // Drop any stale tax/apron overrides so CapService re-derives them
        // from this league's own cap (Rule 2.6).
        data.customLuxuryTax = null;
        data.customFirstApron = null;
        data.customSecondApron = null;
      } else {
        data.useCustomCapNumbers = false;
        data.customSalaryCap = null;
        data.customLuxuryTax = null;
        data.customFirstApron = null;
        data.customSecondApron = null;
      }
    }

    if (!Object.keys(data).length) {
      throw new AppError(HttpStatus.BAD_REQUEST, 'Nothing to update.');
    }

    // V6: only presets the Super Admin has made available. NBA-style always is.
    if (
      payload.seasonBlendPreset !== undefined &&
      payload.seasonBlendPreset !== SeasonBlendPreset.nbaStyle
    ) {
      const ranking = await this.prisma.rankingSettings.findUnique({
        where: { id: 1 },
        select: { enabledBlendPresets: true },
      });
      if (!ranking?.enabledBlendPresets.includes(payload.seasonBlendPreset)) {
        throw new AppError(
          HttpStatus.BAD_REQUEST,
          'That season blend preset is not available.',
        );
      }
    }

    this.assertSettingsAreCoherent({ ...existing, ...payload });

    const settings = await this.prisma.leagueSettings.update({
      where: { leagueId },
      data,
    });

    // V8 item 4: every settings change goes in the commissioner log.
    const changes = describeChanges(
      existing as unknown as Record<string, unknown>,
      settings as unknown as Record<string, unknown>,
      Object.keys(payload).filter(
        (key) => (payload as Record<string, unknown>)[key] !== undefined,
      ),
    );
    if (changes) {
      await this.prisma.$transaction((tx) =>
        this.news.logActivity(tx, {
          leagueId,
          kind: LeagueActivityKind.settingsChange,
          userId,
          summary: `Commissioner changes league settings: ${changes}.`,
        }),
      );
    }

    // V6 (client notes page 39) — cap holds calculate automatically: a new
    // cap for this league works its calculated holds out again.
    if (salaryCap !== undefined) {
      await this.capHolds.recalculate(leagueId);
    }

    return this.toSettingsPayload(
      settings,
      await this.seasonStartYearOf(leagueId),
    );
  }

  /**
   * V7 item 22: "Reset to default" sets the league's cap back to the Super
   * Admin's default for the season. The league's own figures are cleared, so
   * every threshold is worked out from the default again, calculated cap
   * holds follow, and the reset is recorded in the league activity log.
   */
  async resetSalaryCap(leagueId: number, userId: number) {
    const seasonStartYear = await this.seasonStartYearOf(leagueId);
    const before = await this.capService.forLeague(leagueId, seasonStartYear);

    const settings = await this.prisma.leagueSettings.update({
      where: { leagueId },
      data: {
        salaryCap: 0,
        useCustomCapNumbers: false,
        customSalaryCap: null,
        customLuxuryTax: null,
        customFirstApron: null,
        customSecondApron: null,
      },
    });
    // Read back after the write: the default is the Super Admin's figure for
    // this season, or the projection when that season has none yet.
    const after = await this.capService.forLeague(leagueId, seasonStartYear);
    const money = (n: number) => `$${Math.round(n).toLocaleString('en-US')}`;
    await this.prisma.$transaction((tx) =>
      this.news.logActivity(tx, {
        leagueId,
        kind: LeagueActivityKind.capReset,
        userId,
        summary: `Commissioner resets the salary cap to the default: ${money(before.salaryCap)} → ${money(after.salaryCap)}.`,
      }),
    );

    await this.capHolds.recalculate(leagueId);
    return this.toSettingsPayload(settings, seasonStartYear);
  }

  async members(leagueId: number): Promise<TLeagueMember[]> {
    const memberships = await this.prisma.leagueMember.findMany({
      where: { leagueId },
      include: {
        user: { select: { id: true, name: true, email: true, image: true } },
      },
      orderBy: { createdAt: 'asc' },
    });

    if (!memberships.length) return [];

    // One extra query instead of one per member. The team comes along: a
    // member list that says someone holds a team without saying which one
    // makes every caller look it up again.
    const teamMembers = await this.prisma.teamMember.findMany({
      where: { leagueId },
      select: {
        userId: true,
        team: { select: { id: true, name: true, abbr: true, logo: true } },
      },
    });
    const teamByUserId = new Map(
      teamMembers.map((member) => [member.userId, member.team]),
    );

    return memberships.map((membership) => ({
      userId: membership.user.id,
      name: membership.user.name,
      email: membership.user.email,
      image: membership.user.image,
      role: membership.role,
      hasTeam: teamByUserId.has(membership.user.id),
      team: teamByUserId.get(membership.user.id) ?? null,
      joinedAt: membership.createdAt,
    }));
  }

  async addCoCommissioner(
    leagueId: number,
    payload: AddCoCommissionerDto,
    actingUserId: number,
  ) {
    if (payload.userId === actingUserId) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'You cannot change your own role.',
      );
    }

    const membership = await this.prisma.leagueMember.findUnique({
      where: { userId_leagueId: { userId: payload.userId, leagueId } },
    });

    if (!membership) {
      throw new AppError(
        HttpStatus.NOT_FOUND,
        'That user is not a member of this league.',
      );
    }
    if (membership.role === LeagueRole.commissioner) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'That user is already the commissioner of this league.',
      );
    }
    if (membership.role === LeagueRole.coCommissioner) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'That user is already a co-commissioner.',
      );
    }

    const updated = await this.prisma.leagueMember.update({
      where: { userId_leagueId: { userId: payload.userId, leagueId } },
      data: { role: LeagueRole.coCommissioner },
      include: { league: { select: { name: true } } },
    });

    await this.notificationService.notify({
      userId: payload.userId,
      leagueId,
      type: 'announcement',
      title: 'You are now a Co-Commissioner',
      detail: `You can now manage ${updated.league.name}.`,
      link: '/league-office/settings',
    });

    return { userId: payload.userId, role: updated.role };
  }

  async removeCoCommissioner(
    leagueId: number,
    userId: number,
    actingUserId: number,
  ) {
    if (userId === actingUserId) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'You cannot change your own role.',
      );
    }

    const membership = await this.prisma.leagueMember.findUnique({
      where: { userId_leagueId: { userId, leagueId } },
    });

    if (!membership || membership.role !== LeagueRole.coCommissioner) {
      throw new AppError(
        HttpStatus.NOT_FOUND,
        'That user is not a co-commissioner of this league.',
      );
    }

    const updated = await this.prisma.leagueMember.update({
      where: { userId_leagueId: { userId, leagueId } },
      data: { role: LeagueRole.member },
    });

    return { userId, role: updated.role };
  }

  /**
   * The thresholds a settings page shows.
   *
   * Article 2 says the tax line and both aprons are **entered** by the Super
   * Admin each league year, so these come from the cap engine. The
   * multipliers that used to live here were close but not the client's
   * figures: 127% against their 126.71% is about $480,000 on a $165M cap,
   * enough to put a team in the wrong tier.
   */
  /** The league year a league is currently in, as the year it starts in. */
  private async seasonStartYearOf(leagueId: number) {
    const league = await this.prisma.league.findUnique({
      where: { id: leagueId },
      select: { season: true },
    });
    return (
      (league ? parseSeasonLabel(league.season) : null) ??
      new Date().getUTCFullYear()
    );
  }

  /**
   * V6: the season blend preset, the ones a commissioner may choose, and the
   * preset this league year locked when its own free agent window opened.
   */
  private async blendPresetPayload(
    settings: Prisma.LeagueSettingsGetPayload<object>,
    seasonStartYear: number,
  ) {
    const [ranking, market] = await Promise.all([
      this.prisma.rankingSettings.findUnique({
        where: { id: 1 },
        select: { enabledBlendPresets: true },
      }),
      this.prisma.dfaMarket.findUnique({
        where: {
          leagueId_seasonStartYear: {
            leagueId: settings.leagueId,
            seasonStartYear,
          },
        },
        select: { blendPreset: true },
      }),
    ]);
    const enabled = new Set<SeasonBlendPreset>([
      SeasonBlendPreset.nbaStyle,
      ...(ranking?.enabledBlendPresets ?? []),
      // A preset already chosen stays listed even if later switched off.
      settings.seasonBlendPreset,
    ]);
    return {
      seasonBlendPreset: settings.seasonBlendPreset,
      seasonBlendPresetOptions: [...enabled],
      seasonBlendPresetLocked: market?.blendPreset ?? null,
    };
  }

  private async toSettingsPayload(
    settings: Prisma.LeagueSettingsGetPayload<object>,
    seasonStartYear: number,
  ) {
    // Article 2 — the effective figures for this league year (CapYear default
    // or this league's custom set). The legacy salaryCap column is 0 on every
    // league that has never entered a custom figure, which blanked Cap Space.
    const cap = await this.capService.forLeague(
      settings.leagueId,
      seasonStartYear,
    );
    const thresholds: TCapThresholds = {
      salaryFloor: cap.salaryFloor,
      luxuryTax: cap.luxuryTax,
      firstApron: cap.firstApron,
      secondApron: cap.secondApron,
      maxPlayerSalary: cap.maxSalary10Plus,
    };

    return {
      leagueId: settings.leagueId,
      setupMode: settings.setupMode,
      setupLocked: settings.setupLocked,
      importDeadline: settings.importDeadline?.toISOString() ?? null,
      freeAgencyStyle: settings.freeAgencyStyle,
      // The switch rule and its lock date, shown next to the setting.
      freeAgencyStyleSwitch: await styleSwitchState(
        this.prisma,
        settings.leagueId,
      ),
      moratoriumHours: settings.moratoriumHours,
      faCloses: settings.faCloses,
      trading: {
        salaryMatching: settings.salaryMatching,
        apronRules: settings.apronRules,
        allowTradeExceptions: settings.allowTradeExceptions,
        allowTradingTradeExceptions: settings.allowTradingTradeExceptions,
        allowDraftPickTrading: settings.allowDraftPickTrading,
        pickTradingWindowDrafts: settings.pickTradingWindowDrafts,
        lotteryTeams: settings.lotteryTeams,
        blockBottomLotteryProtections: settings.blockBottomLotteryProtections,
        maxPickProtection: settings.maxPickProtection,
        commissionerTradeApproval: settings.commissionerTradeApproval,
      },
      salaryCap: cap.salaryCap,
      // Article 2 — the rate future league years are projected at, which is
      // the commissioner's to set and not the CBA's.
      capGrowthPct: settings.capGrowthPct,
      ...(await this.blendPresetPayload(settings, seasonStartYear)),
      minPlayerSalary: settings.minPlayerSalary,
      hardCapEnabled: settings.hardCapEnabled,
      hardCapThreshold: settings.hardCapThreshold,
      roster: {
        minRosterSize: settings.minRosterSize,
        maxRosterSize: settings.maxRosterSize,
        maxTwoWay: settings.maxTwoWay,
        slots: {
          guard: settings.slotGuard,
          forward: settings.slotForward,
          center: settings.slotCenter,
          flex: settings.slotFlex,
          bench: settings.slotBench,
          ir: settings.slotIr,
        },
        pregameLockMinutes: settings.pregameLockMinutes,
      },
      // Rule 10.13 / 2.8 — the waiver period and priority.
      waivers: {
        periodHours: settings.waiverPeriodHours,
        priority: settings.waiverPriority,
        order: settings.waiverOrder,
      },
      // Entered by the Super Admin each league year (Article 2), not worked
      // out from the cap by a multiplier.
      thresholds,
      updatedAt: settings.updatedAt,
    };
  }

  // Only combinations that make a league impossible to run are refused. How
  // the slots add up is left to the commissioner, because leagues count
  // bench and injured spots differently.
  private assertSettingsAreCoherent(next: {
    minRosterSize: number;
    maxRosterSize: number;
    maxTwoWay: number;
    salaryCap: number;
    minPlayerSalary: number;
  }) {
    if (next.minRosterSize > next.maxRosterSize) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'Minimum roster size cannot be larger than the maximum.',
      );
    }

    if (next.maxTwoWay > next.maxRosterSize) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'Two-way contract spots cannot exceed the maximum roster size.',
      );
    }

    // A cap of 0 means it has not been set yet, so there is nothing to check
    // it against. Checking anyway would block the commissioner from entering
    // the minimum salary before the cap.
    if (next.salaryCap === 0) return;

    // Fielding the minimum roster at the minimum salary already costs this
    // much, so a cap below it can never be met by any team.
    const floor = next.minRosterSize * next.minPlayerSalary;
    if (next.salaryCap < floor) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        `Salary cap must be at least $${floor.toLocaleString('en-US')} to field ${next.minRosterSize} players at the minimum salary.`,
      );
    }
  }

  async calendar(leagueId: number, season?: string) {
    const league = await this.prisma.league.findUniqueOrThrow({
      where: { id: leagueId },
      select: { season: true },
    });

    const target = season ?? league.season;

    // V6 — a calendar made before the contract rules needed their dates gets
    // the missing ones added, so the commissioner sees and can move them.
    await ruleDatesFor(this.prisma, leagueId, seasonStartYear(target));

    const events = await this.prisma.leagueCalendarEvent.findMany({
      where: { leagueId, season: target },
      orderBy: [{ startDate: 'asc' }, { id: 'asc' }],
    });

    // Every season the league has any date for, so the picker is built from
    // real rows rather than a guessed range of years.
    const grouped = await this.prisma.leagueCalendarEvent.groupBy({
      by: ['season'],
      where: { leagueId },
      orderBy: { season: 'asc' },
    });

    const seasons = grouped.map((row) => row.season);

    return {
      season: target,
      currentSeason: league.season,
      seasons: seasons.length ? seasons : [league.season],
      events,
    };
  }

  async createCalendarEvent(
    leagueId: number,
    payload: CreateCalendarEventDto,
    userId: number | null = null,
  ) {
    const league = await this.prisma.league.findUniqueOrThrow({
      where: { id: leagueId },
      select: { season: true },
    });

    const startDate = new Date(payload.startDate);
    const endDate = payload.endDate ? new Date(payload.endDate) : null;

    if (endDate && endDate < startDate) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'The end date cannot fall before the start date.',
      );
    }

    const created = await this.prisma.leagueCalendarEvent.create({
      data: {
        leagueId,
        season: payload.season ?? league.season,
        title: payload.title.trim(),
        phase: payload.phase,
        description: payload.description?.trim() ?? '',
        startDate,
        endDate,
        isApproximate: payload.isApproximate ?? false,
        displayLabel: payload.displayLabel?.trim() || null,
        time: payload.time?.trim() || null,
      },
    });
    await this.logCalendar(
      leagueId,
      userId,
      `Commissioner adds "${created.title}" to the ${created.season} calendar: ${formatDate(created.startDate)}${created.time ? `, ${created.time}` : ''}.`,
    );
    return created;
  }

  /** V8 item 4: a calendar change, in the commissioner log. */
  private async logCalendar(
    leagueId: number,
    userId: number | null,
    summary: string,
  ) {
    await this.prisma.$transaction((tx) =>
      this.news.logActivity(tx, {
        leagueId,
        kind: LeagueActivityKind.calendarChange,
        userId,
        summary,
      }),
    );
  }

  async updateCalendarEvent(
    leagueId: number,
    eventId: number,
    payload: UpdateCalendarEventDto,
    userId: number | null = null,
  ) {
    const existing = await this.findCalendarEvent(leagueId, eventId);

    const data: Prisma.LeagueCalendarEventUpdateInput = {};
    if (payload.title !== undefined) data.title = payload.title.trim();
    if (payload.phase !== undefined) data.phase = payload.phase;
    if (payload.description !== undefined) {
      data.description = payload.description.trim();
    }
    if (payload.startDate !== undefined) {
      data.startDate = new Date(payload.startDate);
    }
    if (payload.endDate !== undefined) {
      data.endDate = payload.endDate ? new Date(payload.endDate) : null;
    }
    if (payload.isApproximate !== undefined) {
      data.isApproximate = payload.isApproximate;
    }
    if (payload.displayLabel !== undefined) {
      data.displayLabel = payload.displayLabel?.trim() || null;
    }
    if (payload.time !== undefined) {
      data.time = payload.time?.trim() || null;
    }

    if (!Object.keys(data).length) {
      throw new AppError(HttpStatus.BAD_REQUEST, 'Nothing to update.');
    }

    const start = (data.startDate as Date | undefined) ?? existing.startDate;
    const end =
      payload.endDate !== undefined
        ? (data.endDate as Date | null)
        : existing.endDate;

    if (end && end < start) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'The end date cannot fall before the start date.',
      );
    }

    const updated = await this.prisma.leagueCalendarEvent.update({
      where: { id: eventId },
      data,
    });
    const changes = describeChanges(
      existing as unknown as Record<string, unknown>,
      updated as unknown as Record<string, unknown>,
      Object.keys(data),
    );
    if (changes) {
      await this.logCalendar(
        leagueId,
        userId,
        `Commissioner changes "${existing.title}" on the ${existing.season} calendar: ${changes}.`,
      );
    }
    return updated;
  }

  async deleteCalendarEvent(
    leagueId: number,
    eventId: number,
    userId: number | null = null,
  ) {
    const event = await this.findCalendarEvent(leagueId, eventId);

    // V6 — the contract rules read this date. It can be moved, not removed.
    if (event.key) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        `"${event.title}" is used by the contract rules. Change its date instead of deleting it.`,
      );
    }

    await this.prisma.leagueCalendarEvent.delete({ where: { id: eventId } });
    await this.logCalendar(
      leagueId,
      userId,
      `Commissioner removes "${event.title}" from the ${event.season} calendar.`,
    );

    return null;
  }

  // Builds the next season's calendar from this one, so a league does not
  // start each year from an empty table.
  //
  // V8 item 3: this only makes the calendar, so the commissioner can set next
  // season's dates (its Contract Years Roll Over date included) ahead of
  // time. The money side of a new league year happens on that date, in
  // RolloverService.
  async rollOverCalendar(
    leagueId: number,
    fromSeason?: string,
    userId: number | null = null,
  ) {
    const league = await this.prisma.league.findUniqueOrThrow({
      where: { id: leagueId },
      select: { season: true },
    });

    const source = fromSeason ?? league.season;
    const target = nextSeason(source);

    const existing = await this.prisma.leagueCalendarEvent.count({
      where: { leagueId, season: target },
    });
    if (existing) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        `${target} already has a calendar.`,
      );
    }

    const created = await this.copyCalendarForward(leagueId, source);
    if (created) {
      await this.logCalendar(
        leagueId,
        userId,
        `Commissioner creates the ${target} calendar.`,
      );
    }
    return { season: target, created };
  }

  /**
   * Copies one season's calendar a year forward. Does nothing when the next
   * season already has a calendar, so the rollover can call it safely.
   */
  async copyCalendarForward(leagueId: number, source: string) {
    const target = nextSeason(source);
    const existing = await this.prisma.leagueCalendarEvent.count({
      where: { leagueId, season: target },
    });
    if (existing) return 0;

    const events = await this.prisma.leagueCalendarEvent.findMany({
      where: { leagueId, season: source },
      orderBy: { startDate: 'asc' },
    });

    const rows = (events.length ? events : buildDefaultCalendar(source)).map(
      (event) => ({
        leagueId,
        season: target,
        key: event.key,
        title: event.title,
        phase: event.phase,
        description: event.description,
        startDate: this.shiftYear(event.startDate),
        endDate: event.endDate ? this.shiftYear(event.endDate) : null,
        // V8 item 1: an event's time of day carries forward with it.
        time: 'time' in event ? ((event.time as string | null) ?? null) : null,
        isApproximate: event.isApproximate,
        displayLabel: event.displayLabel
          ? this.shiftLabelYear(event.displayLabel)
          : null,
        isDefault: false,
      }),
    );

    await this.prisma.leagueCalendarEvent.createMany({ data: rows });
    return rows.length;
  }

  // Kept in UTC so a deadline does not move a day depending on the server.
  private shiftYear(date: Date) {
    const shifted = new Date(date);
    shifted.setUTCFullYear(shifted.getUTCFullYear() + 1);
    return shifted;
  }

  private shiftLabelYear(label: string) {
    return label.replace(/\b(19|20)\d{2}\b/, (year) =>
      String(Number(year) + 1),
    );
  }

  private async findCalendarEvent(leagueId: number, eventId: number) {
    const event = await this.prisma.leagueCalendarEvent.findUnique({
      where: { id: eventId },
    });

    // Checked against the league so an id from another league cannot be
    // reached by guessing.
    if (!event || event.leagueId !== leagueId) {
      throw new AppError(HttpStatus.NOT_FOUND, 'Calendar event not found.');
    }

    return event;
  }
}
