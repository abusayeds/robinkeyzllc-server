import {
  Body,
  Controller,
  Get,
  HttpStatus,
  Param,
  ParseIntPipe,
  Patch,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { LeagueAuth } from '../../common/decorators/league-auth.decorator';
import { sendResponse } from '../../utils/sendResponse';
import { leagueRole } from '../../utils/role';
import { EditContractDto } from './dto/edit-contract.dto';
import { EditPlayerServiceDto } from './dto/edit-player-service.dto';
import { SalaryOverviewDto } from './dto/salary-overview.dto';
import { SalaryService } from './salary.service';

@Controller('leagues/:leagueId/salaries')
export class SalaryController {
  constructor(private readonly salaryService: SalaryService) {}

  /** A commissioner corrects one contract from the Salary Management table. */
  @Patch('contracts/:contractId')
  @LeagueAuth(leagueRole.commissioner, leagueRole.coCommissioner)
  async editContract(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('contractId', ParseIntPipe) contractId: number,
    @Body() payload: EditContractDto,
  ) {
    const data = await this.salaryService.editContract(
      leagueId,
      contractId,
      payload.years,
    );

    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Contract updated successfully',
      data,
    });
  }

  /**
   * A commissioner corrects a player's bird years or his experience.
   *
   * Neither comes from the NBA feed: bird years are a league fact and
   * balldontlie publishes no experience field at all, so both are entered by
   * hand when the count AVORA works out is wrong.
   */
  @Patch('players/:leaguePlayerId/service')
  @LeagueAuth(leagueRole.commissioner, leagueRole.coCommissioner)
  async editPlayerService(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('leaguePlayerId', ParseIntPipe) leaguePlayerId: number,
    @Body() payload: EditPlayerServiceDto,
  ) {
    const data = await this.salaryService.editPlayerService(
      leagueId,
      leaguePlayerId,
      payload,
    );

    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Player service updated successfully',
      data,
    });
  }

  // V6: the dashboard's League finances card. Every member sees it.
  @Get('finances')
  @LeagueAuth()
  async finances(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
  ) {
    const data = await this.salaryService.finances(leagueId);

    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'League finances retrieved successfully',
      data,
    });
  }

  // Declared before the ':teamId' style routes would be, and before anything
  // that could read "outlook" as an id.
  @Get('outlook/:teamId')
  @LeagueAuth()
  async outlook(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('teamId', ParseIntPipe) teamId: number,
    @Query('seasons') seasons?: string,
  ) {
    // V6 (client notes page 39) — the Contracts page always asks for 7
    // seasons, whatever the pick-trading window; the Payroll Simulator asks
    // for none and gets the window.
    const span = Number(seasons);
    const data = await this.salaryService.outlook(
      leagueId,
      teamId,
      Number.isInteger(span) && span >= 1 && span <= 10 ? span : undefined,
    );

    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Payroll outlook retrieved successfully',
      data,
    });
  }

  // Cap figures are league-wide information: every member can see what each
  // team has committed, which is the point of a cap sheet.
  @Get()
  @LeagueAuth()
  async overview(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Query() query: SalaryOverviewDto,
  ) {
    const data = await this.salaryService.overview(leagueId, query.season);

    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Salaries retrieved successfully',
      data,
    });
  }
}
