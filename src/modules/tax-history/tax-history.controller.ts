import {
  Body,
  Controller,
  HttpStatus,
  Param,
  ParseIntPipe,
  Put,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { LeagueAuth } from '../../common/decorators/league-auth.decorator';
import { leagueRole } from '../../utils/role';
import { sendResponse } from '../../utils/sendResponse';
import { SaveTaxHistoryDto } from './dto/save-tax-history.dto';
import { TaxHistoryAdminService } from './tax-history-admin.service';

// V5 — the Repeat Taxpayer history editor on Salary Management. The Super
// Admin has the same edit power as the commissioner (LeagueAuth gives them
// the commissioner's role in every league).
@Controller('leagues/:leagueId/tax-history')
export class TaxHistoryController {
  constructor(private readonly taxHistory: TaxHistoryAdminService) {}

  @Put('teams/:teamId')
  @LeagueAuth(leagueRole.commissioner, leagueRole.coCommissioner)
  async save(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('teamId', ParseIntPipe) teamId: number,
    @CurrentUser('id') userId: number,
    @Body() payload: SaveTaxHistoryDto,
  ) {
    const data = await this.taxHistory.save(
      leagueId,
      teamId,
      payload.pills,
      userId,
    );

    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: data.loggedAsOverride
        ? 'Tax history saved and recorded in the league activity log'
        : 'Tax history saved',
      data,
    });
  }
}
