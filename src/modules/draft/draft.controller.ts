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
import { refreshLeagueContracts } from './league-contracts';
import { DraftKind, LeagueSetupMode } from '@prisma/client';
import type { Response } from 'express';
import { CurrentLeague } from '../../common/decorators/current-league.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { LeagueAuth } from '../../common/decorators/league-auth.decorator';
import { AppError } from '../../common/errors/appError';
import { leagueRole } from '../../utils/role';
import { PrismaService } from '../../prisma/prisma.service';
import { sendResponse } from '../../utils/sendResponse';
import { DraftLiveService } from './draft.live.service';
import { DraftPicksService } from './draft.picks.service';
import { DraftService } from './draft.service';
import { GeneratePicksDto } from './dto/generate-picks.dto';
import { ListPoolDto } from './dto/list-pool.dto';
import { MakePickDto } from './dto/make-pick.dto';
import { ReassignPickDto } from './dto/reassign-pick.dto';
import { SetDraftOrderDto } from './dto/set-draft-order.dto';
import { SetPickProtectionDto } from './dto/set-pick-protection.dto';
import { SetDraftPreferencesDto } from './dto/set-draft-preferences.dto';
import { UpdateDraftDto } from './dto/update-draft.dto';

/** Writing to a draft is a commissioner's job; reading it is league business. */
const MANAGERS = [leagueRole.commissioner, leagueRole.coCommissioner] as const;

/**
 * `kind` arrives in the path as a word, so it is checked here rather than
 * trusted: an unknown value would otherwise reach Prisma as a bad enum.
 */
function parseKind(value: string): DraftKind {
  if (value === DraftKind.startup || value === DraftKind.rookie) return value;
  throw new AppError(
    HttpStatus.BAD_REQUEST,
    'A draft is either "startup" or "rookie".',
  );
}

@Controller('leagues/:leagueId')
export class DraftController {
  constructor(
    private readonly draftService: DraftService,
    private readonly picksService: DraftPicksService,
    private readonly liveService: DraftLiveService,
    private readonly prisma: PrismaService,
  ) {}

  /**
   * The draft kind from the path. V8 item 9: an import league has no startup
   * draft, so nothing about one can be read or changed there.
   */
  private async kindFor(leagueId: number, value: string) {
    const kind = parseKind(value);
    if (kind === DraftKind.startup) await this.assertStartupLeague(leagueId);
    return kind;
  }

