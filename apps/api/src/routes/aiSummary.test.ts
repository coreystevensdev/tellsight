import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'node:http';

import { computeStats, assignIds } from '../services/curation/computation.js';
import { StatType } from '../services/curation/types.js';
import type { IdentifiedStat } from '../services/curation/types.js';
import { statCitationTotal } from '../lib/metrics.js';

vi.mock('../config.js', () => ({
  env: {
    CLAUDE_API_KEY: 'test-key',
    CLAUDE_MODEL: 'claude-sonnet-4-6',
  },
  // integrations.ts calls these in router-level guards that run ahead of every
  // route under /quickbooks and /shopify. Without them on the mock the call is
  // undefined, the guard throws, and the request 500s before reaching the
  // owner check further down.
  isQbConfigured: () => true,
  isShopifyConfigured: () => true,
}));

vi.mock('../lib/logger.js', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn().mockReturnValue({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  },
}));

vi.mock('../lib/redis.js', () => ({
  redis: { connect: vi.fn(), on: vi.fn(), ping: vi.fn() },
}));

vi.mock('../lib/db.js', () => ({
  db: {},
  dbAdmin: {},
}));

const mockGetCachedSummary = vi.fn();
const mockGetLatestSummary = vi.fn();
const mockGetMonthlyAiUsageCount = vi.fn().mockResolvedValue(0);
const mockGetRowsByDataset = vi.fn().mockResolvedValue([]);
const mockGetBusinessProfile = vi.fn().mockResolvedValue(null);
const mockGetRowCount = vi.fn().mockResolvedValue(100);
const mockGetSeedOrgId = vi.fn();
const mockGetDatasetById = vi.fn();
vi.mock('../db/queries/index.js', () => ({
  aiSummariesQueries: {
    getCachedSummary: (...args: unknown[]) => mockGetCachedSummary(...args),
    getLatestSummary: (...args: unknown[]) => mockGetLatestSummary(...args),
  },
  analyticsEventsQueries: {
    getMonthlyAiUsageCount: (...args: unknown[]) => mockGetMonthlyAiUsageCount(...args),
  },
  dataRowsQueries: {
    getRowCount: (...args: unknown[]) => mockGetRowCount(...args),
    getRowsByDataset: (...args: unknown[]) => mockGetRowsByDataset(...args),
  },
  datasetsQueries: {
    getDatasetById: (...args: unknown[]) => mockGetDatasetById(...args),
  },
  orgsQueries: {
    getBusinessProfile: (...args: unknown[]) => mockGetBusinessProfile(...args),
    getSeedOrgId: () => mockGetSeedOrgId(),
  },
  subscriptionsQueries: {
    getActiveTier: vi.fn().mockResolvedValue('free'),
  },
}));

vi.mock('../lib/metrics.js', () => ({
  aiSummaryTotal: { inc: vi.fn() },
  aiTokensUsed: { inc: vi.fn() },
  statCitationTotal: { inc: vi.fn() },
}));

const mockTrackEvent = vi.fn();
vi.mock('../services/analytics/trackEvent.js', () => ({
  trackEvent: (...args: unknown[]) => mockTrackEvent(...args),
}));

vi.mock('../lib/rls.js', () => ({
  withRlsContext: vi.fn((_orgId: number, _isAdmin: boolean, fn: (tx: unknown) => Promise<unknown>) => fn({})),
}));

const mockStreamToSSE = vi.fn();
vi.mock('../services/aiInterpretation/streamHandler.js', () => ({
  streamToSSE: (...args: unknown[]) => mockStreamToSSE(...args),
}));

