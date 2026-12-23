import {
  Body,
  Controller,
  Get,
  HttpStatus,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Put,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { LeagueAuth } from '../../common/decorators/league-auth.decorator';
import { leagueRole } from '../../utils/role';
import { sendResponse } from '../../utils/sendResponse';
import { DfaDecisionsService } from './dfa-decisions.service';
import { DfaExtensionsService } from './dfa-extensions.service';
import { DfaJobsService } from './dfa-jobs.service';
import { DfaMarketService } from './dfa-market.service';
import { DfaOffersService } from './dfa-offers.service';
import { DfaSigningService } from './dfa-signing.service';
import { DfaTradesService } from './dfa-trades.service';
import { DfaViewsService } from './dfa-views.service';
import {
  AcknowledgeDto,
  BoardQueryDto,
  ConfirmDto,
  ExtensionDto,
  MatchDto,
  OfferDto,
  ReorderGroupsDto,
  ResolveConflictsDto,
  ReviseSignAndTradeDto,
  SignAndTradeDto,
  TradeConflictsDto,
  UpdateGroupDto,
} from './dto/dfa.dto';

function ok(
  res: Response,
  data: unknown,
  message: string,
  statusCode = HttpStatus.OK,
) {
  sendResponse(res, { statusCode, success: true, message, data });
}

/**
 * Dynamic Free Agency. Every team route checks that the signed-in user owns
 * or co-owns that team; nobody, commissioner included, sees another team's
 * live offers (§15).
 */
@Controller('leagues/:leagueId/dfa')
export class DynamicFaController {
  constructor(
    private readonly views: DfaViewsService,
    private readonly offers: DfaOffersService,
    private readonly signing: DfaSigningService,
    private readonly decisions: DfaDecisionsService,
    private readonly extensions: DfaExtensionsService,
    private readonly trades: DfaTradesService,
    private readonly jobs: DfaJobsService,
    private readonly market: DfaMarketService,
  ) {}

  // ---------------------------------------------------------------------------
  // League-wide
  // ---------------------------------------------------------------------------

  /**
   * V7 item 14 — the player card's contract value zone: "bargain", "fair"
   * or "overpaid", or null. Never the value or the ratio.
   */
  @Get('contract-value/:playerId')
  @LeagueAuth()
  async contractValue(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('playerId', ParseIntPipe) playerId: number,
  ) {
    ok(
      res,
      { zone: await this.market.contractValue(leagueId, playerId) },
      'Contract value retrieved',
    );
  }

  @Get('status')
  @LeagueAuth()
  async status(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
  ) {
    ok(res, await this.views.status(leagueId), 'Free agency status retrieved');
  }

  /** Every player on the market: asking range, breakdown card, rank, and the team's own offer. */
  @Get('board')
  @LeagueAuth()
  async board(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @CurrentUser('id') userId: number,
    @Query() q: BoardQueryDto,
  ) {
    ok(
      res,
      await this.views.board(leagueId, userId, q.teamId ?? null),
      'Free agents retrieved',
    );
  }

  /** V6 5.1: the team ends its 10-day contract early. */
  @Post('ten-day/:contractId/end')
  @LeagueAuth()
  async endTenDay(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('contractId', ParseIntPipe) contractId: number,
    @CurrentUser('id') userId: number,
  ) {
    ok(
      res,
      await this.signing.releaseTenDay(leagueId, contractId, userId),
      '10-day contract ended',
    );
  }

  @Get('signed')
  @LeagueAuth()
  async signed(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
  ) {
    ok(res, await this.views.signed(leagueId), 'Signed players retrieved');
  }

  @Get('signed/:profileId')
  @LeagueAuth()
  async view(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('profileId', ParseIntPipe) profileId: number,
    @CurrentUser('id') userId: number,
  ) {
    ok(
      res,
      await this.views.view(leagueId, profileId, userId),
      'Offers retrieved',
    );
  }

  /** §15 Pause free agency: every clock stops; every owner is notified. */
  @Post('pause')
  @LeagueAuth(leagueRole.commissioner, leagueRole.coCommissioner)
  async pause(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @CurrentUser('id') userId: number,
  ) {
    ok(res, await this.jobs.pause(leagueId, userId), 'Free agency paused');
  }

  @Post('resume')
  @LeagueAuth(leagueRole.commissioner, leagueRole.coCommissioner)
  async resume(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
  ) {
    ok(res, await this.jobs.resume(leagueId), 'Free agency resumed');
  }

  // ---------------------------------------------------------------------------
  // A team's offers
  // ---------------------------------------------------------------------------

  @Get('teams/:teamId/offers')
  @LeagueAuth()
  async myOffers(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('teamId', ParseIntPipe) teamId: number,
    @CurrentUser('id') userId: number,
  ) {
    ok(
      res,
      await this.views.myOffers(leagueId, teamId, userId),
      'Offers retrieved',
    );
  }

  @Get('teams/:teamId/inbox')
  @LeagueAuth()
  async inbox(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('teamId', ParseIntPipe) teamId: number,
    @CurrentUser('id') userId: number,
  ) {
    ok(
      res,
      await this.views.inbox(leagueId, teamId, userId),
      'Inbox retrieved',
    );
  }

  /** The offer screen, filled in (§20). */
  @Get('teams/:teamId/players/:leaguePlayerId/offer')
  @LeagueAuth()
  async screen(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('teamId', ParseIntPipe) teamId: number,
    @Param('leaguePlayerId', ParseIntPipe) leaguePlayerId: number,
    @CurrentUser('id') userId: number,
  ) {
    ok(
      res,
      await this.offers.screen(leagueId, teamId, leaguePlayerId, userId),
      'Offer screen retrieved',
    );
  }

  /** Live check and cap impact while the owner types. */
  @Post('teams/:teamId/offers/preview')
  @LeagueAuth()
  async preview(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('teamId', ParseIntPipe) teamId: number,
    @CurrentUser('id') userId: number,
    @Body() body: OfferDto,
  ) {
    ok(
      res,
      await this.offers.preview(leagueId, teamId, userId, body),
      'Offer checked',
    );
  }

  /** The Fix button: the nearest legal offer. */
  @Post('teams/:teamId/offers/fix')
  @LeagueAuth()
  async fix(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('teamId', ParseIntPipe) teamId: number,
    @CurrentUser('id') userId: number,
    @Body() body: OfferDto,
  ) {
    ok(
      res,
      await this.offers.fix(leagueId, teamId, userId, body),
      'Offer fixed',
    );
  }

  /** Send a new offer, a revision, or the sealed final offer. */
  @Post('teams/:teamId/offers')
  @LeagueAuth()
  async send(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('teamId', ParseIntPipe) teamId: number,
    @CurrentUser('id') userId: number,
    @Body() body: OfferDto,
  ) {
    ok(
      res,
      await this.offers.send(leagueId, teamId, userId, body),
      'Offer sent',
      HttpStatus.CREATED,
    );
  }

  @Post('teams/:teamId/offers/:offerId/withdraw')
  @LeagueAuth()
  async withdraw(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('teamId', ParseIntPipe) teamId: number,
    @Param('offerId', ParseIntPipe) offerId: number,
    @CurrentUser('id') userId: number,
  ) {
    ok(
      res,
      await this.offers.withdraw(leagueId, teamId, userId, offerId),
      'Offer withdrawn',
    );
  }

  // ---------------------------------------------------------------------------
  // Either/or groups (§5)
  // ---------------------------------------------------------------------------

  @Get('teams/:teamId/groups')
  @LeagueAuth()
  async groups(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('teamId', ParseIntPipe) teamId: number,
    @CurrentUser('id') userId: number,
  ) {
    ok(
      res,
      await this.offers.groups(leagueId, teamId, userId),
      'Groups retrieved',
    );
  }

  @Put('teams/:teamId/groups/order')
  @LeagueAuth()
  async reorderGroups(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('teamId', ParseIntPipe) teamId: number,
    @CurrentUser('id') userId: number,
    @Body() body: ReorderGroupsDto,
  ) {
    ok(
      res,
      await this.offers.reorderGroups(leagueId, teamId, userId, body.order),
      'Group order saved',
    );
  }

  @Patch('teams/:teamId/groups/:groupId')
  @LeagueAuth()
  async updateGroup(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('teamId', ParseIntPipe) teamId: number,
    @Param('groupId', ParseIntPipe) groupId: number,
    @CurrentUser('id') userId: number,
    @Body() body: UpdateGroupDto,
  ) {
    ok(
      res,
      await this.offers.updateGroup(leagueId, teamId, userId, groupId, body),
      'Group updated',
    );
  }

  @Post('teams/:teamId/offers/:offerId/ungroup')
  @LeagueAuth()
  async ungroup(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('teamId', ParseIntPipe) teamId: number,
    @Param('offerId', ParseIntPipe) offerId: number,
    @CurrentUser('id') userId: number,
  ) {
    ok(
      res,
      await this.offers.ungroup(leagueId, teamId, userId, offerId),
      'Offer removed from its group',
    );
  }

  /** Priority mode: a lower-ranked player is ready; confirm him or pass. */
  @Post('teams/:teamId/groups/:groupId/priority')
  @LeagueAuth()
  async priority(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('teamId', ParseIntPipe) teamId: number,
    @Param('groupId', ParseIntPipe) groupId: number,
    @CurrentUser('id') userId: number,
    @Body() body: ConfirmDto,
  ) {
    ok(
      res,
      await this.decisions.answerPriority(
        leagueId,
        teamId,
        userId,
        groupId,
        body.confirm,
      ),
      body.confirm ? 'Signing confirmed' : 'Passed',
    );
  }

  // ---------------------------------------------------------------------------
  // Accepted offers (§7) and offer sheets (§9)
  // ---------------------------------------------------------------------------

  @Get('teams/:teamId/accepted')
  @LeagueAuth()
  async accepted(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('teamId', ParseIntPipe) teamId: number,
    @CurrentUser('id') userId: number,
  ) {
    await this.offers.assertTeamMember(leagueId, teamId, userId);
    ok(
      res,
      await this.signing.accepted(leagueId, teamId),
      'Accepted offers retrieved',
    );
  }

  @Post('teams/:teamId/accepted/:offerId/confirm')
  @LeagueAuth()
  async confirm(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('teamId', ParseIntPipe) teamId: number,
    @Param('offerId', ParseIntPipe) offerId: number,
    @CurrentUser('id') userId: number,
    @Body() body: AcknowledgeDto,
  ) {
    await this.offers.assertTeamMember(leagueId, teamId, userId);
    ok(
      res,
      await this.signing.confirm(
        leagueId,
        teamId,
        offerId,
        body.acknowledge ?? false,
      ),
      'Contract signed',
    );
  }

  @Get('teams/:teamId/offer-sheets/:offerId')
  @LeagueAuth()
  async offerSheet(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('teamId', ParseIntPipe) teamId: number,
    @Param('offerId', ParseIntPipe) offerId: number,
    @CurrentUser('id') userId: number,
  ) {
    await this.offers.assertTeamMember(leagueId, teamId, userId);
    ok(
      res,
      await this.decisions.offerSheet(leagueId, teamId, offerId),
      'Offer sheet retrieved',
    );
  }

  @Post('teams/:teamId/offer-sheets/:offerId')
  @LeagueAuth()
  async respondToSheet(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('teamId', ParseIntPipe) teamId: number,
    @Param('offerId', ParseIntPipe) offerId: number,
    @CurrentUser('id') userId: number,
    @Body() body: MatchDto,
  ) {
    ok(
      res,
      await this.decisions.respondToSheet(
        leagueId,
        teamId,
        userId,
        offerId,
        body.match,
      ),
      body.match ? 'Offer sheet matched' : 'Offer sheet declined',
    );
  }

  // ---------------------------------------------------------------------------
  // Extensions (§8, §19)
  // ---------------------------------------------------------------------------

  @Get('teams/:teamId/extensions/:leaguePlayerId')
  @LeagueAuth()
  async extensionScreen(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('teamId', ParseIntPipe) teamId: number,
    @Param('leaguePlayerId', ParseIntPipe) leaguePlayerId: number,
    @CurrentUser('id') userId: number,
  ) {
    ok(
      res,
      await this.extensions.screen(leagueId, teamId, leaguePlayerId, userId),
      'Extension screen retrieved',
    );
  }

  @Post('teams/:teamId/extensions/:leaguePlayerId/preview')
  @LeagueAuth()
  async extensionPreview(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('teamId', ParseIntPipe) teamId: number,
    @Param('leaguePlayerId', ParseIntPipe) leaguePlayerId: number,
    @CurrentUser('id') userId: number,
    @Body() body: ExtensionDto,
  ) {
    ok(
      res,
      await this.extensions.preview(
        leagueId,
        teamId,
        leaguePlayerId,
        userId,
        body,
      ),
      'Extension checked',
    );
  }

  @Post('teams/:teamId/extensions/:leaguePlayerId')
  @LeagueAuth()
  async extensionSend(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('teamId', ParseIntPipe) teamId: number,
    @Param('leaguePlayerId', ParseIntPipe) leaguePlayerId: number,
    @CurrentUser('id') userId: number,
    @Body() body: ExtensionDto,
  ) {
    ok(
      res,
      await this.extensions.send(
        leagueId,
        teamId,
        leaguePlayerId,
        userId,
        body,
      ),
      'Extension offer sent',
      HttpStatus.CREATED,
    );
  }

  // ---------------------------------------------------------------------------
  // Sign-and-trades (§10) and the live-offer conflict panel (§11)
  // ---------------------------------------------------------------------------

  @Get('teams/:teamId/sign-and-trades')
  @LeagueAuth()
  async sntRequests(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('teamId', ParseIntPipe) teamId: number,
    @CurrentUser('id') userId: number,
  ) {
    await this.offers.assertTeamMember(leagueId, teamId, userId);
    ok(
      res,
      await this.trades.requestsFor(leagueId, teamId),
      'Sign-and-trades retrieved',
    );
  }

  @Post('teams/:teamId/sign-and-trades')
  @LeagueAuth()
  async sntPropose(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('teamId', ParseIntPipe) teamId: number,
    @CurrentUser('id') userId: number,
    @Body() body: SignAndTradeDto,
  ) {
    ok(
      res,
      await this.trades.propose(leagueId, teamId, userId, body),
      'Sign-and-trade sent for approval',
      HttpStatus.CREATED,
    );
  }

  @Patch('teams/:teamId/sign-and-trades/:offerId')
  @LeagueAuth()
  async sntRevise(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('teamId', ParseIntPipe) teamId: number,
    @Param('offerId', ParseIntPipe) offerId: number,
    @CurrentUser('id') userId: number,
    @Body() body: ReviseSignAndTradeDto,
  ) {
    ok(
      res,
      await this.trades.revise(leagueId, teamId, userId, offerId, body.offer),
      'Sign-and-trade revised',
    );
  }

  /** The rights team pulls its approval before he decides (no penalty). */
  @Post('teams/:teamId/sign-and-trades/:offerId/pull')
  @LeagueAuth()
  async sntPull(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('teamId', ParseIntPipe) teamId: number,
    @Param('offerId', ParseIntPipe) offerId: number,
    @CurrentUser('id') userId: number,
  ) {
    ok(
      res,
      await this.trades.pullApproval(leagueId, teamId, userId, offerId),
      'Approval pulled',
    );
  }

  @Post('teams/:teamId/sign-and-trades/:offerId/complete')
  @LeagueAuth()
  async sntComplete(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('teamId', ParseIntPipe) teamId: number,
    @Param('offerId', ParseIntPipe) offerId: number,
    @CurrentUser('id') userId: number,
  ) {
    ok(
      res,
      await this.trades.complete(leagueId, teamId, userId, offerId),
      'Sign-and-trade completed',
    );
  }

  @Post('teams/:teamId/trade-conflicts')
  @LeagueAuth()
  async conflicts(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('teamId', ParseIntPipe) teamId: number,
    @CurrentUser('id') userId: number,
    @Body() body: TradeConflictsDto,
  ) {
    ok(
      res,
      await this.trades.conflictPanel(
        leagueId,
        teamId,
        userId,
        body.assets,
        body.tradeId,
      ),
      'Conflicts checked',
    );
  }

  @Post('teams/:teamId/trade-conflicts/resolve')
  @LeagueAuth()
  async resolve(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('teamId', ParseIntPipe) teamId: number,
    @CurrentUser('id') userId: number,
    @Body() body: ResolveConflictsDto,
  ) {
    ok(
      res,
      await this.trades.resolveConflicts(
        leagueId,
        teamId,
        userId,
        body.offerIds,
      ),
      'Offers withdrawn',
    );
  }
}
