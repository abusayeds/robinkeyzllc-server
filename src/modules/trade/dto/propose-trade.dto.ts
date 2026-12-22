import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import {
  PickProtectionOutcome,
  TradeAssetKind,
  TradeTakeIn,
} from '@prisma/client';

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