vi.mock('../middleware/rateLimiter.js', () => ({
  rateLimitAi: (_req: unknown, _res: unknown, next: () => void) => next(),
  rateLimitPublic: (_req: unknown, _res: unknown, next: () => void) => next(),
  rateLimitAuth: (_req: unknown, _res: unknown, next: () => void) => next(),
  rateLimitDashboardCompute: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

vi.mock('../services/auth/tokens.js', () => ({
  verifyAccessToken: vi.fn(),
}));

// Stubbed for the same reason authMiddleware is: these are wiring tests, and the
// user the stub above sets has to survive to the guards unchanged. The middleware
// itself is covered in middleware/currentMembership.test.ts.
vi.mock('../middleware/currentMembership.js', () => ({
  currentMembership: vi.fn((_req: unknown, _res: unknown, next: () => void) => next()),
}));

vi.mock('../middleware/authMiddleware.js', () => ({
  authMiddleware: vi.fn((req: unknown, _res: unknown, next: () => void) => {
    (req as { user: { sub: string; org_id: number } }).user = { sub: '1', org_id: 1 };
    next();
  }),
}));

vi.mock('../middleware/subscriptionGate.js', () => ({
  subscriptionGate: vi.fn((req: unknown, _res: unknown, next: () => void) => {
    (req as { subscriptionTier: string }).subscriptionTier = 'free';
    next();
  }),
}));

vi.mock('../db/queries/subscriptions.js', () => ({
  getActiveTier: vi.fn().mockResolvedValue('free'),
}));

const { createTestApp } = await import('../test/helpers/testApp.js');
const { withRlsContext } = await import('../lib/rls.js');
const { default: protectedRouter } = await import('./protected.js');
const { publicCitationRouter } = await import('./aiSummary.js');

let server: http.Server;
let baseUrl: string;

beforeAll(async () => {
  const result = await createTestApp((app) => {
    app.use('/', protectedRouter);
  });
  server = result.server;
  baseUrl = result.baseUrl;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

// This file is the only place the real protectedRouter is mounted, so it is the
// only place the router's own guard wiring can be checked. Nothing asserted it,
// and deleting roleGuard('admin') from protected.ts left all 2,303 tests green
// while any authenticated user reached every /admin route.
//
// The authMiddleware stub above sets a user with no isAdmin, so roleGuard should
// reject before the handler runs. Without the guard the request reaches
// adminRouter, whose services are unmocked here, and the status stops being 403.
describe('protectedRouter guard wiring', () => {
  it('refuses a non-admin on /admin routes', async () => {
    const res = await fetch(`${baseUrl}/admin/orgs`);

    expect(res.status).toBe(403);
    const body = (await res.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe('FORBIDDEN');
  });

  // The same caller must still reach a non-admin route, or the test above would
  // also pass with the whole router broken.
  it('still lets that caller reach a non-admin route', async () => {
    const res = await fetch(`${baseUrl}/ai-summaries/1/latest`);

    expect(res.status).not.toBe(403);
  });

  // integrations.test.ts mocks roleGuard to a pass-through and its createMockReq
  // hardcodes role 'owner', so the real owner guard on the two disconnect routes
  // was never exercised from either side. Stripping every roleGuard in the repo
  // failed 12 tests and not one was in that file, leaving a plain org member able
  // to disconnect the org's QuickBooks or Shopify connection.
  //
  // The auth stub above sets a user with no role at all, so role !== 'owner'.
  it.each(['/integrations/quickbooks', '/integrations/shopify'])(
    'refuses a non-owner disconnecting %s',
    async (path) => {
      const res = await fetch(`${baseUrl}${path}`, { method: 'DELETE' });

      expect(res.status).toBe(403);
      const body = (await res.json()) as { error?: { code?: string } };
      expect(body.error?.code).toBe('FORBIDDEN');
    },
  );

  // Same caller on an integrations route with no owner guard. Without this the
  // two above would pass just as well with the router never mounted at all.
  it('still lets that caller reach an unguarded integrations route', async () => {
    const res = await fetch(`${baseUrl}/integrations/quickbooks/status`);

    expect(res.status).not.toBe(403);
  });
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe('GET /ai-summaries/:datasetId', () => {
  it('returns cached summary as JSON when cache hits', async () => {
    mockGetCachedSummary.mockResolvedValue({
      content: 'Cached summary text',
      transparencyMetadata: { promptVersion: 'v1' },
    });

    const res = await fetch(`${baseUrl}/ai-summaries/42`);
    const body = await res.json() as { data: { content: string; fromCache: boolean } };

    expect(res.status).toBe(200);
    expect(body.data.content).toBe('Cached summary text');
    expect(body.data.fromCache).toBe(true);
    expect(mockStreamToSSE).not.toHaveBeenCalled();
  });

  it('calls streamToSSE on cache miss', async () => {
    mockGetCachedSummary.mockResolvedValue(null);
    mockStreamToSSE.mockImplementation(async (res: { end: () => void }) => {
      res.end();
      return { ok: true };
    });

    await fetch(`${baseUrl}/ai-summaries/42`);

    expect(mockStreamToSSE).toHaveBeenCalledOnce();
    const args = mockStreamToSSE.mock.calls[0]!;
    expect(args[1]).toBe(1);     // orgId
    expect(args[2]).toBe(42);    // datasetId
    expect(typeof args[3]).toBe('number'); // userId from JWT
    expect(args[4]).toBe('free'); // tier
  });

  // Production, 2026-11-24: a dashboard showing the demo asked for the demo's
  // dataset as a paying org. No rows came back, Claude wrote 156 tokens about
  // nothing, and the result was cached against that org.
  it('answers 404 for a dataset with no rows instead of generating a summary', async () => {
    mockGetCachedSummary.mockResolvedValue(null);
    mockGetRowCount.mockResolvedValueOnce(0);

    const res = await fetch(`${baseUrl}/ai-summaries/42`);
    const body = await res.json() as { error: { code: string } };

    expect(res.status).toBe(404);
    expect(body.error.code).toBe('NOT_FOUND');
    expect(mockStreamToSSE).not.toHaveBeenCalled();
    expect(mockGetMonthlyAiUsageCount).not.toHaveBeenCalled();
  });

  it('rejects invalid datasetId', async () => {
    const res = await fetch(`${baseUrl}/ai-summaries/abc`);
    const body = await res.json() as { error: { code: string } };

    expect(res.status).toBe(400);
    expect(body.error.code).toBe('VALIDATION_ERROR');
  });

  it('rejects negative datasetId', async () => {
    const res = await fetch(`${baseUrl}/ai-summaries/-1`);
    expect(res.status).toBe(400);
  });

  it('fires AI_SUMMARY_REQUESTED analytics event', async () => {
    mockGetCachedSummary.mockResolvedValue({
      content: 'test',
      transparencyMetadata: {},
    });

    await fetch(`${baseUrl}/ai-summaries/42`);

    expect(mockTrackEvent).toHaveBeenCalledWith(
      1,
      1,
      'ai.summary_requested',
      { datasetId: 42 },
    );
  });
});

describe('GET /ai-summaries/:datasetId/latest', () => {
  it('returns latest summary with null staleAt when fresh', async () => {
    mockGetLatestSummary.mockResolvedValueOnce({
      content: 'Fresh cached analysis.',
      transparencyMetadata: { promptVersion: 'v1' },
      staleAt: null,
    });

    const res = await fetch(`${baseUrl}/ai-summaries/42/latest`);
    const body = await res.json() as { data: { content: string; staleAt: string | null } };

    expect(res.status).toBe(200);
    expect(body.data.content).toBe('Fresh cached analysis.');
    expect(body.data.staleAt).toBeNull();
  });

  it('surfaces staleAt as ISO string when summary is stale', async () => {
    const staleAt = new Date('2026-04-17T14:00:00.000Z');
    mockGetLatestSummary.mockResolvedValueOnce({
      content: 'Prior analysis from before the QB sync.',
      transparencyMetadata: null,
      staleAt,
    });

    const res = await fetch(`${baseUrl}/ai-summaries/42/latest`);
    const body = await res.json() as { data: { staleAt: string } };

    expect(res.status).toBe(200);
    expect(body.data.staleAt).toBe('2026-04-17T14:00:00.000Z');
  });

  it('returns 404 when no summary exists for this org + dataset', async () => {
    mockGetLatestSummary.mockResolvedValueOnce(null);

    const res = await fetch(`${baseUrl}/ai-summaries/42/latest`);
    const body = await res.json() as { error: { code: string } };

    expect(res.status).toBe(404);
    expect(body.error.code).toBe('NOT_FOUND');
  });

  it('rejects invalid datasetId', async () => {
    const res = await fetch(`${baseUrl}/ai-summaries/abc/latest`);
    expect(res.status).toBe(400);
  });

  it('scopes the query to the authenticated org', async () => {
    mockGetLatestSummary.mockResolvedValueOnce({
      content: 'x',
      transparencyMetadata: null,
      staleAt: null,
    });

    await fetch(`${baseUrl}/ai-summaries/42/latest`);

    expect(mockGetLatestSummary).toHaveBeenCalledWith(1, 42, expect.anything());
  });
});

// Real pipeline, same fixture shape as statId.test.ts: 6 Sales rows (one
// outlier) + 3 Expenses rows, enough to produce a Total (formula-kind) and
// an Anomaly (inputs-kind) stat for the route tests below.
const detailFixtureRows = [
  { id: 1, orgId: 1, datasetId: 42, sourceType: 'csv' as const, category: 'Sales', parentCategory: null, date: new Date('2025-01-01'), amount: '1000.00', label: null, metadata: null, createdAt: new Date() },
  { id: 2, orgId: 1, datasetId: 42, sourceType: 'csv' as const, category: 'Sales', parentCategory: null, date: new Date('2025-02-01'), amount: '1100.00', label: null, metadata: null, createdAt: new Date() },
  { id: 3, orgId: 1, datasetId: 42, sourceType: 'csv' as const, category: 'Sales', parentCategory: null, date: new Date('2025-03-01'), amount: '1200.00', label: null, metadata: null, createdAt: new Date() },
  { id: 4, orgId: 1, datasetId: 42, sourceType: 'csv' as const, category: 'Sales', parentCategory: null, date: new Date('2026-01-01'), amount: '1300.00', label: null, metadata: null, createdAt: new Date() },
  { id: 5, orgId: 1, datasetId: 42, sourceType: 'csv' as const, category: 'Sales', parentCategory: null, date: new Date('2026-02-01'), amount: '1400.00', label: null, metadata: null, createdAt: new Date() },
  { id: 6, orgId: 1, datasetId: 42, sourceType: 'csv' as const, category: 'Sales', parentCategory: null, date: new Date('2026-03-01'), amount: '9000.00', label: null, metadata: null, createdAt: new Date() },
  { id: 7, orgId: 1, datasetId: 42, sourceType: 'csv' as const, category: 'Expenses', parentCategory: null, date: new Date('2026-01-01'), amount: '500.00', label: null, metadata: null, createdAt: new Date() },
  { id: 8, orgId: 1, datasetId: 42, sourceType: 'csv' as const, category: 'Expenses', parentCategory: null, date: new Date('2026-02-01'), amount: '520.00', label: null, metadata: null, createdAt: new Date() },
  { id: 9, orgId: 1, datasetId: 42, sourceType: 'csv' as const, category: 'Expenses', parentCategory: null, date: new Date('2026-03-01'), amount: '510.00', label: null, metadata: null, createdAt: new Date() },
];

function detailFixtureId<T extends StatType>(
  statType: T,
  predicate: (s: Extract<IdentifiedStat, { statType: T }>) => boolean,
): string {
  const found = assignIds(computeStats(detailFixtureRows), 42).find(
    (s): s is Extract<IdentifiedStat, { statType: T }> =>
      s.statType === statType && predicate(s as Extract<IdentifiedStat, { statType: T }>),
  );
  if (!found) throw new Error(`detailFixtureRows did not produce a matching ${statType} stat`);
  return found.id;
}

describe('GET /ai-summaries/:datasetId/stats/:statId', () => {
  beforeEach(() => {
    mockGetRowsByDataset.mockResolvedValue(detailFixtureRows);
    mockGetBusinessProfile.mockResolvedValue(null);
  });

  it('returns 200 with a formula-kind detail for an arithmetic stat', async () => {
    const statId = detailFixtureId(StatType.Total, (s) => s.category === 'Sales' && s.details.scope === 'category');

    const res = await fetch(`${baseUrl}/ai-summaries/42/stats/${encodeURIComponent(statId)}`);
    const body = await res.json() as { data: { statType: string; value: number; detail: { kind: string } } };

    expect(res.status).toBe(200);
    expect(body.data.statType).toBe('total');
    expect(body.data.detail.kind).toBe('formula');
    expect(statCitationTotal.inc).toHaveBeenCalledWith({ outcome: 'ok' });
  });

  it('returns 200 with an inputs-kind detail for a statistical stat', async () => {
    const statId = detailFixtureId(StatType.Anomaly, () => true);

    const res = await fetch(`${baseUrl}/ai-summaries/42/stats/${encodeURIComponent(statId)}`);
    const body = await res.json() as { data: { detail: { kind: string } } };

    expect(res.status).toBe(200);
    expect(body.data.detail.kind).toBe('inputs');
  });

  // Expenses has 3 months of rows, Sales has 6 -- same category shape detailFixtureId
  // already uses above, same trend floor (6), one on each side of it.
  it('tells the detail endpoint when a stat is below its citation floor', async () => {
    const statId = detailFixtureId(StatType.Trend, (s) => s.category === 'Expenses');

    const res = await fetch(`${baseUrl}/ai-summaries/42/stats/${encodeURIComponent(statId)}`);
    const body = await res.json() as { data: { belowSampleFloor: unknown } };

    expect(res.status).toBe(200);
    expect(body.data.belowSampleFloor).toEqual({ sampleSize: 3, minimum: 6 });
  });

  it('reports null for a stat at its citation floor', async () => {
    const statId = detailFixtureId(StatType.Trend, (s) => s.category === 'Sales');

    const res = await fetch(`${baseUrl}/ai-summaries/42/stats/${encodeURIComponent(statId)}`);
    const body = await res.json() as { data: { belowSampleFloor: unknown } };

    expect(res.status).toBe(200);
    expect(body.data.belowSampleFloor).toBeNull();
  });

  it('returns 404 for an id that was never computed', async () => {
    const res = await fetch(`${baseUrl}/ai-summaries/42/stats/${encodeURIComponent('42:total:Nonexistent:category')}`);
    const body = await res.json() as { error: { code: string } };

    expect(res.status).toBe(404);
    expect(body.error.code).toBe('NOT_FOUND');
    expect(statCitationTotal.inc).toHaveBeenCalledWith({ outcome: 'not_found' });
  });

  it('returns 404 for a cross-org dataset, RLS-scoped fetch returns zero rows so no id ever matches', async () => {
    mockGetRowsByDataset.mockResolvedValueOnce([]);
    const statId = detailFixtureId(StatType.Total, (s) => s.category === 'Sales' && s.details.scope === 'category');

    const res = await fetch(`${baseUrl}/ai-summaries/42/stats/${encodeURIComponent(statId)}`);
    expect(res.status).toBe(404);
    expect(statCitationTotal.inc).toHaveBeenCalledWith({ outcome: 'not_found' });
  });

  it('rejects invalid datasetId', async () => {
    const res = await fetch(`${baseUrl}/ai-summaries/abc/stats/${encodeURIComponent('1:total:Sales:category')}`);
    expect(res.status).toBe(400);
  });
});

describe('GET /ai-summaries/:datasetId/stats/:statId/rows', () => {
  beforeEach(() => {
    mockGetRowsByDataset.mockResolvedValue(detailFixtureRows);
    mockGetBusinessProfile.mockResolvedValue(null);
  });

  it('returns a paginated page of source rows for a category-scoped stat', async () => {
    const statId = detailFixtureId(StatType.Total, (s) => s.category === 'Sales' && s.details.scope === 'category');

    const res = await fetch(`${baseUrl}/ai-summaries/42/stats/${encodeURIComponent(statId)}/rows?limit=2&offset=0`);
    const body = await res.json() as {
      data: unknown[];
      meta: { total: number; pagination: { page: number; pageSize: number; totalPages: number } };
    };

    expect(res.status).toBe(200);
    expect(body.data.length).toBe(2);
    expect(body.meta.total).toBe(6);
    expect(body.meta.pagination).toEqual({ page: 1, pageSize: 2, totalPages: 3 });
  });

  it('returns only the row(s) matching an anomaly citation', async () => {
    const statId = detailFixtureId(StatType.Anomaly, () => true);

    const res = await fetch(`${baseUrl}/ai-summaries/42/stats/${encodeURIComponent(statId)}/rows`);
    const body = await res.json() as { data: { category: string }[] };

    expect(res.status).toBe(200);
    expect(body.data.length).toBeGreaterThan(0);
    expect(body.data.every((r) => r.category === 'Sales')).toBe(true);
  });

  it('returns 404 for an id that was never computed', async () => {
    const res = await fetch(`${baseUrl}/ai-summaries/42/stats/${encodeURIComponent('42:total:Nonexistent:category')}/rows`);
    const body = await res.json() as { error: { code: string } };

    expect(res.status).toBe(404);
    expect(body.error.code).toBe('NOT_FOUND');
  });

  it('returns 404 for a cross-org dataset, RLS-scoped fetch returns zero rows so no id ever matches', async () => {
    mockGetRowsByDataset.mockResolvedValueOnce([]);
    const statId = detailFixtureId(StatType.Total, (s) => s.category === 'Sales' && s.details.scope === 'category');

    const res = await fetch(`${baseUrl}/ai-summaries/42/stats/${encodeURIComponent(statId)}/rows`);
    expect(res.status).toBe(404);
  });

  it('rejects a zero limit', async () => {
    const statId = detailFixtureId(StatType.Total, (s) => s.category === 'Sales' && s.details.scope === 'category');
    const res = await fetch(`${baseUrl}/ai-summaries/42/stats/${encodeURIComponent(statId)}/rows?limit=0`);
    const body = await res.json() as { error: { code: string } };

    expect(res.status).toBe(400);
    expect(body.error.code).toBe('VALIDATION_ERROR');
  });

  it('rejects a non-numeric offset', async () => {
    const statId = detailFixtureId(StatType.Total, (s) => s.category === 'Sales' && s.details.scope === 'category');
    const res = await fetch(`${baseUrl}/ai-summaries/42/stats/${encodeURIComponent(statId)}/rows?offset=abc`);
    expect(res.status).toBe(400);
  });

  it('returns an empty page with the real total when offset is past the end', async () => {
    const statId = detailFixtureId(StatType.Total, (s) => s.category === 'Sales' && s.details.scope === 'category');

    const res = await fetch(`${baseUrl}/ai-summaries/42/stats/${encodeURIComponent(statId)}/rows?limit=10&offset=100`);
    const body = await res.json() as {
      data: unknown[];
      meta: { total: number; pagination: { totalPages: number } };
    };

    expect(res.status).toBe(200);
    expect(body.data).toEqual([]);
    expect(body.meta.total).toBe(6);
    expect(body.meta.pagination.totalPages).toBe(1);
  });
});

// Mounted in index.ts's order, public half first. The authMiddleware stub signs
// everyone in as org 1, so the org a query asks for says which route answered.
describe('opening a citation without a session', () => {
  const SEED_ORG_ID = 99;
  let publicServer: http.Server;
  let publicUrl: string;
  let statPath: string;

  beforeAll(async () => {
    const result = await createTestApp((app) => {
      app.use('/ai-summaries', publicCitationRouter);
      app.use(protectedRouter);
    });
    publicServer = result.server;
    publicUrl = result.baseUrl;
  });

  afterAll(() => new Promise<void>((resolve) => publicServer.close(() => resolve())));

  beforeEach(() => {
    mockGetSeedOrgId.mockResolvedValue(SEED_ORG_ID);
    mockGetBusinessProfile.mockResolvedValue(null);
    // Rows belong to the demo org only, as the WHERE clause and RLS both have it.
    mockGetRowsByDataset.mockImplementation(async (orgId: number) =>
      orgId === SEED_ORG_ID ? detailFixtureRows : [],
    );
    statPath = `/ai-summaries/42/stats/${encodeURIComponent(detailFixtureId(StatType.Anomaly, () => true))}`;
  });

  it('shows how a demo figure was worked out', async () => {
    const res = await fetch(`${publicUrl}${statPath}`);
    const body = await res.json() as { data: { statType: string; value: number } };

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({ statType: 'anomaly', value: 9000 });
    expect(withRlsContext).toHaveBeenCalledWith(SEED_ORG_ID, false, expect.any(Function));
  });

  it('shows the rows behind a demo figure', async () => {
    const res = await fetch(`${publicUrl}${statPath}/rows`);
    const body = await res.json() as { data: { amount: string }[]; meta: { total: number } };

    expect(res.status).toBe(200);
    expect(body.meta.total).toBe(1);
    expect(body.data[0]!.amount).toBe('9000.00');
    expect(withRlsContext).toHaveBeenCalledWith(SEED_ORG_ID, false, expect.any(Function));
  });

  it('asks for a sign-in when the data set is not the demo', async () => {
    mockGetRowsByDataset.mockResolvedValue([]);
    mockGetDatasetById.mockResolvedValue(undefined);

    for (const path of [statPath, `${statPath}/rows`]) {
      const res = await fetch(`${publicUrl}${path}`);
      const body = await res.json() as { error: { code: string } };

      expect(res.status).toBe(401);
      expect(body.error.code).toBe('AUTHENTICATION_REQUIRED');
    }
    expect(mockGetDatasetById).toHaveBeenCalledWith(SEED_ORG_ID, 42, expect.anything());
  });

  it('says a figure is gone when the demo no longer has it', async () => {
    mockGetDatasetById.mockResolvedValue({ id: 42 });

    const res = await fetch(`${publicUrl}/ai-summaries/42/stats/${encodeURIComponent('42:total:Gone:category')}`);
    const body = await res.json() as { error: { message: string } };

    expect(res.status).toBe(404);
    expect(body.error.message).toBe('This citation is no longer available');
  });

  it.each(['access_token', 'refresh_token'])(
    'leaves anyone holding a %s to the signed-in route',
    async (cookie) => {
      for (const path of [statPath, `${statPath}/rows`]) {
        const res = await fetch(`${publicUrl}${path}`, { headers: { cookie: `${cookie}=x` } });

        expect(res.status).toBe(404);
      }
      expect(mockGetSeedOrgId).not.toHaveBeenCalled();
      expect(mockGetRowsByDataset.mock.calls.map(([orgId]) => orgId)).toEqual([1, 1]);
    },
  );
});
