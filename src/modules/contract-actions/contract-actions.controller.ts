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
import { leagueRole } from '../../utils/role';
import { sendResponse } from '../../utils/sendResponse';
import { SubmitOfferDto } from '../free-agency/dto/submit-offer.dto';
import { ContractActionsService } from './contract-actions.service';
import {
  QualifyingOfferDto,
  SignDraftPickDto,
  TeamOptionDto,
} from './dto/contract-actions.dto';

// V6 Part 3 — the Contracts page action menu.
@Controller('leagues/:leagueId/contract-actions')
export class ContractActionsController {
  constructor(private readonly actions: ContractActionsService) {}

  private ok(res: Response, message: string, data: unknown) {
    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message,
      data,
    });
  }

  // Each player's menu. Empty for anyone but the team's owner and co-owner.
  @Get('teams/:teamId')
  @LeagueAuth()
  async menu(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('teamId', ParseIntPipe) teamId: number,
    @CurrentUser('id') userId: number,
  ) {
    this.ok(
      res,
      'Contract actions retrieved successfully',
      await this.actions.forTeam(leagueId, teamId, userId),
    );
  }

  @Post('teams/:teamId/players/:leaguePlayerId/team-option')
  @LeagueAuth()
  async teamOption(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('teamId', ParseIntPipe) teamId: number,
    @Param('leaguePlayerId', ParseIntPipe) leaguePlayerId: number,
    @CurrentUser('id') userId: number,
    @Body() body: TeamOptionDto,
  ) {
    const data = await this.actions.decideOption(
      leagueId,
      teamId,
      leaguePlayerId,
      userId,
      body.decision,
    );
    this.ok(
      res,
      body.decision === 'exercised'
        ? 'Team option exercised'
        : 'Team option declined',
      data,
    );
  }

  @Post('teams/:teamId/players/:leaguePlayerId/qualifying-offer')
  @LeagueAuth()
  async qualifyingOffer(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('teamId', ParseIntPipe) teamId: number,
    @Param('leaguePlayerId', ParseIntPipe) leaguePlayerId: number,
    @CurrentUser('id') userId: number,
    @Body() body: QualifyingOfferDto,
  ) {
    const data = await this.actions.qualifyingOffer(
      leagueId,
      teamId,
      leaguePlayerId,
      userId,
      body.mode,
    );
    this.ok(
      res,
      body.mode === 'extend'
        ? 'Qualifying offer extended'
        : 'Qualifying offer withdrawn',
      data,
    );
  }

  // The player accepts his qualifying offer. Recorded by a commissioner, as
  // with every other signing.
  @Post('players/:leaguePlayerId/qualifying-offer/accept')
  @LeagueAuth(leagueRole.commissioner, leagueRole.coCommissioner)
  async acceptQualifyingOffer(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('leaguePlayerId', ParseIntPipe) leaguePlayerId: number,
  ) {
    this.ok(
      res,
      'Qualifying offer accepted',
      await this.actions.acceptQualifyingOffer(leagueId, leaguePlayerId),
    );
  }

  @Post('teams/:teamId/players/:leaguePlayerId/convert')
  @LeagueAuth()
  async convert(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('teamId', ParseIntPipe) teamId: number,
    @Param('leaguePlayerId', ParseIntPipe) leaguePlayerId: number,
    @CurrentUser('id') userId: number,
    @Body() body: SubmitOfferDto,
  ) {
    this.ok(
      res,
      'Converted to a standard contract',
      await this.actions.convert(
        leagueId,
        teamId,
        leaguePlayerId,
        userId,
        body,
      ),
    );
  }

  @Get('teams/:teamId/players/:leaguePlayerId/draft-pick')
  @LeagueAuth()
  async draftPickOptions(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('teamId', ParseIntPipe) teamId: number,
    @Param('leaguePlayerId', ParseIntPipe) leaguePlayerId: number,
  ) {
    this.ok(
      res,
      'Draft pick contracts retrieved successfully',
      await this.actions.draftPickOptions(leagueId, teamId, leaguePlayerId),
    );
  }

  @Post('teams/:teamId/players/:leaguePlayerId/draft-pick')
  @LeagueAuth()
  async signDraftPick(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('teamId', ParseIntPipe) teamId: number,
    @Param('leaguePlayerId', ParseIntPipe) leaguePlayerId: number,
    @CurrentUser('id') userId: number,
    @Body() body: SignDraftPickDto,
  ) {
    this.ok(
      res,
      'Draft pick signed',
      await this.actions.signDraftPick(
        leagueId,
        teamId,
        leaguePlayerId,
        userId,
        body.structure,
      ),
    );
  }

  // Settles passed option deadlines and lapsed offer sheets now, rather than
  // at the next hourly run.
  @Post('run-deadlines')
  @LeagueAuth(leagueRole.commissioner, leagueRole.coCommissioner)
  async runDeadlines(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
  ) {
    this.ok(
      res,
      'Deadlines settled',
      await this.actions.runDeadlines(leagueId),
    );
  }
}