  private async assertStartupLeague(leagueId: number) {
    const settings = await this.prisma.leagueSettings.findUnique({
      where: { leagueId },
      select: { setupMode: true },
    });
    if (settings?.setupMode === LeagueSetupMode.import) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'This league was imported, so it has no startup draft.',
      );
    }
  }

  // ---------------------------------------------------------------- picks

  @Get('draft-picks')
  @LeagueAuth()
  async inventory(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
  ) {
    const data = await this.picksService.inventory(leagueId);

    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Draft picks retrieved successfully',
      data,
    });
  }

  // Declared before ':pickId', or 'generate' is read as an id.
  @Post('draft-picks/generate')
  @LeagueAuth(...MANAGERS)
  async generate(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Body() body: GeneratePicksDto,
  ) {
    const data = await this.picksService.generate(leagueId, body.rounds ?? 2);

    sendResponse(res, {
      statusCode: HttpStatus.CREATED,
      success: true,
      message: 'Draft picks created successfully',
      data,
    });
  }

  @Patch('draft-picks/:pickId/reassign')
  @LeagueAuth(...MANAGERS)
  async reassign(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('pickId', ParseIntPipe) pickId: number,
    @Body() body: ReassignPickDto,
    @CurrentUser('id') userId: number,
  ) {
    await this.picksService.reassign(leagueId, pickId, body, userId);
    const data = await this.picksService.inventory(leagueId);

    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Draft pick reassigned successfully',
      data,
    });
  }

  @Patch('draft-picks/:pickId')
  @LeagueAuth(...MANAGERS)
  async setProtection(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('pickId', ParseIntPipe) pickId: number,
    @Body() body: SetPickProtectionDto,
    @CurrentUser('id') userId: number,
  ) {
    await this.picksService.setProtection(leagueId, pickId, body, userId);
    const data = await this.picksService.inventory(leagueId);

    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Draft pick updated successfully',
      data,
    });
  }

  // ---------------------------------------------------------------- drafts

  @Get('drafts/:kind')
  @LeagueAuth()
  async getDraft(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('kind') kind: string,
  ) {
    const data = await this.draftService.get(
      leagueId,
      await this.kindFor(leagueId, kind),
    );

    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Draft settings retrieved successfully',
      data,
    });
  }

  @Patch('drafts/:kind')
  @LeagueAuth(...MANAGERS)
  async updateDraft(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('kind') kind: string,
    @Body() body: UpdateDraftDto,
  ) {
    const data = await this.draftService.update(
      leagueId,
      await this.kindFor(leagueId, kind),
      body,
    );

    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Draft settings saved successfully',
      data,
    });
  }

  @Put('drafts/:kind/order')
  @LeagueAuth(...MANAGERS)
  async setOrder(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('kind') kind: string,
    @Body() body: SetDraftOrderDto,
  ) {
    const data = await this.draftService.setOrder(
      leagueId,
      await this.kindFor(leagueId, kind),
      body,
    );

    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Draft order saved successfully',
      data,
    });
  }

  /** Lays the order out from the team list, shuffling it first if asked. */
  @Post('drafts/:kind/order/build')
  @LeagueAuth(...MANAGERS)
  async buildOrder(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('kind') kind: string,
    @Query('randomize') randomize?: string,
  ) {
    const data = await this.draftService.buildOrder(
      leagueId,
      await this.kindFor(leagueId, kind),
      {
        randomize: randomize === 'true',
      },
    );

    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message:
        randomize === 'true'
          ? 'Draft order randomized successfully'
          : 'Draft order built successfully',
      data,
    });
  }

  @Get('drafts/:kind/pool')
  @LeagueAuth()
  async pool(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('kind') kind: string,
    @Query() query: ListPoolDto,
  ) {
    const data = await this.draftService.pool(
      leagueId,
      await this.kindFor(leagueId, kind),
      query,
    );

    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Draft pool retrieved successfully',
      data,
    });
  }

  // ------------------------------------------------------------ the room

  // Declared before 'drafts/:kind/board' is reachable by anything else: these
  // are all static words after ':kind', so order between them does not matter.
  @Get('drafts/:kind/board')
  @LeagueAuth()
  async board(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('kind') kind: string,
    @CurrentUser('id') userId: number,
  ) {
    const data = await this.liveService.board(
      leagueId,
      await this.kindFor(leagueId, kind),
      userId,
    );

    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Draft board retrieved successfully',
      data,
    });
  }

  /** §16 Refresh contracts: re-copy the global contracts, until the startup draft begins. */
  @Post('drafts/startup/refresh-contracts')
  @LeagueAuth(...MANAGERS)
  async refreshContracts(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
  ) {
    await this.assertStartupLeague(leagueId);
    const data = await refreshLeagueContracts(this.prisma, leagueId);

    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: `Contracts refreshed (${data.copied} contract years copied)`,
      data,
    });
  }

  @Post('drafts/:kind/start')
  @LeagueAuth(...MANAGERS)
  async startDraft(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('kind') kind: string,
  ) {
    const data = await this.liveService.start(
      leagueId,
      await this.kindFor(leagueId, kind),
    );

    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Draft started successfully',
      data,
    });
  }

  // Every member may call it; the service refuses anybody who is not the team
  // on the clock. A commissioner may pick on a team's behalf, which is what
  // 'canManageAnyTeam' says.
  /** V7 item 24 — the owner's own Auto Pick switch and queue. */
  @Put('drafts/:kind/preferences')
  @LeagueAuth()
  async setPreferences(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('kind') kind: string,
    @Body() body: SetDraftPreferencesDto,
    @CurrentUser('id') userId: number,
  ) {
    const data = await this.liveService.setPreferences(
      leagueId,
      await this.kindFor(leagueId, kind),
      userId,
      body,
    );

    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Draft settings saved',
      data,
    });
  }

  @Post('drafts/:kind/pick')
  @LeagueAuth()
  async makePick(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('kind') kind: string,
    @Body() body: MakePickDto,
    @CurrentUser('id') userId: number,
    @CurrentLeague('canManageAnyTeam') canManageAnyTeam: boolean,
  ) {
    const data = await this.liveService.pick(
      leagueId,
      await this.kindFor(leagueId, kind),
      body.playerId,
      userId,
      canManageAnyTeam === true,
    );

    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Pick made successfully',
      data,
    });
  }
}
