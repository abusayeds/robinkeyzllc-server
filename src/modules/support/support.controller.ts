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
import { role } from '../../utils/role';
import { sendResponse } from '../../utils/sendResponse';
import {
  CreateSuggestionDto,
  CreateSupportTicketDto,
  UpdateSupportTicketDto,
} from './dto/support.dto';
import { SupportService } from './support.service';

@Controller('support')
export class SupportController {
  constructor(private readonly support: SupportService) {}

  @Post('tickets')
  @Auth()
  async createTicket(
    @Res() res: Response,
    @CurrentUser('id') userId: number,
    @Body() payload: CreateSupportTicketDto,
  ) {
    const data = await this.support.createTicket(userId, payload);
    sendResponse(res, {
      statusCode: HttpStatus.CREATED,
      success: true,
      message: 'Ticket submitted',
      data,
    });
  }

  @Get('tickets/mine')
  @Auth()
  async myTickets(@Res() res: Response, @CurrentUser('id') userId: number) {
    const data = await this.support.myTickets(userId);
    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Tickets fetched',
      data,
    });
  }

  @Get('tickets')
  @Auth(role.superAdmin)
  async allTickets(@Res() res: Response, @Query('status') status?: string) {
    const data = await this.support.allTickets(status);
    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Tickets fetched',
      data,
    });
  }

  @Patch('tickets/:id')
  @Auth(role.superAdmin)
  async updateTicket(
    @Res() res: Response,
    @Param('id', ParseIntPipe) id: number,
    @Body() payload: UpdateSupportTicketDto,
  ) {
    const data = await this.support.updateTicket(id, payload);
    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Ticket updated',
      data,
    });
  }

  @Post('suggestions')
  @Auth()
  async createSuggestion(
    @Res() res: Response,
    @CurrentUser('id') userId: number,
    @Body() payload: CreateSuggestionDto,
  ) {
    const data = await this.support.createSuggestion(userId, payload);
    sendResponse(res, {
      statusCode: HttpStatus.CREATED,
      success: true,
      message: 'Thanks for the suggestion',
      data,
    });
  }

  @Get('suggestions')
  @Auth(role.superAdmin)
  async allSuggestions(@Res() res: Response) {
    const data = await this.support.allSuggestions();
    sendResponse(res, {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'Suggestions fetched',
      data,
    });
  }
}
