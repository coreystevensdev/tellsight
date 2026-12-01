import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import express from 'express';
import type { AddressInfo } from 'node:net';

// A repeated query parameter arrives as an array. Express 5's default parser is
// the simple one, so `?code=a&code=b` yields ['a','b'] while `?code[]=a` is just
// a key named "code[]" with a string value. That matters for how far this can
// go: an array here always has two or more elements, so it stringifies with a
// comma and the realmId format check rejects it on its own. `code` has no
// format check, which is the part that was reaching the token exchange.
//
// These callbacks had no test file at all before this one.

vi.mock('../lib/rls.js', () => ({
  withRlsContext: vi.fn((_o: number, _a: boolean, fn: (tx: unknown) => Promise<unknown>) => fn({})),
}));
vi.mock('../lib/db.js', () => ({ dbAdmin: {}, db: {} }));
vi.mock('../config.js', () => ({
  env: { APP_URL: 'http://localhost:3000', NODE_ENV: 'test' },
  isQbConfigured: () => true,
  isShopifyConfigured: () => true,
  isSquareConfigured: () => true,
  isXeroConfigured: () => true,
}));
vi.mock('../lib/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn().mockReturnValue({}) },
}));

// Past the state and nonce gates, so the test reaches the parameter handling.
vi.mock('../services/integrations/oauthState.js', () => ({
  takeOAuthState: vi.fn(async (_p: string, state?: unknown) =>
    typeof state === 'string' && state ? { orgId: 1, userId: 1, nonce: 'n' } : null,
  ),
  nonceMatches: vi.fn(() => true),
  oauthNonceCookie: (p: string) => `oauth_nonce_${p}`,
}));

const exchangeCode = vi.fn(async () => ({
  accessToken: 'at',
  refreshToken: 'rt',
  expiresIn: 3600,
  realmId: '123',
}));
vi.mock('../services/integrations/quickbooks/oauth.js', () => ({
  exchangeCode,
  isValidRealmId: () => true,
}));

const { integrationsCallbackRouter } = await import('./integrations.js');

let server: http.Server;
let baseUrl: string;

beforeAll(async () => {
  const app = express();
  app.use((req, _res, next) => {
    (req as unknown as { cookies: Record<string, string> }).cookies = { oauth_nonce_quickbooks: 'n' };
    next();
  });
  app.use('/integrations', integrationsCallbackRouter);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const qb = (qs: string) =>
  fetch(`${baseUrl}/integrations/quickbooks/callback?${qs}`, { redirect: 'manual' });

describe('a repeated query parameter is not a string', () => {
  it('does not hand a repeated code to the token exchange', async () => {
    exchangeCode.mockClear();

    const res = await qb('code=good&code=evil&realmId=123&state=s');

    // The redirect is the same one a missing code gets. What matters is the
    // call that did not happen: before this fix, exchangeCode received the
    // array ['good','evil'].
    expect(exchangeCode).not.toHaveBeenCalled();
    expect(res.headers.get('location')).toContain('qb=error');
  });

  it('does not hand a repeated realmId to the token exchange', async () => {
    exchangeCode.mockClear();

    const res = await qb('code=good&realmId=123&realmId=456&state=s');

    expect(exchangeCode).not.toHaveBeenCalled();
    expect(res.headers.get('location')).toContain('qb=error');
  });

  it('rejects a repeated state rather than looking it up as an array', async () => {
    exchangeCode.mockClear();

    const res = await qb('code=good&realmId=123&state=a&state=b');

    expect(exchangeCode).not.toHaveBeenCalled();
    expect(res.headers.get('location')).toContain('qb=error');
  });

  it('still accepts the ordinary single-valued callback', async () => {
    exchangeCode.mockClear();

    await qb('code=good&realmId=123&state=s');

    expect(exchangeCode).toHaveBeenCalledTimes(1);
    // Strings, not arrays, which is the whole point.
    expect(exchangeCode).toHaveBeenCalledWith('good', '123');
  });
});
