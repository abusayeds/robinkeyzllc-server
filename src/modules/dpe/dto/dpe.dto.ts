import { Type } from 'class-transformer';
import {
  IsDateString,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export class RequestDpeDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  leaguePlayerId!: number;

  @IsString()
  @MinLength(3)
  @MaxLength(1000)
  injuryDetails!: string;

  // The day he was hurt.
  @IsDateString()
  injuryDate!: string;
}

export class DecideDpeDto {
  // An optional note to the team.
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string | null;
}
