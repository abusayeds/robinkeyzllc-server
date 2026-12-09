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
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { memoryStorage } from 'multer';
import { Auth } from '../../common/decorators/auth.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { AppError } from '../../common/errors/appError';
import { role } from '../../utils/role';
import { sendResponse } from '../../utils/sendResponse';
import {
  ImportRankingsBodyDto,
  ImportRankingsQueryDto,
  UpdateAgentSettingsDto,
} from './dto/rankings.dto';
import type { RowPick } from './rankings.rules';
import { RankingsService } from './rankings.service';

/** A few thousand rows of four short columns; anything larger is not that. */
const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;

/** Reads the `picks` field: JSON text, as a multipart field is a string. */
function readPicks(raw: string | undefined): RowPick[] {
  if (!raw || !raw.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AppError(HttpStatus.BAD_REQUEST, '"picks" must be JSON.');
  }
  if (!Array.isArray(parsed)) {
    throw new AppError(HttpStatus.BAD_REQUEST, '"picks" must be a list.');
  }
  return parsed.map((item: unknown) => {
    const pick = item as { lineNumber?: unknown; playerId?: unknown };
    const lineOk =
      Number.isInteger(pick.lineNumber) && (pick.lineNumber as number) >= 2;
    const idOk =
      pick.playerId === null ||
      (Number.isInteger(pick.playerId) && (pick.playerId as number) > 0);
    if (!lineOk || !idOk) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'Each pick needs a lineNumber (from 2) and a playerId (or null to leave the row out).',
      );
    }
    return {
      lineNumber: pick.lineNumber as number,
      playerId: pick.playerId as number | null,
    };
  });
}

// Dynamic Free Agency, Part 0. Rankings are global, like players: the Super
// Admin imports them once for every league.
@Controller()
export class RankingsController {
  constructor(private readonly rankings: RankingsService) {}

  @Get('rankings/template')
  @Auth(role.superAdmin)
  template(@Res() res: Response) {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      'attachment; filename="player-rankings.csv"',
    );
    // Header only. An example row in a template gets imported by accident.
    res.send(this.rankings.template());
  }

  @Post('rankings/import')
  @Auth(role.superAdmin)
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 },
    }),
  )
  async importFile(
    @Res() res: Response,
    @Query() query: ImportRankingsQueryDto,
    @Body() body: ImportRankingsBodyDto,
    @UploadedFile() file: Express.Multer.File,
    @CurrentUser('id') userId: number,
  ) {
    if (!file) {
      throw new AppError(
        HttpStatus.BAD_REQUEST,
        'No file received. Send the CSV under the field name "file".',
      );
    }
    const data = await this.rankings.importFile({
      text: file.buffer.toString('utf8'),
      filename: file.originalname || null,
      picks: readPicks(body.picks),
      dryRun: query.dryRun ?? false,
      userId,
    });
    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: data.dryRun ? 'Rankings file checked' : 'Rankings imported',
      data,
    });
  }

  @Get('rankings/imports')
  @Auth(role.superAdmin)
  async history(@Res() res: Response) {
    const data = await this.rankings.history();
    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Ranking imports retrieved',
      data,
    });
  }

  @Get('rankings/imports/:importId')
  @Auth(role.superAdmin)
  async detail(
    @Res() res: Response,
    @Param('importId', ParseIntPipe) importId: number,
  ) {
    const data = await this.rankings.importDetail(importId);
    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Ranking import retrieved',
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
