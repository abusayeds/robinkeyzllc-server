import { OptionDecision } from '@prisma/client';
import { IsEnum, IsIn } from 'class-validator';

export class TeamOptionDto {
  @IsEnum(OptionDecision)
  decision!: OptionDecision;
}

// Dynamic FA (spec §9): issuing a qualifying offer is final, so there is no
// withdraw mode.
export class QualifyingOfferDto {
  @IsIn(['extend'])
  mode!: 'extend';
}

export class SignDraftPickDto {
  @IsIn(['firstRound', 'threeYear', 'fourYear', 'twoWay'])
  structure!: 'firstRound' | 'threeYear' | 'fourYear' | 'twoWay';
}
