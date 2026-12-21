import { HttpStatus, Injectable } from '@nestjs/common';
import { SupportTicketStatus } from '@prisma/client';
import { AppError } from '../../common/errors/appError';
import { PrismaService } from '../../prisma/prisma.service';
import {
  CreateSuggestionDto,
  CreateSupportTicketDto,
  UpdateSupportTicketDto,
} from './dto/support.dto';

const USER_SELECT = { id: true, name: true, email: true } as const;

/**
 * V6 (page 42): Submit a ticket and Suggestions. Any signed-in user writes;
 * only the Super Admin reads everyone's and changes a ticket's status.
 */
@Injectable()
export class SupportService {
  constructor(private readonly prisma: PrismaService) {}

  createTicket(userId: number, dto: CreateSupportTicketDto) {
    return this.prisma.supportTicket.create({
      data: {
        userId,
        subject: dto.subject.trim(),
        description: dto.description.trim(),
        images: dto.images ?? [],
      },
    });
  }

  myTickets(userId: number) {
    return this.prisma.supportTicket.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
    });
  }

  async allTickets(status?: string) {
    const filter = Object.values(SupportTicketStatus).includes(
      status as SupportTicketStatus,
    )
      ? (status as SupportTicketStatus)
      : undefined;
    const [tickets, grouped] = await Promise.all([
      this.prisma.supportTicket.findMany({
        where: filter ? { status: filter } : {},
        orderBy: { createdAt: 'desc' },
        include: { user: { select: USER_SELECT } },
      }),
      this.prisma.supportTicket.groupBy({
        by: ['status'],
        _count: { _all: true },
      }),
    ]);
    const counts = Object.fromEntries(
      Object.values(SupportTicketStatus).map((s) => [
        s,
        grouped.find((g) => g.status === s)?._count._all ?? 0,
      ]),
    ) as Record<SupportTicketStatus, number>;
    return { tickets, counts };
  }

  async updateTicket(id: number, dto: UpdateSupportTicketDto) {
    const ticket = await this.prisma.supportTicket.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!ticket) {
      throw new AppError(HttpStatus.NOT_FOUND, 'Ticket not found');
    }
    return this.prisma.supportTicket.update({
      where: { id },
      data: {
        ...(dto.status ? { status: dto.status } : {}),
        ...(dto.adminNote !== undefined
          ? { adminNote: dto.adminNote.trim() || null }
          : {}),
      },
      include: { user: { select: USER_SELECT } },
    });
  }

  createSuggestion(userId: number, dto: CreateSuggestionDto) {
    return this.prisma.suggestion.create({
      data: { userId, message: dto.message.trim() },
    });
  }

  allSuggestions() {
    return this.prisma.suggestion.findMany({
      orderBy: { createdAt: 'desc' },
      include: { user: { select: USER_SELECT } },
    });
  }
}
