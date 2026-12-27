import { ConfigService } from '@nestjs/config';
import { JwtService, type JwtSignOptions } from '@nestjs/jwt';
import type { User } from '@prisma/client';
import { TJwtUser } from '../../interface/auth.interface';

type SessionUser = Pick<
  User,
  'id' | 'email' | 'name' | 'phone' | 'role' | 'isEmailVerified'
>;

/**
 * The token and user a signed-in client keeps. Login and email verification
 * both start a session, so they build it here the same way.
 */
export async function createSession(
  jwtService: JwtService,
  config: ConfigService,
  user: SessionUser,
  rememberMe = false,
) {
  const jwtUser: TJwtUser = {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
  };

  const expiresIn = rememberMe
    ? '30d'
    : (config.get<string>('JWT_EXPIRES_IN') ?? '7d');

  const token = await jwtService.signAsync(
    { user: jwtUser },
    { expiresIn: expiresIn as JwtSignOptions['expiresIn'] },
  );

  return {
    token,
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      phone: user.phone,
      role: user.role,
      isEmailVerified: user.isEmailVerified,
    },
  };
}
