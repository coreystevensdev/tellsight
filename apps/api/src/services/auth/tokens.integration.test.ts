import { createHash } from 'node:crypto';

import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { orgs, refreshTokens, userOrgs, users } from '../../db/schema.js';
import { AuthenticationError, RefreshRaceError } from '../../lib/appError.js';
import { revokeAllForUser } from '../../db/queries/refreshTokens.js';
import { dbAdmin } from '../../lib/db.js';
import { createTokenPair, endSession, rotateRefreshToken } from './tokens.js';

// A double click, five tabs reopening together and a reload that cancels the
// response with the new cookie all present one refresh token twice. Each could
// read as theft and sign the person out of every device. What tells them apart
// is a timestamp and a row lock, so this needs Postgres rather than mocks.

const createdOrgs: number[] = [];
const createdUsers: number[] = [];

afterAll(async () => {
  if (createdUsers.length) await dbAdmin.delete(users).where(inArray(users.id, createdUsers));
  if (createdOrgs.length) await dbAdmin.delete(orgs).where(inArray(orgs.id, createdOrgs));
});

const hashOf = (raw: string) => createHash('sha256').update(raw).digest('hex');

async function signInTwice() {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const [org] = await dbAdmin
    .insert(orgs)
    .values({ name: 'Repeat', slug: `repeat-${suffix}` })
    .returning({ id: orgs.id });
  createdOrgs.push(org!.id);
  const [user] = await dbAdmin
    .insert(users)
    .values({ email: `repeat-${suffix}@example.com`, name: 'Repeat' })
    .returning({ id: users.id });
  createdUsers.push(user!.id);
  await dbAdmin.insert(userOrgs).values({ userId: user!.id, orgId: org!.id, role: 'owner' });

  const laptop = await createTokenPair(user!.id, org!.id, 'owner', false);
  const phone = await createTokenPair(user!.id, org!.id, 'owner', false);
  return { userId: user!.id, orgId: org!.id, laptop: laptop.refreshToken, phone: phone.refreshToken };
}

async function liveTokens(userId: number) {
  const rows = await dbAdmin
    .select({ tokenHash: refreshTokens.tokenHash })
    .from(refreshTokens)
    .where(and(eq(refreshTokens.userId, userId), isNull(refreshTokens.revokedAt)));
  return rows.map((row) => row.tokenHash);
}

function revokedSecondsAgo(raw: string, seconds: number) {
  return dbAdmin
    .update(refreshTokens)
    .set({ revokedAt: new Date(Date.now() - seconds * 1000) })
    .where(eq(refreshTokens.tokenHash, hashOf(raw)));
}

async function queuedForARowLock(expected: number) {
  await vi.waitFor(async () => {
    const [row] = await dbAdmin.execute<{ waiting: number }>(sql`
      SELECT count(*)::int AS waiting FROM pg_stat_activity
      WHERE wait_event_type = 'Lock' AND query ILIKE 'update "refresh_tokens"%'
    `);
    expect(row!.waiting).toBe(expected);
  }, { timeout: 10_000 });
}

describe('a refresh token presented more than once', () => {
  it('gets the same successor back nine seconds later and signs nobody out', async () => {
    const { userId, laptop, phone } = await signInTwice();

    const first = await rotateRefreshToken(laptop);
    await revokedSecondsAgo(laptop, 9);
    const second = await rotateRefreshToken(laptop);

    expect(second.refreshToken).toBe(first.refreshToken);
    expect((await liveTokens(userId)).sort()).toEqual([hashOf(phone), hashOf(first.refreshToken)].sort());
  });

  it('gives five tabs reopening together one session between them', async () => {
    const { userId, laptop, phone } = await signInTwice();

    const tabs = await Promise.all(Array.from({ length: 5 }, () => rotateRefreshToken(laptop)));

    const [successor, ...others] = new Set(tabs.map((tab) => tab.refreshToken));
    expect(others).toEqual([]);
    expect((await liveTokens(userId)).sort()).toEqual([hashOf(phone), hashOf(successor!)].sort());
  });

  it('signs every device out when the repeat comes after ten seconds', async () => {
    const { userId, laptop } = await signInTwice();
    await rotateRefreshToken(laptop);
    await revokedSecondsAgo(laptop, 11);

    await expect(rotateRefreshToken(laptop)).rejects.toThrow(AuthenticationError);

    expect(await liveTokens(userId)).toEqual([]);
  });

  // The cost of the grace period is that a copied token used inside it works.
  // This is the limit on that cost: both parties now hold one token, so whichever
  // renews second presents a spent one.
  it('still catches a thief who got in during the ten seconds, at the next renewal', async () => {
    const { userId, laptop } = await signInTwice();
    const owner = await rotateRefreshToken(laptop);
    const thief = await rotateRefreshToken(laptop);

    await rotateRefreshToken(thief.refreshToken);
    await revokedSecondsAgo(thief.refreshToken, 11);

    await expect(rotateRefreshToken(owner.refreshToken)).rejects.toThrow(AuthenticationError);
    expect(await liveTokens(userId)).toEqual([]);
  });

  it('gets nothing once the session has been signed out, and costs the other devices nothing', async () => {
    const { userId, laptop, phone } = await signInTwice();
    const { refreshToken } = await rotateRefreshToken(laptop);
    await endSession(refreshToken);

    await expect(rotateRefreshToken(laptop)).rejects.toThrow(RefreshRaceError);

    expect(await liveTokens(userId)).toEqual([hashOf(phone)]);
  });
});

