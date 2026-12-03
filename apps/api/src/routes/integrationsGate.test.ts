import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import express from 'express';
import type { Request, Response } from 'express';
import type { AddressInfo } from 'node:net';

// integrations.test.ts mocks isQbConfigured and isShopifyConfigured to true, so
// nothing there ever reaches the 501 guards. Deleting both left all 2,483 API
// tests green, which matters because "both connectors are gated off in
// production" is a safety property the product leans on: the partner credentials
// have not been issued, and the guard is the only thing standing between a
// partial credential set in the environment and a connector coming half-open.
//
// Separate file rather than a module-registry dance inside the other one: the
// whole point is the opposite configuration.
//
// Xero and Plaid were absent from the table below until 2026-12-02, and the
// config mock above was missing their two isConfigured exports, which is how
// nothing noticed: with no row reaching xeroGuard or plaidGuard, neither guard
// body ever ran. Adding a xero row before fixing the mock answered 500 rather
// than 501. These are the two connectors live in production.

// lib/db.ts opens two postgres clients at module load, and this graph now
// reaches it. Without the mock every such test file leaks a pool.
// Same shape the other route tests use: run the callback with a stub tx, so
// the test exercises the handler rather than a real transaction.
vi.mock('../lib/rls.js', () => ({
  withRlsContext: vi.fn((_orgId: number, _isAdmin: boolean, fn: (tx: unknown) => Promise<unknown>) => fn({})),
}));
vi.mock('../lib/db.js', () => ({ dbAdmin: {}, db: {} }));
vi.mock('../config.js', () => ({
  env: { APP_URL: 'http://localhost:3000', NODE_ENV: 'test' },
  isQbConfigured: () => false,
  isShopifyConfigured: () => false,
  isSquareConfigured: () => false,
  isPlaidConfigured: () => false,
  isXeroConfigured: () => false,
}));

vi.mock('../lib/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn().mockReturnValue({}) },
}));

const { integrationsRouter, integrationsCallbackRouter } = await import('./integrations.js');

let server: http.Server;
let baseUrl: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  // The real router expects authMiddleware to have run. An unconfigured
  // connector has to answer 501 before it looks at anything else, so a caller
  // that is fully authenticated is the harder case to get right.
  app.use((req: Request, _res: Response, next) => {
    const now = Math.floor(Date.now() / 1000);
    (req as Request & { user?: unknown }).user = {
      sub: '1',
      org_id: 10,
      role: 'owner' as const,
      isAdmin: false,
      iat: now,
      exp: now + 900,
    };
    next();
  });
  app.use('/integrations', integrationsRouter);
  app.use('/integrations', integrationsCallbackRouter);

  server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

const GATED = [
  ['POST', '/integrations/quickbooks/connect'],
  ['GET', '/integrations/quickbooks/status'],
  ['POST', '/integrations/quickbooks/sync'],
  ['DELETE', '/integrations/quickbooks'],
  ['GET', '/integrations/quickbooks/callback'],
  ['POST', '/integrations/shopify/connect'],
  ['GET', '/integrations/shopify/status'],
  ['POST', '/integrations/shopify/sync'],
  ['DELETE', '/integrations/shopify'],
  ['GET', '/integrations/shopify/callback'],
  ['POST', '/integrations/square/connect'],
  ['GET', '/integrations/square/status'],
  ['POST', '/integrations/square/sync'],
  ['DELETE', '/integrations/square'],
  ['GET', '/integrations/square/callback'],
  ['POST', '/integrations/xero/connect'],
  ['GET', '/integrations/xero/status'],
  ['POST', '/integrations/xero/sync'],
  ['DELETE', '/integrations/xero'],
  ['GET', '/integrations/xero/callback'],
  // Plaid has no OAuth callback: Link runs in the browser and hands back a
  // public token, so exchange is the equivalent entry point.
  ['GET', '/integrations/plaid/status'],
  ['POST', '/integrations/plaid/link-token'],
  ['POST', '/integrations/plaid/exchange'],
  ['POST', '/integrations/plaid/sync'],
  ['DELETE', '/integrations/plaid'],
] as const;

describe('connector routes with no partner credentials configured', () => {
  it.each(GATED)('%s %s answers 501', async (method, path) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
    });

    expect(res.status).toBe(501);
    expect((await res.json()).error.code).toBe('INTEGRATION_NOT_CONFIGURED');
  });

  // The callback routes are the ones that matter most: they are where an
  // unauthenticated third party can reach the app, so a half-open connector
  // there hands `shop` and `code` to an exchange that would run with the app's
  // own client secret.
  it('refuses the OAuth callbacks before reading any query parameter', async () => {
    const res = await fetch(
      `${baseUrl}/integrations/shopify/callback?shop=evil.myshopify.com&code=x&state=y&hmac=z`,
    );

    expect(res.status).toBe(501);
  });
});
