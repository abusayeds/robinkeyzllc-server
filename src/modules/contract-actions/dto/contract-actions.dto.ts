import { OptionDecision } from '@prisma/client';
import { IsEnum, IsIn } from 'class-validator';

export class TeamOptionDto {
  @IsEnum(OptionDecision)
  decision!: OptionDecision;
}

export class QualifyingOfferDto {
  @IsIn(['extend', 'withdraw'])
  mode!: 'extend' | 'withdraw';
}

export class SignDraftPickDto {
  @IsIn(['firstRound', 'threeYear', 'fourYear', 'twoWay'])
  structure!: 'firstRound' | 'threeYear' | 'fourYear' | 'twoWay';
}
