import { Type } from 'class-transformer';
import {
  DfaFaCloses,
  FreeAgencyStyle,
  HardCapThreshold,
  LeagueSetupMode,
  SeasonBlendPreset,
  WaiverPriorityMode,
} from '@prisma/client';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsISO8601,
  IsNumber,
  IsOptional,
  Max,
  Min,
} from 'class-validator';

const MAX_MONEY = 2_000_000_000;
const MAX_ROSTER = 60;
const MAX_SLOT = 30;

export class UpdateLeagueSettingsDto {
  @IsOptional()
  @IsEnum(LeagueSetupMode)
  setupMode?: LeagueSetupMode;

  @IsOptional()
  @IsEnum(FreeAgencyStyle)
  freeAgencyStyle?: FreeAgencyStyle;

  /** Dynamic FA: the moratorium opens 72 hours before free agency (or 48). */
  @IsOptional()
  @Type(() => Number)
  @IsIn([48, 72])
  moratoriumHours?: number;

  /** Dynamic FA: free agency closes when the fantasy playoffs start, or at the trade deadline. */
  @IsOptional()
  @IsEnum(DfaFaCloses)
  faCloses?: DfaFaCloses;

  @IsOptional()
  @IsBoolean()
  salaryMatching?: boolean;

  @IsOptional()
  @IsBoolean()
  apronRules?: boolean;

  @IsOptional()
  @IsBoolean()
  allowTradeExceptions?: boolean;

  @IsOptional()
  @IsBoolean()
  allowTradingTradeExceptions?: boolean;

  @IsOptional()
  @IsBoolean()
  allowDraftPickTrading?: boolean;

  /** Rule 12.1 — how many drafts ahead a pick may be traded. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(10)
  pickTradingWindowDrafts?: number;

  /**
   * V8 item 5 — the lottery size the Lottery protected level equals. Null is
   * by league size; 0 means the draft order is by standings, no lottery.
   */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(59)
  lotteryTeams?: number | null;

  /** V8 item 5 — "Block protections at the bottom of the lottery". */
  @IsOptional()
  @IsBoolean()
  blockBottomLotteryProtections?: boolean;

  /** V8 item 5 — the heaviest protection allowed. Null is half the league. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(59)
  maxPickProtection?: number | null;

  @IsOptional()
  @IsBoolean()
  commissionerTradeApproval?: boolean;

  /**
   * V5 — the commissioner's import deadline, as an ISO date. Until it passes
   * the Repeat Taxpayer history is setup data; after it, a change is an
   * override posted to the league activity log. Null clears it.
   */
  @IsOptional()
  @IsISO8601()
  importDeadline?: string | null;

  /**
   * How much the cap is assumed to grow each league year nobody has entered
   * figures for, as a whole percent. Capped at 25: a projection beyond that
   * is not a forecast, and a typo of 700 would draw a contracts page nobody
   * can read.
   */
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(25)
  capGrowthPct?: number;

  /**
   * V6: how a player's last three seasons are blended into his contract
   * value. Only presets the Super Admin has enabled are accepted.
   */
  @IsOptional()
  @IsEnum(SeasonBlendPreset)
  seasonBlendPreset?: SeasonBlendPreset;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1_000_000)
  @Max(MAX_MONEY)
  salaryCap?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(MAX_MONEY)
  minPlayerSalary?: number;

  @IsOptional()
  @IsBoolean()
  hardCapEnabled?: boolean;

  @IsOptional()
  @IsEnum(HardCapThreshold)
  hardCapThreshold?: HardCapThreshold;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_ROSTER)
  minRosterSize?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_ROSTER)
  maxRosterSize?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(MAX_ROSTER)
  maxTwoWay?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(MAX_SLOT)
  slotGuard?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(MAX_SLOT)
  slotForward?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(MAX_SLOT)
  slotCenter?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(MAX_SLOT)
  slotFlex?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(MAX_SLOT)
  slotBench?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(MAX_SLOT)
  slotIr?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(240)
  pregameLockMinutes?: number;

  /** Rule 10.13 — how long a waived player stays on waivers, in hours. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(168)
  waiverPeriodHours?: number;

  /** Rule 2.8 — reverse standings, or the commissioner's own order. */
  @IsOptional()
  @IsEnum(WaiverPriorityMode)
  waiverPriority?: WaiverPriorityMode;

  /** Team ids, highest priority first. Used in custom mode. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(60)
  @Type(() => Number)
  @IsInt({ each: true })
  waiverOrder?: number[];
}
