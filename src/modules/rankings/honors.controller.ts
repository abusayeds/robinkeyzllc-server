import {
  Body,
  Controller,
  Delete,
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
import { leagueRole } from '../../utils/role';
import { sendResponse } from '../../utils/sendResponse';
import { AddPriorHonorDto } from './dto/honors.dto';
import { HonorsService } from './honors.service';

// V6 Phase 3: honors as a league sees them (PDF page 8).
@Controller('leagues/:leagueId')
export class HonorsController {
  constructor(private readonly honors: HonorsService) {}

  /** The player card's Awards tab. */
  @Get('players/:playerId/honors')
  @LeagueAuth()
  async awards(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('playerId', ParseIntPipe) playerId: number,
  ) {
    const data = await this.honors.awards(playerId, leagueId);
    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Player honors retrieved',
      data,
    });
  }

  @Get('prior-honors')
  @LeagueAuth()
  async listPrior(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
  ) {
    const data = await this.honors.listPrior(leagueId);
    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Prior honors retrieved',
      data,
    });
  }

  @Post('prior-honors')
  @LeagueAuth(leagueRole.commissioner, leagueRole.coCommissioner)
  async addPrior(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @CurrentUser('id') userId: number,
    @Body() payload: AddPriorHonorDto,
  ) {
    const data = await this.honors.addPrior(leagueId, userId, payload);
    sendResponse(res, {
      statusCode: HttpStatus.CREATED,
      success: true,
      message: 'Prior honor added',
      data,
    });
  }

  @Delete('prior-honors/:id')
  @LeagueAuth(leagueRole.commissioner, leagueRole.coCommissioner)
  async removePrior(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('id', ParseIntPipe) id: number,
  ) {
    const data = await this.honors.removePrior(leagueId, id);
    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Prior honor removed',
      data,
    });
  }
}
