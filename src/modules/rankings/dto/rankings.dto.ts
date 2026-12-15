import { Transform, Type } from 'class-transformer';
import type { SeasonBlendPreset } from '@prisma/client';
import {
  Allow,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import type { RankBand } from '../rankings.rules';

export class ImportRankingsQueryDto {
  /** Check the file and return the preview, without writing anything. */
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true')
  @IsBoolean()
  dryRun?: boolean;
}

/**
 * The multipart body beside the file. `picks` is JSON text, because a
 * multipart field is a string: [{ "lineNumber": 4, "playerId": 123 }], with
 * playerId null to leave the row out.
 */
export class ImportRankingsBodyDto {
  @IsOptional()
  @IsString()
  picks?: string;
}

export class RankBandDto implements RankBand {
  @Type(() => Number)
  @IsNumber()
  fromRank!: number;

  // Null on the last band. Checked in full by rankTableProblems.
  @Allow()
  toRank!: number | null;

  // "max", "minimum" or a percent; checked in full by rankTableProblems.
  @Allow()
  value!: number | 'max' | 'minimum';
}

export class UpdateAgentSettingsDto {
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(50)
  dailyDropPct?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(50)
  rfaDailyDropPct?: number;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => RankBandDto)
  defaultRankTable?: RankBandDto[];

  // §18 numbers to tune: any subset of the Tuning object, merged over the
  // current values and checked in full by tuningProblems.
  @IsOptional()
  @Allow()
  tuning?: Record<string, unknown>;
}

// ------------------------------------------------------------------
// V6 Phase 1: Avora rankings.
// ------------------------------------------------------------------

export class AvoraListQueryDto {
  @IsOptional()
  @IsString()
  search?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  limit?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  offset?: number;
}

export class AvoraPlayerQueryDto {
  @IsOptional()
  @IsIn(['nbaStyle', 'balanced', 'conservative'])
  preset?: 'nbaStyle' | 'balanced' | 'conservative';
}

export class PayCurveQueryDto {
  @Type(() => Number)
  @IsInt()
  @Min(2)
  @Max(60)
  teams!: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  cap?: number;
}

export class PayAnchorDto {
  @Type(() => Number)
  @IsNumber()
  perTeam!: number;

  @Type(() => Number)
  @IsNumber()
  pct!: number;
}

export class UpdateRankingSettingsDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  poolSize?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  poolPasses?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  categoryCap?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  gameCutoff?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  noPriorGameCutoff?: number;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => PayAnchorDto)
  payCurve?: PayAnchorDto[];

  @IsOptional()
  @IsArray()
  @IsIn(['nbaStyle', 'balanced', 'conservative'], { each: true })
  enabledBlendPresets?: SeasonBlendPreset[];
}

export class SeasonQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1990)
  @Max(2100)
  season?: number;
}
