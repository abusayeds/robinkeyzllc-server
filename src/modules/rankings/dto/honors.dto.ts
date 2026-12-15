import { HonorType } from '@prisma/client';
import { Type } from 'class-transformer';
import { IsEnum, IsInt, IsOptional, IsString, Max, Min } from 'class-validator';

/** A commissioner's prior honor (player, honor, season). */
export class AddPriorHonorDto {
  @Type(() => Number)
  @IsInt()
  playerId!: number;

  /** The season's starting year: 2024 means 2024-25. */
  @Type(() => Number)
  @IsInt()
  @Min(1946)
  @Max(2100)
  season!: number;

  @IsEnum(HonorType)
  honor!: HonorType;

  /** All-Category only: pts, fg3m, reb, ast, stl, blk, fgPct or ftPct. */
  @IsOptional()
  @IsString()
  category?: string;
}
