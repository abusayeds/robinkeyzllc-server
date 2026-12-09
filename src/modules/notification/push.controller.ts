import { Body, Controller, Delete, Get, HttpStatus, Post, Query, Res } from '@nestjs/common';
import { Type } from 'class-transformer';
import { IsOptional, IsString, MaxLength, ValidateNested } from 'class-validator';
import type { Response } from 'express';
import { sendResponse } from 'src/utils/sendResponse';
import { Auth } from '../../common/decorators/auth.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { PushService } from './push.service';

class PushKeysDto {
  @IsString()
  @MaxLength(200)
  p256dh!: string;

  @IsString()
  @MaxLength(100)
  auth!: string;
}

export class PushSubscribeDto {
  @IsString()
  @MaxLength(1000)
  endpoint!: string;

  @ValidateNested()
  @Type(() => PushKeysDto)
  keys!: PushKeysDto;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  userAgent?: string;
}

export class PushEndpointDto {
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  endpoint?: string;
}

/** Spec §14 web push: one subscription per device, switched on per device. */
@Controller('push')
export class PushController {
  constructor(private readonly push: PushService) {}

  @Get('public-key')
  @Auth()
  publicKey(@Res() res: Response) {
    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Push key',
      data: this.push.publicKey(),
    });
  }

  @Get('status')
  @Auth()
  async status(
    @Res() res: Response,
    @CurrentUser('id') userId: number,
    @Query() query: PushEndpointDto,
  ) {
    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Push status',
      data: await this.push.status(userId, query.endpoint),
    });
  }

  @Post('subscriptions')
  @Auth()
  async subscribe(
    @Res() res: Response,
    @CurrentUser('id') userId: number,
    @Body() body: PushSubscribeDto,
  ) {
    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Push notifications are on for this device',
      data: await this.push.subscribe(userId, body),
    });
  }

  @Delete('subscriptions')
  @Auth()
  async unsubscribe(
    @Res() res: Response,
    @CurrentUser('id') userId: number,
    @Body() body: PushEndpointDto,
  ) {
    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Push notifications are off for this device',
      data: await this.push.unsubscribe(userId, body.endpoint ?? ''),
    });
  }

  @Post('test')
  @Auth()
  async test(@Res() res: Response, @CurrentUser('id') userId: number) {
    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Test push sent',
      data: await this.push.test(userId),
    });
  }
}
