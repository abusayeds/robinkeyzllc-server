import {
  Body,
  Controller,
  Get,
  HttpStatus,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { Auth } from '../../common/decorators/auth.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { AppError } from '../../common/errors/appError';
import { role } from '../../utils/role';
import { sendResponse } from '../../utils/sendResponse';
import {
  AvoraListQueryDto,
  AvoraPlayerQueryDto,
  PayCurveQueryDto,
  SeasonQueryDto,
  UpdateAgentSettingsDto,
  UpdateRankingSettingsDto,
} from './dto/rankings.dto';
import { AvoraRankingsService } from './avora-rankings.service';
import { RankingsService } from './rankings.service';

// Rankings are global, like players. V6: Avora calculates them nightly; the
// Super Admin CSV import is gone (PDF page 11, item 13).
@Controller()
export class RankingsController {
  constructor(
    private readonly rankings: RankingsService,
    private readonly avora: AvoraRankingsService,
  ) {}

  // ------------------------------------------------------------------
  // V6 Phase 1: Avora rankings. Read by any signed-in user; settings and
  // manual runs are the Super Admin's.
  // ------------------------------------------------------------------

  @Get('rankings/avora')
  @Auth()
  async avoraList(@Res() res: Response, @Query() query: AvoraListQueryDto) {
    const data = await this.avora.list(query);
    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Avora rankings retrieved',
      data,
    });
  }

  @Get('rankings/avora/players/:playerId')
  @Auth()
  async avoraPlayer(
    @Res() res: Response,
    @Param('playerId', ParseIntPipe) playerId: number,
    @Query() query: AvoraPlayerQueryDto,
  ) {
    const data = await this.avora.player(playerId, query.preset);
    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Player ranking retrieved',
      data,
    });
  }

  @Get('rankings/avora/pay-curve')
  @Auth()
  async avoraPayCurve(@Res() res: Response, @Query() query: PayCurveQueryDto) {
    const data = await this.avora.payCurve(query.teams, query.cap);
    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Pay curve retrieved',
      data,
    });
  }

  @Get('rankings/avora/settings')
  @Auth(role.superAdmin)
  async avoraSettings(@Res() res: Response) {
    const settings = await this.avora.settings();
    const season = await this.avora.currentSeason();
    const data = {
      ...settings,
      categories: season === null ? null : await this.avora.categories(season),
      mode: await this.avora.mode(),
    };
    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Ranking settings retrieved',
      data,
    });
  }

  @Patch('rankings/avora/settings')
  @Auth(role.superAdmin)
  async updateAvoraSettings(
    @Res() res: Response,
    @Body() body: UpdateRankingSettingsDto,
    @CurrentUser('id') userId: number,
  ) {
    const data = await this.avora.updateSettings(body, userId);
    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Ranking settings saved',
      data,
    });
  }

  /** Runs tonight's job now: backfill if needed, lock or score. */
  @Post('rankings/avora/run')
  @Auth(role.superAdmin)
  async avoraRun(@Res() res: Response) {
    const data = await this.avora.nightly();
    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Avora rankings run finished',
      data,
    });
  }

  /** Locks a season by hand (defaults to the current one). */
  @Post('rankings/avora/lock')
  @Auth(role.superAdmin)
  async avoraLock(@Res() res: Response, @Query() query: SeasonQueryDto) {
    const season = query.season ?? (await this.avora.currentSeason());
    if (season === null || season === undefined) {
      throw new AppError(
        HttpStatus.FAILED_DEPENDENCY,
        'No NBA games have been synced yet, so there is no season to lock.',
      );
    }
    const data = await this.avora.lockSeason(season);
    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Season locked',
      data,
    });
  }

  /** Re-runs the launch backfill for the two seasons before this one. */
  @Post('rankings/avora/backfill')
  @Auth(role.superAdmin)
  async avoraBackfill(@Res() res: Response) {
    const data = await this.avora.rerunBackfill();
    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Backfill finished',
      data,
    });
  }

  @Get('player-agent/settings')
  @Auth(role.superAdmin)
  async settings(@Res() res: Response) {
    const data = await this.rankings.agentSettings();
    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Player agent settings retrieved',
      data,
    });
  }

  @Patch('player-agent/settings')
  @Auth(role.superAdmin)
  async updateSettings(
    @Res() res: Response,
    @Body() body: UpdateAgentSettingsDto,
    @CurrentUser('id') userId: number,
  ) {
    const data = await this.rankings.updateAgentSettings(body, userId);
    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Player agent settings saved',
      data,
    });
  }
}
