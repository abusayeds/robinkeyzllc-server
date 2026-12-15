import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsInt,
  IsOptional,
  Max,
  Min,
  ValidateIf,
} from 'class-validator';

/**
 * A commissioner correcting what the feed cannot supply.
 *
 * Bird years are a league fact — Rule 9.1 counts them from seasons under
 * contract in this league — so they live on `LeaguePlayer` and are edited per
 * league. Years of service is a fact about the player: V6 works it out from
 * his draft year (or first NBA season), and a commissioner's figure
 * overrides that until he sends `yearsOfServiceAuto` to go back to it.
 *
 * Any of them may be sent on its own.
 */
export class EditPlayerServiceDto {
  /** Rule 9.2 / V6 — Bird years have no maximum. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(40)
  birdYears?: number;

  /** Nobody has played more than about 23 seasons; 30 is room to spare. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(30)
  yearsOfService?: number;

  /** V6 — drop the override and use the automatic figure again. */
  @IsOptional()
  @IsBoolean()
  yearsOfServiceAuto?: boolean;

  /**
   * Rule 9.1 — the team his bird years were earned under.
   *
   * Null clears it, which is a real answer and not the same as leaving the
   * field out: a player signed off the street has no rights for anyone to
   * hold, and somebody has to be able to say so.
   */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @Type(() => Number)
  @IsInt()
  @Min(1)
  birdRightsTeamId?: number | null;
}
