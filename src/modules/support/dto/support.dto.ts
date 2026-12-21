import { SupportTicketStatus } from '@prisma/client';
import {
  ArrayMaxSize,
  IsArray,
  IsEnum,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';

/** Up to this many screenshots on one ticket. */
export const MAX_TICKET_IMAGES = 5;

export class CreateSupportTicketDto {
  @IsString()
  @MinLength(3)
  @MaxLength(150)
  subject!: string;

  @IsString()
  @MinLength(10)
  @MaxLength(5000)
  description!: string;

  /** Paths returned by POST /upload, e.g. /public/files/abc.png. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_TICKET_IMAGES)
  @IsString({ each: true })
  @Matches(/^\/public\/files\/[\w.-]+\.(png|jpe?g|webp|gif)$/i, {
    each: true,
    message: 'Each image must be a PNG, JPG, WEBP or GIF uploaded first.',
  })
  images?: string[];
}

export class UpdateSupportTicketDto {
  @IsOptional()
  @IsEnum(SupportTicketStatus)
  status?: SupportTicketStatus;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  adminNote?: string;
}

export class CreateSuggestionDto {
  @IsString()
  @MinLength(5)
  @MaxLength(3000)
  message!: string;
}