describe('logging out', () => {
  it('ends the session that a renewal has just carried on', async () => {
    const { userId, orgId, laptop, phone } = await signInTwice();
    await rotateRefreshToken(laptop);

    expect(await endSession(laptop)).toMatchObject({ userId, orgId });

    expect(await liveTokens(userId)).toEqual([hashOf(phone)]);
  });

  // Holding the row puts them in order: both have read the token as live, and the
  // renewal is first in line to spend it.
  it('ends it even when the renewal wins by a moment', async () => {
    const { userId, laptop, phone } = await signInTwice();

    const both = await dbAdmin.transaction(async (tx) => {
      await tx.select().from(refreshTokens).where(eq(refreshTokens.tokenHash, hashOf(laptop))).for('update');
      const renewal = rotateRefreshToken(laptop);
      await queuedForARowLock(1);
      const logout = endSession(laptop);
      await queuedForARowLock(2);
      return [renewal, logout];
    });
    await Promise.all(both);

    expect(await liveTokens(userId)).toEqual([hashOf(phone)]);
  });

  // The owner's cookies go with the logout, so this is the last time anyone will
  // present the spent token. Missed here, whoever renewed with it stays signed in.
  it('signs every device out when the token was renewed long before', async () => {
    const { userId, laptop } = await signInTwice();
    await rotateRefreshToken(laptop);
    await revokedSecondsAgo(laptop, 11);

    await endSession(laptop);

    expect(await liveTokens(userId)).toEqual([]);
  });

  it('costs the other devices nothing when the token was only signed out before', async () => {
    const { userId, laptop, phone } = await signInTwice();
    await endSession(laptop);
    await revokedSecondsAgo(laptop, 11);

    await endSession(laptop);

    expect(await liveTokens(userId)).toEqual([hashOf(phone)]);
  });
});

// The reset arrives while a renewal holds the row, so the token that renewal is
// about to write doesn't exist yet and can't be ended in the same pass.
it('leaves nobody signed in when a password reset meets a renewal', async () => {
  const { userId, laptop } = await signInTwice();

  const both = await dbAdmin.transaction(async (tx) => {
    await tx.select().from(refreshTokens).where(eq(refreshTokens.tokenHash, hashOf(laptop))).for('update');
    const renewal = rotateRefreshToken(laptop);
    await queuedForARowLock(1);
    const reset = revokeAllForUser(userId, dbAdmin);
    await queuedForARowLock(2);
    return [renewal, reset];
  });
  await Promise.all(both);

  expect(await liveTokens(userId)).toEqual([]);
});

// Taken for theft, the phone would sign the laptop out again, and the laptop's
// dead token would then do the same to the phone, back and forth for good.
it('lets an old device come back after a password reset without ending the new session', async () => {
  const { userId, orgId, phone } = await signInTwice();
  await revokeAllForUser(userId, dbAdmin);
  await revokedSecondsAgo(phone, 11);
  const laptop = await createTokenPair(userId, orgId, 'owner', false);

  await expect(rotateRefreshToken(phone)).rejects.toThrow(AuthenticationError);

  expect(await liveTokens(userId)).toEqual([hashOf(laptop.refreshToken)]);
});

it('writes nothing for someone who is no longer in the organization', async () => {
  const { userId, laptop, phone } = await signInTwice();
  await dbAdmin.delete(userOrgs).where(eq(userOrgs.userId, userId));

  await expect(rotateRefreshToken(laptop)).rejects.toThrow('Organization membership not found');

  expect((await liveTokens(userId)).sort()).toEqual([hashOf(laptop), hashOf(phone)].sort());
});

it('does not mistake an expired refresh token for a stolen one', async () => {
  const { userId, orgId, laptop, phone } = await signInTwice();
  await dbAdmin.insert(refreshTokens).values({
    tokenHash: hashOf(`expired-${laptop}`),
    userId,
    orgId,
    expiresAt: new Date(Date.now() - 1000),
  });

  await expect(rotateRefreshToken(`expired-${laptop}`)).rejects.toThrow(AuthenticationError);

  expect(await liveTokens(userId)).toEqual(expect.arrayContaining([hashOf(laptop), hashOf(phone)]));
});
