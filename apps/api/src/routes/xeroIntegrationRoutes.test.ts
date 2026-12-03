import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'node:http';

const mockVerifyAccessToken = vi.fn();
const mockGetByOrgAndProvider = vi.fn();
const mockDeleteByOrgAndProvider = vi.fn();
const mockGenerateAuthUrl = vi.fn();
const mockRevokeToken = vi.fn();
const mockEnqueueSyncJob = vi.fn();
const mockRemoveDailySync = vi.fn();
const mockTrackEvent = vi.fn();
const mockAuditAuth = vi.fn();

vi.mock('../services/auth/tokens.js', () => ({ verifyAccessToken: mockVerifyAccessToken }));

vi.mock('../db/queries/index.js', () => ({
  integrationConnectionsQueries: {
    getByOrgAndProvider: mockGetByOrgAndProvider,
    deleteByOrgAndProvider: mockDeleteByOrgAndProvider,
  },
}));

vi.mock('../lib/rls.js', () => ({
  withRlsContext: vi.fn(
    (_orgId: number, _isAdmin: boolean, fn: (tx: unknown) => Promise<unknown>) => fn({}),
  ),
}));
vi.mock('../lib/db.js', () => ({ dbAdmin: {}, db: {} }));

// Backed by a real Map so /connect's state binding is exercised rather than
// stubbed: the binding is the security property, and a handler that stores
// nothing would pass against a mocked putOAuthState.
const oauthStore = new Map<string, string>();
vi.mock('../lib/redis.js', () => ({
  redis: {
    set: vi.fn(async (k: string, v: string) => {
      oauthStore.set(k, v);
      return 'OK';
    }),
    get: vi.fn(async (k: string) => oauthStore.get(k) ?? null),
    del: vi.fn(async (k: string) => (oauthStore.delete(k) ? 1 : 0)),
    getdel: vi.fn(async (k: string) => {
      const v = oauthStore.get(k) ?? null;
      oauthStore.delete(k);
      return v;
    }),
  },
}));

vi.mock('../services/integrations/xero/oauth.js', () => ({
  generateAuthUrl: mockGenerateAuthUrl,
  revokeToken: mockRevokeToken,
}));
vi.mock('../services/integrations/xero/worker.js', () => ({ enqueueSyncJob: mockEnqueueSyncJob }));
vi.mock('../services/integrations/xero/scheduler.js', () => ({
  removeDailySync: mockRemoveDailySync,
}));
vi.mock('../services/analytics/trackEvent.js', () => ({ trackEvent: mockTrackEvent }));
vi.mock('../services/audit/auditService.js', () => ({
  audit: vi.fn(),
  auditAuth: (...args: unknown[]) => mockAuditAuth(...args),
}));

vi.mock('../config.js', () => ({
  env: { NODE_ENV: 'test', APP_URL: 'http://localhost:3000' },
}));

vi.mock('../lib/logger.js', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn().mockReturnValue({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  },
}));

const express = (await import('express')).default;
const { createTestApp } = await import('../test/helpers/testApp.js');
const { authMiddleware } = await import('../middleware/authMiddleware.js');
const { registerXeroIntegrationRoutes } = await import('./xeroIntegrationRoutes.js');

let server: http.Server;
let baseUrl: string;

