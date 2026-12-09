import { Type } from 'class-transformer';
import { IsEnum, IsInt, IsOptional, Min } from 'class-validator';
import { SignedVia } from '@prisma/client';

export class ClaimWaiverDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  teamId!: number;

  // Rule 10.13 — cap room or the exception the claim is paid with.
  @IsEnum(SignedVia)
  route!: SignedVia;
}

export class WireQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  teamId?: number;
}
