import { IsIn, IsNotEmpty, IsString } from 'class-validator';
export const MANAGEMENT_TYPES = {
  // V5: the Super Admin enters all four pages, Help & Support included, as
  // the AVORA default every league shows until it writes its own.
  HELP: 'help',
  ABOUT: 'about',
  TERMS: 'terms',
  PRIVACY: 'privacy',
} as const;

export type ManagementType =
  (typeof MANAGEMENT_TYPES)[keyof typeof MANAGEMENT_TYPES];

export class crateManagementDto {
  @IsString()
  @IsNotEmpty()
  description!: string;

  @IsString()
  @IsNotEmpty()
  @IsIn(Object.values(MANAGEMENT_TYPES), {
    message: `Type must be one of: ${Object.values(MANAGEMENT_TYPES).join(', ')}`,
  })
  type!: ManagementType;
}
