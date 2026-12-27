import { HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { Prisma, Role, type User, LeagueRole } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AppError } from '../../common/errors/appError';
import { OTP_PURPOSE, OtpService } from '../../common/otp/otp.service';
import { QueryBuilder } from '../../builder/queryBuilder';
import {
  sendInBackground,
  sendRegistrationOtpEmail,
} from '../../utils/sendEmail';
import { createUserDto } from './dto/create-user.dto';
import { SearchUserDto } from './dto/search-user.dto';
import { updateProfileDto } from './dto/update-profile.dto';
import { verifyEmailDto } from './dto/verify-email.dto';
import { createSession } from '../auth/session';

const safeUserSelect = {
  id: true,
  email: true,
  name: true,
  phone: true,
  image: true,
  role: true,
  isDeleted: true,
  isEmailVerified: true,
  createdAt: true,
  updatedAt: true,
};

@Injectable()
export class usersService {
  constructor(
    private prisma: PrismaService,
    private readonly otpService: OtpService,
    private readonly jwtService: JwtService,
    private readonly config: ConfigService,
  ) {}

  async register(createUserDto: createUserDto) {
    const { email, name, password, phone } = createUserDto;
    const existingUser = await this.prisma.user.findUnique({
      where: { email },
    });
    if (
      existingUser &&
      (existingUser.isEmailVerified || existingUser.isDeleted)
    ) {
      throw new AppError(
        HttpStatus.CONFLICT,
        'User with this email already exists',
      );
    }
    const hashedPassword = await bcrypt.hash(password, 10);

    if (existingUser) {
      await this.prisma.user.update({
        where: { email },
        data: { name, phone: phone ?? '', password: hashedPassword },
      });
    } else {
      await this.prisma.user.create({
        data: { email, name, phone: phone ?? '', password: hashedPassword },
      });
    }

    const otp = await this.otpService.issue(email);
    const token = await this.otpService.signToken(
      email,
      OTP_PURPOSE.verifyEmail,
    );

    sendInBackground(
      () => sendRegistrationOtpEmail(otp, email),
      `registration OTP to ${email}`,
    );

    return { token };
  }

  async verifyEmailOtpDB(payload: verifyEmailDto, rawToken: string) {
    const email = await this.otpService.readToken(
      rawToken,
      OTP_PURPOSE.verifyEmail,
    );

    const user = await this.prisma.user.findUnique({ where: { email } });
    if (!user || user.isDeleted) {
      throw new AppError(HttpStatus.NOT_FOUND, 'User not found.');
    }
    if (user.isEmailVerified) {
      throw new AppError(HttpStatus.BAD_REQUEST, 'Email is already verified.');
    }

    await this.otpService.verify(email, payload.otp);

    const verified = await this.prisma.user.update({
      where: { email },
      data: { isEmailVerified: true },
      select: safeUserSelect,
    });

    // Verifying signs the new owner in, so creating an account does not end
    // on the login screen. The user's fields stay at the top, as before.
    const { token } = await createSession(
      this.jwtService,
      this.config,
      verified,
    );
    return { ...verified, token };
  }

  /**
   * Powers the invite picker. The person being invited is not a league member
   * yet, so the league's own member list cannot find them.
   */
  async searchUsersDB(payload: SearchUserDto) {
    const q = payload.q.trim();

    const users = await this.prisma.user.findMany({
      where: {
        isDeleted: false,
        role: Role.user,
        OR: [
          { name: { contains: q, mode: 'insensitive' } },
          { email: { contains: q, mode: 'insensitive' } },
        ],
      },
      select: { id: true, name: true, email: true, image: true },
      orderBy: { name: 'asc' },
      take: 10,
    });

    if (!payload.leagueId || !users.length) {
      return users.map((user) => ({
        userId: user.id,
        name: user.name,
        email: user.email,
        image: user.image,
        inLeague: false,
        invited: false,
      }));
    }

    const userIds = users.map((user) => user.id);

    // Two queries for the whole page of hits instead of two per hit.
    const [members, invites] = await Promise.all([
      this.prisma.leagueMember.findMany({
        where: { leagueId: payload.leagueId, userId: { in: userIds } },
        select: { userId: true },
      }),
      this.prisma.leagueInvite.findMany({
        where: {
          leagueId: payload.leagueId,
          userId: { in: userIds },
          status: 'pending',
        },
        select: { userId: true },
      }),
    ]);

    const inLeague = new Set(members.map((member) => member.userId));
    const invited = new Set(invites.map((invite) => invite.userId));

    return users.map((user) => ({
      userId: user.id,
      name: user.name,
      email: user.email,
      image: user.image,
      inLeague: inLeague.has(user.id),
      invited: invited.has(user.id),
    }));
  }

