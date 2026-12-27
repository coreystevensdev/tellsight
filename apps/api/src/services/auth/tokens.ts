import { SignJWT, jwtVerify } from 'jose';
import { randomBytes, createHash, createHmac } from 'node:crypto';
import { env } from '../../config.js';
import { logger } from '../../lib/logger.js';
import { AuthenticationError, RefreshRaceError } from '../../lib/appError.js';
import * as refreshTokensQueries from '../../db/queries/refreshTokens.js';
import * as usersQueries from '../../db/queries/users.js';
import * as userOrgsQueries from '../../db/queries/userOrgs.js';
import { dbAdmin } from '../../lib/db.js';
import { AUTH } from 'shared/constants';
import { jwtPayloadSchema } from 'shared/schemas';
import type { JwtPayload, Role } from 'shared/types';

const JWT_ALG = 'HS256' as const;

// Covers a double click, a cancelled reload and a browser reopening its tabs.
// docs/adr/0005-repeat-a-refresh-token-for-ten-seconds.md has what it costs.
const REPEAT_GRACE_MS = 10_000;

function isPastGrace(revokedAt: Date | null) {
  return revokedAt !== null && Date.now() - revokedAt.getTime() > REPEAT_GRACE_MS;
}

function getSecret() {
  return new TextEncoder().encode(env.JWT_SECRET);
}

export async function signAccessToken(payload: {
  userId: number;
  orgId: number;
  role: Role;
  isAdmin: boolean;
}): Promise<string> {
  return new SignJWT({
    org_id: payload.orgId,
    role: payload.role,
    isAdmin: payload.isAdmin,
  })
    .setProtectedHeader({ alg: JWT_ALG })
    .setSubject(String(payload.userId))
    .setIssuedAt()
    .setExpirationTime(AUTH.ACCESS_TOKEN_EXPIRY)
    .sign(getSecret());
}

export async function verifyAccessToken(token: string): Promise<JwtPayload> {
  try {
    const { payload } = await jwtVerify(token, getSecret());
    return jwtPayloadSchema.parse(payload);
  } catch {
    throw new AuthenticationError('Invalid or expired access token');
  }
}

function hashToken(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

export function generateRefreshToken(): { raw: string; hash: string } {
  const raw = randomBytes(32).toString('hex');
  return { raw, hash: hashToken(raw) };
}

// Derived rather than random, so a token presented twice leads to one successor
// both times and the raw value never has to be stored to be handed out again.
function successorOf(rawToken: string) {
  const raw = createHmac('sha256', env.JWT_SECRET)
    .update(`refresh-successor:${rawToken}`)
    .digest('hex');
  return { raw, hash: hashToken(raw) };
}

function refreshExpiry() {
  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + AUTH.REFRESH_TOKEN_EXPIRY_DAYS);
  return expiresAt;
}

export async function createTokenPair(
  userId: number,
  orgId: number,
  role: Role,
  isAdmin: boolean,
) {
  const accessToken = await signAccessToken({ userId, orgId, role, isAdmin });
  const { raw, hash } = generateRefreshToken();

  await refreshTokensQueries.createRefreshToken({
    tokenHash: hash,
    userId,
    orgId,
    expiresAt: refreshExpiry(),
  }, dbAdmin);

  logger.info({ userId, orgId }, 'Token pair created');

  return { accessToken, refreshToken: raw };
}

// Only a renewal leaves a successor. Without one the session was signed out, and
// this is an old device coming back rather than a second holder.
async function revokeAllIfSpent(rawToken: string, userId: number) {
  if (!(await refreshTokensQueries.findAnyByHash(successorOf(rawToken).hash, dbAdmin))) return;

  logger.warn(
    { userId, tokenHashPrefix: hashToken(rawToken).slice(0, 8) },
    'Refresh token reuse detected, revoking all tokens for user',
  );
  await refreshTokensQueries.revokeAllForUser(userId, dbAdmin);
}

export async function rotateRefreshToken(rawToken: string) {
  const hash = hashToken(rawToken);
  const presented = await refreshTokensQueries.findAnyByHash(hash, dbAdmin);
  if (!presented) throw new AuthenticationError('Invalid refresh token');

  const { id, userId, orgId, revokedAt, expiresAt } = presented;
  const trace = { userId, tokenHashPrefix: hash.slice(0, 8) };
  const successor = successorOf(rawToken);

  if (isPastGrace(revokedAt)) {
    await revokeAllIfSpent(rawToken, userId);
    throw new AuthenticationError('Invalid refresh token');
  }
  if (expiresAt <= new Date()) throw new AuthenticationError('Invalid refresh token');

  const user = await usersQueries.findUserById(userId);
  if (!user) {
    throw new AuthenticationError('User not found');
  }

  const memberships = await userOrgsQueries.getUserOrgs(user.id, dbAdmin);
  const membership = memberships.find((m) => m.orgId === orgId);
  if (!membership) {
    throw new AuthenticationError('Organization membership not found');
  }

  // One transaction, so a request that loses the swap waits on the row lock and
  // then finds the winner's successor already written.
  const isFirstUse = !revokedAt && await dbAdmin.transaction(async (tx) => {
    const spent = await refreshTokensQueries.revokeToken(id, tx);
    if (!spent) return false;
    await refreshTokensQueries.createRefreshToken({
      tokenHash: successor.hash,
      userId,
      orgId,
      expiresAt: refreshExpiry(),
    }, tx);
    return true;
  });

  if (!isFirstUse && !(await refreshTokensQueries.findByHash(successor.hash, dbAdmin))) {
    logger.info(trace, 'Refresh token repeated after its session ended, nothing returned');
    throw new RefreshRaceError();
  }

  const accessToken = await signAccessToken({
    userId: user.id,
    orgId,
    role: membership.role as Role,
    isAdmin: user.isPlatformAdmin,
  });

  logger.info(trace, isFirstUse ? 'Refresh token rotated' : 'Refresh token repeated, same successor returned');

  return { accessToken, refreshToken: successor.raw, userId: user.id, orgId };
}

// Logging out races the renewals the page already has in flight. One that has just
// spent this token carries the session on, so end the token that replaced it.
export async function endSession(rawToken: string): Promise<{ userId: number; orgId: number } | undefined> {
  const token = await refreshTokensQueries.findAnyByHash(hashToken(rawToken), dbAdmin);
  if (!token) return undefined;

  if (isPastGrace(token.revokedAt)) {
    await revokeAllIfSpent(rawToken, token.userId);
    return undefined;
  }

  const ended = await refreshTokensQueries.revokeToken(token.id, dbAdmin);
  return ended ?? endSession(successorOf(rawToken).raw);
}
