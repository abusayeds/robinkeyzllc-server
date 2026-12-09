import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import { ContractType, DfaFunding, DfaGroupMode } from '@prisma/client';
import { TradeAssetDto } from '../../trade/dto/propose-trade.dto';

export class BoardQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  teamId?: number;
}

export class NewGroupDto {
  @IsEnum(DfaGroupMode)
  mode!: DfaGroupMode;

  @IsIn(['confirm', 'pass'])
  timeoutDefault!: 'confirm' | 'pass';
}

/** One offer to a free agent, as the offer screen sends it (§20). */
export class OfferDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  leaguePlayerId!: number;

  @IsEnum(DfaFunding)
  funding!: DfaFunding;

  @IsEnum(ContractType)
  contractType!: ContractType;

  // The salary per year, Year 1 first. Five years at most.
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(5)
  @Type(() => Number)
  @IsInt({ each: true })
  @Min(0, { each: true })
  salaries!: number[];

  @IsOptional()
  @IsIn(['flat', 'rising', 'declining', 'custom'])
  shape?: 'flat' | 'rising' | 'declining' | 'custom';

  // 0-8% in 1% steps.
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(8)
  changePct?: number;

  @IsOptional()
  @IsBoolean()
  playerOption?: boolean;

  @IsOptional()
  @IsBoolean()
  teamOption?: boolean;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5)
  @Type(() => Number)
  @IsInt({ each: true })
  @Min(0, { each: true })
  guaranteedAmounts?: number[];

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  groupId?: number | null;

  @IsOptional()
  @ValidateNested()
  @Type(() => NewGroupDto)
  newGroup?: NewGroupDto | null;

  @IsOptional()
  @IsBoolean()
  confirmSwitchRoute?: boolean;

  @IsOptional()
  @IsBoolean()
  final?: boolean;
}

export class UpdateGroupDto {
  @IsOptional()
  @IsEnum(DfaGroupMode)
  mode?: DfaGroupMode;

  @IsOptional()
  @IsIn(['confirm', 'pass'])
  timeoutDefault?: 'confirm' | 'pass';

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(3)
  @Type(() => Number)
  @IsInt({ each: true })
  order?: number[];
}

export class ReorderGroupsDto {
  @IsArray()
  @Type(() => Number)
  @IsInt({ each: true })
  order!: number[];
}

export class ConfirmDto {
  @IsBoolean()
  confirm!: boolean;
}

export class AcknowledgeDto {
  @IsOptional()
  @IsBoolean()
  acknowledge?: boolean;
}

export class MatchDto {
  @IsBoolean()
  match!: boolean;
}

export class ExtensionDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(5)
  @Type(() => Number)
  @IsInt({ each: true })
  @Min(0, { each: true })
  salaries!: number[];

  @IsOptional()
  @IsBoolean()
  playerOption?: boolean;

  @IsOptional()
  @IsBoolean()
  teamOption?: boolean;
}

export class SignAndTradeDto {
  @ValidateNested()
  @Type(() => OfferDto)
  offer!: OfferDto;

  // What Team B sends Team A in return (may be empty: picks, cash-free).
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => TradeAssetDto)
  package!: TradeAssetDto[];
}

export class ReviseSignAndTradeDto {
  @ValidateNested()
  @Type(() => OfferDto)
  offer!: OfferDto;
}

export class TradeConflictsDto {
  @IsArray()
  @ArrayMaxSize(40)
  @ValidateNested({ each: true })
  @Type(() => TradeAssetDto)
  assets!: TradeAssetDto[];

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  tradeId?: number;
}

export class ResolveConflictsDto {
  @IsArray()
  @ArrayMinSize(1)
  @Type(() => Number)
  @IsInt({ each: true })
  offerIds!: number[];
}
