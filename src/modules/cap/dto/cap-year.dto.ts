import { Type } from 'class-transformer';
import { IsInt, Min } from 'class-validator';

/**
 * Rule 2.3 — the figures the Super Admin enters each league year.
 *
 * V5: the average player salary is no longer one of them. Each league works
 * out its own from its own contracts (AverageSalaryService).
 */
export class CapYearDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  salaryCap!: number;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  luxuryTax!: number;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  firstApron!: number;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  secondApron!: number;
}
