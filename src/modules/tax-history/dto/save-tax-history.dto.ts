import { Type } from 'class-transformer';
import { TaxSeasonStatus } from '@prisma/client';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsEnum,
  IsInt,
  IsOptional,
  Min,
  ValidateNested,
} from 'class-validator';

export class TaxHistoryPillDto {
  @Type(() => Number)
  @IsInt()
  @Min(2000)
  seasonStartYear!: number;

  /** Null clears the season: nothing is known for it. */
  @IsOptional()
  @IsEnum(TaxSeasonStatus)
  status!: TaxSeasonStatus | null;
}

/** V5 — one team's four Repeat Taxpayer pills, as the editor saves them. */
export class SaveTaxHistoryDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(4)
  @ValidateNested({ each: true })
  @Type(() => TaxHistoryPillDto)
  pills!: TaxHistoryPillDto[];
}
