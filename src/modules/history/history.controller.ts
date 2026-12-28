import {
  Controller,
  Get,
  HttpStatus,
  Param,
  ParseEnumPipe,
  ParseIntPipe,
  Res,
} from '@nestjs/common';
import { ArchiveSection } from '@prisma/client';
import type { Response } from 'express';
import { CurrentLeague } from '../../common/decorators/current-league.decorator';
import { LeagueAuth } from '../../common/decorators/league-auth.decorator';
import { sendResponse } from '../../utils/sendResponse';
import { HistoryService } from './history.service';

/**
 * V8 item 4: the league's history archive. Read only: nothing in it can be
 * edited, so there is no write route.
 */
@Controller('leagues/:leagueId/history')
export class HistoryController {
  constructor(private readonly history: HistoryService) {}

  @Get()
  @LeagueAuth()
  async seasons(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
  ) {
    const data = await this.history.seasons(leagueId);
    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'League history retrieved successfully',
      data,
    });
  }

  @Get('players/:playerId')
  @LeagueAuth()
  async player(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('playerId', ParseIntPipe) playerId: number,
  ) {
    const data = await this.history.player(leagueId, playerId);
    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Player history retrieved successfully',
      data,
    });
  }

  @Get(':season/:section')
  @LeagueAuth()
  async section(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('season', ParseIntPipe) season: number,
    @Param('section', new ParseEnumPipe(ArchiveSection))
    section: ArchiveSection,
    @CurrentLeague('canManageLeague') canManageLeague: boolean,
  ) {
    const data = await this.history.section(
      leagueId,
      season,
      section,
      canManageLeague,
    );
    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'League history retrieved successfully',
      data,
    });
  }
}