  async resendEmailOtpDB(rawToken: string) {
    const email = await this.otpService.readToken(
      rawToken,
      OTP_PURPOSE.verifyEmail,
    );

    const user = await this.prisma.user.findUnique({ where: { email } });
    if (!user || user.isDeleted) {
      throw new AppError(HttpStatus.NOT_FOUND, 'User not found.');
    }
    if (user.isEmailVerified) {
      throw new AppError(HttpStatus.BAD_REQUEST, 'Email is already verified.');
    }

    const otp = await this.otpService.issue(email);
    const token = await this.otpService.signToken(
      email,
      OTP_PURPOSE.verifyEmail,
    );

    sendInBackground(
      () => sendRegistrationOtpEmail(otp, email),
      `registration OTP to ${email}`,
    );

    return { token };
  }

  async getAllUsersDB(query: Record<string, unknown>) {
    const queryBuilder = new QueryBuilder<User>(query)
      .search(['name', 'email', 'phone'])
      .filter()
      .sort()
      .paginate();

    const args = queryBuilder.build<Prisma.UserFindManyArgs>();

    const [data, totalItem] = await Promise.all([
      this.prisma.user.findMany({
        ...args,
        select: {
          ...safeUserSelect,
          // What the admin list shows beside each name: how many leagues
          // they are in, and which roles they hold across them. A role in
          // AVORA belongs to a membership, not to the user, so there is no
          // single role column to read.
          leagueMemberships: { select: { role: true } },
          teamMemberships: { select: { id: true }, take: 1 },
        },
      }),
      this.prisma.user.count({ where: queryBuilder.getWhere() }),
    ]);

    const rows = data.map(
      ({ leagueMemberships, teamMemberships, ...user }) => ({
        ...user,
        leagues: leagueMemberships.length,
        // The strongest role they hold anywhere, which is what a platform-wide
        // list can honestly say about one person.
        leagueRole: leagueMemberships.some(
          (m) => m.role === LeagueRole.commissioner,
        )
          ? 'Commissioner'
          : leagueMemberships.some((m) => m.role === LeagueRole.coCommissioner)
            ? 'Co-Commissioner'
            : teamMemberships.length > 0
              ? 'Owner'
              : 'Member',
      }),
    );

    return {
      data: rows,
      pagination: queryBuilder.calculatePagination(totalItem),
    };
  }

  async getSingleUserDB(id: number) {
    const user = await this.prisma.user.findUnique({
      where: { id },
      select: safeUserSelect,
    });
    if (!user || user.isDeleted) {
      throw new AppError(HttpStatus.NOT_FOUND, 'User not found');
    }
    return user;
  }

  async myProfileDB(id: number) {
    const user = await this.prisma.user.findUnique({
      where: { id },
      select: safeUserSelect,
    });
    if (!user || user.isDeleted) {
      throw new AppError(HttpStatus.NOT_FOUND, 'User not found.');
    }
    return user;
  }

  async deleteUserDB(id: number) {
    const user = await this.prisma.user.findUnique({ where: { id } });

    if (!user) {
      throw new AppError(HttpStatus.NOT_FOUND, 'User not found.');
    }
    if (user.isDeleted) {
      throw new AppError(HttpStatus.BAD_REQUEST, 'User is already deleted.');
    }
    if (user.role !== Role.user) {
      throw new AppError(
        HttpStatus.FORBIDDEN,
        `Cannot delete a ${user.role} account.`,
      );
    }

    await this.prisma.user.update({
      where: { id },
      data: { isDeleted: true },
    });

    return null;
  }

  async findByEmail(email: string) {
    return this.prisma.user.findUnique({
      where: { email },
    });
  }
  async updateMyProfileDB(id: number, payload: updateProfileDto) {
    const user = await this.prisma.user.findUnique({ where: { id } });
    if (!user || user.isDeleted) {
      throw new AppError(HttpStatus.NOT_FOUND, 'User not found.');
    }

    // Only the keys actually sent are written, so a partial form never wipes
    // the fields it left out.
    const data: Prisma.UserUpdateInput = {};
    if (payload.name !== undefined) data.name = payload.name.trim();
    if (payload.phone !== undefined) data.phone = payload.phone.trim();
    if (payload.image !== undefined) data.image = payload.image || null;

    if (!Object.keys(data).length) {
      throw new AppError(HttpStatus.BAD_REQUEST, 'Nothing to update.');
    }

    return this.prisma.user.update({
      where: { id },
      data,
      select: safeUserSelect,
    });
  }
}
