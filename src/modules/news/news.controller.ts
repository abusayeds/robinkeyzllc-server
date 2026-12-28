import {
  Body,
  Controller,
  Get,
  HttpStatus,
  Param,
  Query,
  ParseIntPipe,
  Patch,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { LeagueAuth } from '../../common/decorators/league-auth.decorator';
import { sendResponse } from '../../utils/sendResponse';
import { leagueRole } from '../../utils/role';
import { SetNewsHeadlineDto } from './dto/set-news-headline.dto';
import {
  NEWS_CATEGORIES,
  NewsService,
  type NewsCategory,
} from './news.service';

@Controller('leagues/:leagueId/news')
export class NewsController {
  constructor(private readonly newsService: NewsService) {}

  /**
   * The league's news, newest first.
   *
   * The caller's id goes down because two of the four streams are personal:
   * an announcement is held per member, and a move is marked as theirs or not.
   */
  @Get()
  @LeagueAuth()
  async feed(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @CurrentUser('id') userId: number,
    @Query('limit') limit?: string,
    @Query('category') category?: string,
    @Query('season') season?: string,
  ) {
    const data = await this.newsService.feed(leagueId, userId, {
      limit: limit ? Number(limit) || undefined : undefined,
      season:
        Number.isInteger(Number(season)) && Number(season) > 1900
          ? Number(season)
          : undefined,
      category: NEWS_CATEGORIES.includes(category as NewsCategory)
        ? (category as NewsCategory)
        : undefined,
    });

    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'League news retrieved successfully',
      data,
    });
  }

  /** One post, laid out, with the ones either side of it. */
  @Get(':itemId')
  @LeagueAuth()
  async item(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('itemId', ParseIntPipe) itemId: number,
  ) {
    const data = await this.newsService.item(leagueId, itemId);

    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'News item retrieved successfully',
      data,
    });
  }

  /** The commissioner replaces, or clears, a generated headline. */
  @Patch(':itemId/headline')
  @LeagueAuth(leagueRole.commissioner, leagueRole.coCommissioner)
  async setHeadline(
    @Res() res: Response,
    @Param('leagueId', ParseIntPipe) leagueId: number,
    @Param('itemId', ParseIntPipe) itemId: number,
    @Body() payload: SetNewsHeadlineDto,
  ) {
    const data = await this.newsService.setHeadline(
      leagueId,
      itemId,
      payload.headline ?? null,
    );

    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Headline updated successfully',
      data,
    });
  }
}
