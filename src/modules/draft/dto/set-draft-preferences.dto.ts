import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsOptional,
  Min,
} from 'class-validator';

/**
 * V7 item 24 — an owner's own settings for a draft: the Auto Pick switch and
 * the queue Avora picks from. Either may be sent alone.
 */
export class SetDraftPreferencesDto {
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true')
  @IsBoolean()
  autoPick?: boolean;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @Type(() => Number)
  @IsInt({ each: true })
  @Min(1, { each: true })
  queue?: number[];
}