beforeAll(async () => {
  const router = express.Router();
  registerXeroIntegrationRoutes(router);

  const result = await createTestApp((app) => {
    app.use(authMiddleware);
    app.use('/integrations', router);
  });
  server = result.server;
  baseUrl = result.baseUrl;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

beforeEach(() => {
  vi.clearAllMocks();
  oauthStore.clear();
});

function payload(overrides: Partial<{ role: string; org_id: number }> = {}) {
  const now = Math.floor(Date.now() / 1000);
  return { sub: '5', org_id: 10, role: 'owner', isAdmin: false, iat: now, exp: now + 900, ...overrides };
}

const headers = { Cookie: 'access_token=valid-jwt', 'Content-Type': 'application/json' };

const connection = (overrides: Record<string, unknown> = {}) => ({
  id: 3,
  providerTenantId: 'Demo Company (UK)',
  syncStatus: 'idle',
  lastSyncedAt: new Date('2026-11-30T03:00:00Z'),
  syncError: null,
  createdAt: new Date('2026-11-14T12:00:00Z'),
  encryptedRefreshToken: 'enc-refresh',
  ...overrides,
});

describe('POST /integrations/xero/connect', () => {
  it('binds the flow to the caller org server-side, not to anything the browser sends', async () => {
    mockVerifyAccessToken.mockResolvedValueOnce(payload());
    mockGetByOrgAndProvider.mockResolvedValueOnce(null);
    mockGenerateAuthUrl.mockReturnValueOnce({
      authUrl: 'https://login.xero.com/identity/connect/authorize?x=1',
      state: 'state-abc',
    });

    const res = await fetch(`${baseUrl}/integrations/xero/connect`, { method: 'POST', headers });
    const json = (await res.json()) as { data: { authUrl: string } };

    expect(res.status).toBe(200);
    expect(json.data.authUrl).toBe('https://login.xero.com/identity/connect/authorize?x=1');

    const stored = JSON.parse(oauthStore.get('oauth:state:xero:state-abc')!);
    expect(stored.orgId).toBe(10);
    expect(stored.userId).toBe(5);
    expect(stored.nonce).toMatch(/^[0-9a-f]{32}$/);
    // The nonce ties the flow to this browser, so it has to reach it as a cookie.
    expect(res.headers.get('set-cookie')).toContain(`xero_oauth_nonce=${stored.nonce}`);
  });

  it('refuses a second connection rather than overwriting the first', async () => {
    mockVerifyAccessToken.mockResolvedValueOnce(payload());
    mockGetByOrgAndProvider.mockResolvedValueOnce(connection());

    const res = await fetch(`${baseUrl}/integrations/xero/connect`, { method: 'POST', headers });
    const json = (await res.json()) as { error: { code: string } };

    expect(res.status).toBe(409);
    expect(json.error.code).toBe('ALREADY_CONNECTED');
    expect(mockGenerateAuthUrl).not.toHaveBeenCalled();
  });

  it('is behind auth, so an anonymous caller cannot start a flow', async () => {
    const res = await fetch(`${baseUrl}/integrations/xero/connect`, { method: 'POST' });

    expect(res.status).toBe(401);
    expect(oauthStore.size).toBe(0);
  });

  // Designed, not accidental: the connector route table in
  // docs/superpowers/specs/2026-04-15-quickbooks-integration-design.md marks only
  // disconnect as owner-only, and Xero follows QuickBooks. Plaid is the
  // deliberate exception, where linking a bank is owner-gated.
  it('lets a member connect, which is the documented posture for accounting connectors', async () => {
    mockVerifyAccessToken.mockResolvedValueOnce(payload({ role: 'member' }));
    mockGetByOrgAndProvider.mockResolvedValueOnce(null);
    mockGenerateAuthUrl.mockReturnValueOnce({ authUrl: 'https://login.xero.com/x', state: 's' });

    const res = await fetch(`${baseUrl}/integrations/xero/connect`, { method: 'POST', headers });

    expect(res.status).toBe(200);
  });
});

describe('GET /integrations/xero/status', () => {
  it('reports not connected without inventing the rest of the payload', async () => {
    mockVerifyAccessToken.mockResolvedValueOnce(payload());
    mockGetByOrgAndProvider.mockResolvedValueOnce(null);

    const res = await fetch(`${baseUrl}/integrations/xero/status`, { headers });
    const json = (await res.json()) as { data: Record<string, unknown> };

    expect(res.status).toBe(200);
    expect(json.data).toEqual({ connected: false });
  });

  it('surfaces the tenant as companyName and carries the last sync error', async () => {
    mockVerifyAccessToken.mockResolvedValueOnce(payload());
    mockGetByOrgAndProvider.mockResolvedValueOnce(
      connection({ syncStatus: 'error', syncError: 'Token revoked' }),
    );

    const res = await fetch(`${baseUrl}/integrations/xero/status`, { headers });
    const json = (await res.json()) as {
      data: { connected: boolean; provider: string; companyName: string; syncError: string };
    };

    expect(json.data.connected).toBe(true);
    expect(json.data.provider).toBe('xero');
    // The column is providerTenantId; the UI shows it as the company name.
    expect(json.data.companyName).toBe('Demo Company (UK)');
    expect(json.data.syncError).toBe('Token revoked');
  });
});

describe('POST /integrations/xero/sync', () => {
  it('enqueues a manual sync for an idle connection', async () => {
    mockVerifyAccessToken.mockResolvedValueOnce(payload());
    mockGetByOrgAndProvider.mockResolvedValueOnce(connection());

    const res = await fetch(`${baseUrl}/integrations/xero/sync`, { method: 'POST', headers });

    expect(res.status).toBe(200);
    expect(mockEnqueueSyncJob).toHaveBeenCalledWith(3, 'manual');
  });

  // DW-283: Xero destroys the previous refresh token on rotation, so a manual
  // sync starting alongside a scheduled one is a race over one token. Refusing
  // here is what removes the common way to reach it, and the refusal is only
  // worth anything if nothing was enqueued.
  it('refuses a second sync while one is running, and enqueues nothing', async () => {
    mockVerifyAccessToken.mockResolvedValueOnce(payload());
    mockGetByOrgAndProvider.mockResolvedValueOnce(connection({ syncStatus: 'syncing' }));

    const res = await fetch(`${baseUrl}/integrations/xero/sync`, { method: 'POST', headers });
    const json = (await res.json()) as { error: { code: string } };

    expect(res.status).toBe(409);
    expect(json.error.code).toBe('SYNC_IN_PROGRESS');
    expect(mockEnqueueSyncJob).not.toHaveBeenCalled();
  });

  it('404s when nothing is connected', async () => {
    mockVerifyAccessToken.mockResolvedValueOnce(payload());
    mockGetByOrgAndProvider.mockResolvedValueOnce(null);

    const res = await fetch(`${baseUrl}/integrations/xero/sync`, { method: 'POST', headers });
    const json = (await res.json()) as { error: { code: string } };

    expect(res.status).toBe(404);
    expect(json.error.code).toBe('NOT_CONNECTED');
    expect(mockEnqueueSyncJob).not.toHaveBeenCalled();
  });
});

describe('DELETE /integrations/xero', () => {
  it('revokes at the vendor, drops the schedule and deletes the row, in that order', async () => {
    mockVerifyAccessToken.mockResolvedValueOnce(payload());
    mockGetByOrgAndProvider.mockResolvedValueOnce(connection());

    const res = await fetch(`${baseUrl}/integrations/xero`, { method: 'DELETE', headers });

    expect(res.status).toBe(200);
    // Revoking after the row is gone would leave a live token at Xero with
    // nothing left here pointing at it.
    expect(mockRevokeToken).toHaveBeenCalledWith('enc-refresh');
    expect(mockRemoveDailySync).toHaveBeenCalledWith(10);
    expect(mockDeleteByOrgAndProvider).toHaveBeenCalled();
    expect(mockRevokeToken.mock.invocationCallOrder[0]!).toBeLessThan(
      mockDeleteByOrgAndProvider.mock.invocationCallOrder[0]!,
    );
    expect(mockAuditAuth).toHaveBeenCalled();
  });

  it('403s a member before the handler reads anything', async () => {
    mockVerifyAccessToken.mockResolvedValueOnce(payload({ role: 'member' }));

    const res = await fetch(`${baseUrl}/integrations/xero`, { method: 'DELETE', headers });
    const json = (await res.json()) as { error: { code: string } };

    expect(res.status).toBe(403);
    expect(json.error.code).toBe('FORBIDDEN');
    // No connection is queued above on purpose. The status code is the lesser
    // half of this: roleGuard has to short-circuit ahead of the lookup, so a
    // member's call reaches neither the database nor Xero.
    expect(mockGetByOrgAndProvider).not.toHaveBeenCalled();
    expect(mockRevokeToken).not.toHaveBeenCalled();
    expect(mockDeleteByOrgAndProvider).not.toHaveBeenCalled();
  });

  it('404s when nothing is connected, without calling the vendor', async () => {
    mockVerifyAccessToken.mockResolvedValueOnce(payload());
    mockGetByOrgAndProvider.mockResolvedValueOnce(null);

    const res = await fetch(`${baseUrl}/integrations/xero`, { method: 'DELETE', headers });

    expect(res.status).toBe(404);
    expect(mockRevokeToken).not.toHaveBeenCalled();
  });
});
