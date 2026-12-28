import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import {
  PickChoiceMode,
  PickProtectionOutcome,
  TradeAssetKind,
  TradeTakeIn,
} from '@prisma/client';

export class ProtectionStepDto {
  @Type(() => Number)
  @IsInt()
  @Min(2000)
  @Max(2100)
  year!: number;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(60)
  topN!: number;
}

export class ProtectionStepsDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => ProtectionStepDto)
  steps!: ProtectionStepDto[];

  @IsIn(['convert', 'unprotected', 'gone'])
  then!: 'convert' | 'unprotected' | 'gone';
}

export class SecondRoundDto {
  @Type(() => Number)
  @IsInt()
  @Min(2000)
  @Max(2100)
  year!: number;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  pickId!: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(60)
  topN?: number | null;
}

export class TradeAssetDto {
  @IsEnum(TradeAssetKind)
  kind!: TradeAssetKind;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  fromTeamId!: number;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  toTeamId!: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  leaguePlayerId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  tradeExceptionId?: number;

  // Article 12 — a future pick is an asset in its own right in a dynasty
  // league. Whether this particular one may move is Rule 12.11's question,
  // and the service asks it rather than trusting the client.
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  draftPickId?: number;

  // Rule 12.5 — the pick changes hands only if it falls outside the top N of
  // its round. Left out, or zero, means unprotected. The ceiling is the first
  // round's own size, which the service checks against the league's settings.
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(60)
  protectedTopN?: number;

  // Rule 12.6 — what happens in the year the protection holds. Required once
  // a protection is set, because a protection with no outcome leaves the
  // obligation undefined.
  @IsOptional()
  @IsEnum(PickProtectionOutcome)
  protectionOutcome?: PickProtectionOutcome;

  // Rule 12.7 — a rollover must name the year the pick finally conveys
  // unprotected.
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(2000)
  @Max(2100)
  protectionFinalYear?: number;

  @IsOptional()
  @IsString()
  @MaxLength(280)
  protectionNote?: string;

  // V6 6.1 — a rollover may carry a different protection into the drafts it
  // rolls into. Left out means the same protection.
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(60)
  rolloverTopN?: number;

  // V6 6.1 — a conversion turns into one or more second-round picks.
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(4)
  convertSecondRounds?: number;

  // V6 6.2 — a conditional pick: it conveys the year after this protected
  // pick (the team's own first the draft before) conveys.
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  conveysAfterPickId?: number;

  // V8 item 5 — "protection changes each year": the later years and what
  // happens after the last one. Checked by the service.
  @IsOptional()
  @ValidateNested()
  @Type(() => ProtectionStepsDto)
  protectionSteps?: ProtectionStepsDto;

  // V8 item 5 — the 2nd round picks a conversion turns into, 1 to 4.
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(4)
  @ValidateNested({ each: true })
  @Type(() => SecondRoundDto)
  secondRounds?: SecondRoundDto[];

  // V8 item 5 — a swap: the receiver's pick this pick may be swapped with,
  // and the swap protection (no swap if this pick lands in the top N).
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  swapWithPickId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(60)
  swapTopN?: number;

  // V8 item 5 — kind pickChoice: the better or worse of 2-3 picks.
  @IsOptional()
  @IsEnum(PickChoiceMode)
  choiceMode?: PickChoiceMode;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(3)
  @IsInt({ each: true })
  @Type(() => Number)
  choicePickIds?: number[];

  // V6 5.2 — the receiving team takes this player in with one of its salary
  // exceptions instead of matching salary. Left out means salary matching.
  @IsOptional()
  @IsEnum(TradeTakeIn)
  takeInWith?: TradeTakeIn;

  // Which Disabled Player Exception, when takeInWith is disabledPlayer.
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  takeInDpeId?: number;
}

export class ProposeTradeDto {
  @IsArray()
  @ArrayMinSize(1)
  // A cap so one request cannot try to move a whole league at once.
  @ArrayMaxSize(40)
  @ValidateNested({ each: true })
  @Type(() => TradeAssetDto)
  assets!: TradeAssetDto[];

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  message?: string;
}
