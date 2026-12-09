import {
  Body,
  Controller,
  Get,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { LeagueAuth } from '../../common/decorators/league-auth.decorator';
import { sendResponse } from '../../utils/sendResponse';
import { leagueRole } from '../../utils/role';
import { ClaimWaiverDto, WireQueryDto } from './dto/waivers.dto';
import { WaiversService } from './waivers.service';

// Rule 10.13 — the waiver wire and claims.
@Controller('leagues/:leagueId/waivers')
export class WaiversController {
  constructor(private readonly waivers: WaiversService) {}

  // Everyone on waivers, and for the given team which routes would work.
  @Get()
  @LeagueAuth()
  async wire(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @CurrentUser('id') userId: number,
    @Query() query: WireQueryDto,
  ) {
    const data = await this.waivers.wire(leagueId, userId, query.teamId);
    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Waiver wire retrieved successfully',
      data,
    });
  }

  // Rule 2.8 — the waiver order.
  @Get('priority')
  @LeagueAuth()
  async priority(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
  ) {
    const data = await this.waivers.priority(leagueId);
    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Waiver priority retrieved successfully',
      data,
    });
  }

  @Post(':waiverId/claims')
  @LeagueAuth()
  async claim(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('waiverId', ParseIntPipe) waiverId: number,
    @CurrentUser('id') userId: number,
    @Body() payload: ClaimWaiverDto,
  ) {
    const data = await this.waivers.claim(
      leagueId,
      waiverId,
      payload.teamId,
      payload.route,
      userId,
    );
    sendResponse(res, {
      statusCode: HttpStatus.CREATED,
      success: true,
      message: `Claim on ${data.playerName} submitted`,
      data,
    });
  }

  @Post('claims/:claimId/withdraw')
  @LeagueAuth()
  async withdraw(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('claimId', ParseIntPipe) claimId: number,
    @CurrentUser('id') userId: number,
  ) {
    const data = await this.waivers.withdraw(leagueId, claimId, userId);
    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: `Claim on ${data.playerName} withdrawn`,
      data,
    });
  }

  // A commissioner can end every due waiver period now instead of waiting
  // for the five-minute job. Nothing ends early: only periods already over.
  @Post('process')
  @LeagueAuth(leagueRole.commissioner, leagueRole.coCommissioner)
  async process(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
  ) {
    const data = await this.waivers.processDue(leagueId);
    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Waivers processed',
      data,
    });
  }
}
