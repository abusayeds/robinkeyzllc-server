import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsEnum,
  IsIn,
  IsInt,
  IsISO8601,
  IsOptional,
  Max,
  Min,
} from 'class-validator';
import { ContractOptionType, ContractType, SignedVia } from '@prisma/client';

export class SubmitOfferDto {
  /**
   * Appendix B item 7 — the owner's ranking input.
   *
   * Recorded, not acted on: the rule that turns a rank into a starting
   * salary is the one the rule book leaves undefined.
   */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  rank?: number;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  leaguePlayerId!: number;

  // The CBA caps a contract at five years; nothing here needs to allow more.
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(5)
  years!: number;

  @Type(() => Number)
  @IsInt()
  @Min(0)
  firstYearSalary!: number;

  /** Whole percent of the first year added to each later season. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(8)
  raisePct?: number;

  // V6 5.1: 10-day contracts are offered through Dynamic Free Agency only.
  @IsOptional()
  @IsEnum(ContractType)
  @IsIn(Object.values(ContractType).filter((t) => t !== ContractType.tenDay), {
    message: 'A 10-day contract is offered from the free agency offer screen.',
  })
  contractType?: ContractType;

  @IsOptional()
  @IsEnum(SignedVia)
  signedVia?: SignedVia;

  /**
   * Rule 10.6 — a player or team option on the final season.
   *
   * Rejected on a one-year deal in the service, where the length is known:
   * the rule puts an option on the final year of a contract, which on a
   * one-year deal would be the only year.
   */
  @IsOptional()
  @IsEnum(ContractOptionType)
  finalYearOption?: ContractOptionType;

  /**
   * Rule 10.1 — what each season is guaranteed for, in season order.
   *
   * Only read for a partially guaranteed offer. The length has to match
   * `years` and each figure has to fit inside that season's salary; both are
   * checked in the service, where the salaries are known.
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5)
  @Type(() => Number)
  @IsInt({ each: true })
  @Min(0, { each: true })
  guaranteedAmounts?: number[];

  @IsOptional()
  @IsISO8601()
  expiresAt?: string;
}
