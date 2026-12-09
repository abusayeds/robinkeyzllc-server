import {
  Body,
  Controller,
  Get,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { LeagueAuth } from '../../common/decorators/league-auth.decorator';
import { sendResponse } from '../../utils/sendResponse';
import { leagueRole } from '../../utils/role';
import { DpeService } from './dpe.service';
import { DecideDpeDto, RequestDpeDto } from './dto/dpe.dto';

// V6 Part 4 and 3.8 — Disabled Player Exception requests.
@Controller('leagues/:leagueId/disabled-player-exceptions')
export class DpeController {
  constructor(private readonly dpe: DpeService) {}

  // Commissioner Settings: pending requests and the history.
  @Get()
  @LeagueAuth(leagueRole.commissioner, leagueRole.coCommissioner)
  async list(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
  ) {
    const data = await this.dpe.list(leagueId);
    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Disabled Player Exception requests retrieved successfully',
      data,
    });
  }

  // A team's own requests and exceptions. Any member of the league may see
  // them, like the rest of a team's cap sheet.
  @Get('teams/:teamId')
  @LeagueAuth()
  async forTeam(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('teamId', ParseIntPipe) teamId: number,
  ) {
    const data = await this.dpe.forTeam(leagueId, teamId);
    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Team Disabled Player Exceptions retrieved successfully',
      data,
    });
  }

  // What the exception would be worth, for the request form.
  @Get('teams/:teamId/players/:leaguePlayerId/preview')
  @LeagueAuth()
  async preview(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('teamId', ParseIntPipe) teamId: number,
    @Param('leaguePlayerId', ParseIntPipe) leaguePlayerId: number,
  ) {
    const data = await this.dpe.preview(leagueId, teamId, leaguePlayerId);
    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Disabled Player Exception preview retrieved successfully',
      data,
    });
  }

  @Post('teams/:teamId')
  @LeagueAuth()
  async request(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('teamId', ParseIntPipe) teamId: number,
    @CurrentUser('id') userId: number,
    @Body() payload: RequestDpeDto,
  ) {
    const data = await this.dpe.request(leagueId, teamId, userId, payload);
    sendResponse(res, {
      statusCode: HttpStatus.CREATED,
      success: true,
      message: 'Request sent to the commissioner',
      data,
    });
  }

  @Post(':id/approve')
  @LeagueAuth(leagueRole.commissioner, leagueRole.coCommissioner)
  async approve(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser('id') userId: number,
    @Body() payload: DecideDpeDto,
  ) {
    const data = await this.dpe.decide(
      leagueId,
      id,
      userId,
      true,
      payload.note,
    );
    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Disabled Player Exception approved',
      data,
    });
  }

  @Post(':id/deny')
  @LeagueAuth(leagueRole.commissioner, leagueRole.coCommissioner)
  async deny(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser('id') userId: number,
    @Body() payload: DecideDpeDto,
  ) {
    const data = await this.dpe.decide(
      leagueId,
      id,
      userId,
      false,
      payload.note,
    );
    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Disabled Player Exception denied',
      data,
    });
  }
}
