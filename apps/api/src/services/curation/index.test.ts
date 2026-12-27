import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../db/queries/index.js', () => ({
  dataRowsQueries: {
    getRowsByDataset: vi.fn(),
  },
  aiSummariesQueries: {
    getCachedSummary: vi.fn(),
    storeSummary: vi.fn(),
  },
  statCorrectionsQueries: {
    getActiveCorrectionStatIds: vi.fn().mockResolvedValue([]),
  },
  categoryPlansQueries: {
    // Defaults to no plans, which is the state of every org that has not set
    // one. The variance producer returns [] for that, so these tests keep
    // asserting the stat set they were written against.
    listCategoryPlans: vi.fn().mockResolvedValue([]),
  },
}));

vi.mock('../../lib/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('node:fs', () => {
  const scoring = JSON.stringify({
    version: '1.0',
    topN: 8,
    weights: { novelty: 0.35, actionability: 0.40, specificity: 0.25 },
    thresholds: { anomalyZScore: 2.0, trendMinDataPoints: 3, significantChangePercent: 10 },
  });

  const prompt = `You are a business analyst explaining financial data to a small business owner.
{{statSummaries}}
Stat types: {{statTypeList}}, Categories: {{categoryCount}}, Insights: {{insightCount}}`;

  return {
    readFileSync: vi.fn((...args: unknown[]) => {
      const p = String(args[0]);
      // Force the legacy single-file template path so existing assertions on
      // rendered prompt content keep working. Split-file loading is exercised
      // in production but not in this test harness.
      if (p.includes('-system.md') || p.includes('-user.md')) {
        const err = new Error('ENOENT (test mock)') as Error & { code: string };
        err.code = 'ENOENT';
        throw err;
      }
      return p.includes('prompt-templates') ? prompt : scoring;
    }),
  };
});

vi.mock('../aiInterpretation/claudeClient.js', () => ({
  generateInterpretation: vi.fn(),
}));

import { dataRowsQueries, aiSummariesQueries, statCorrectionsQueries, categoryPlansQueries } from '../../db/queries/index.js';
import { logger } from '../../lib/logger.js';
import { generateInterpretation } from '../aiInterpretation/claudeClient.js';
import { runCurationPipeline, runFullPipeline } from './index.js';

const fixtureRows = [
  { id: 1, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Sales', parentCategory: null, date: new Date('2026-01-01'), amount: '1000.00', label: 'A', metadata: null, createdAt: new Date() },
  { id: 2, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Sales', parentCategory: null, date: new Date('2026-02-01'), amount: '1500.00', label: 'B', metadata: null, createdAt: new Date() },
  { id: 3, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Sales', parentCategory: null, date: new Date('2026-03-01'), amount: '2000.00', label: 'C', metadata: null, createdAt: new Date() },
  { id: 4, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Marketing', parentCategory: null, date: new Date('2026-01-01'), amount: '500.00', label: 'D', metadata: null, createdAt: new Date() },
  { id: 5, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Marketing', parentCategory: null, date: new Date('2026-02-01'), amount: '600.00', label: 'E', metadata: null, createdAt: new Date() },
  { id: 6, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Marketing', parentCategory: null, date: new Date('2026-03-01'), amount: '550.00', label: 'F', metadata: null, createdAt: new Date() },
];

// Same Sales/Marketing shape as fixtureRows, but 12 months each instead of 3.
// The two correction tests below need their targeted trend stat to survive
// the sample-size floor (6) on its own, so the correction is the only reason
// it ever leaves the prompt. 12 months puts it 6 above the floor rather than
// 1: a future floor bump of one would no longer make the gate independently
// suppress this stat and recreate the which-mechanism-excluded-it ambiguity a
// prior round closed. Sales still opens at 1000 and closes at 2000, the exact
// figures the "$1000 -> $2000" assertions below were written against. Every
// row carries parentCategory: null, so the extra months pull in no new stat
// types and can't disturb those assertions.
const trendFixtureRows = [
  { id: 1, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Sales', parentCategory: null, date: new Date('2026-01-01'), amount: '1000.00', label: 'A', metadata: null, createdAt: new Date() },
  { id: 2, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Sales', parentCategory: null, date: new Date('2026-02-01'), amount: '1100.00', label: 'B', metadata: null, createdAt: new Date() },
  { id: 3, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Sales', parentCategory: null, date: new Date('2026-03-01'), amount: '1200.00', label: 'C', metadata: null, createdAt: new Date() },
  { id: 4, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Sales', parentCategory: null, date: new Date('2026-04-01'), amount: '1300.00', label: 'D', metadata: null, createdAt: new Date() },
  { id: 5, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Sales', parentCategory: null, date: new Date('2026-05-01'), amount: '1400.00', label: 'E', metadata: null, createdAt: new Date() },
  { id: 6, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Sales', parentCategory: null, date: new Date('2026-06-01'), amount: '1500.00', label: 'F', metadata: null, createdAt: new Date() },
  { id: 7, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Sales', parentCategory: null, date: new Date('2026-07-01'), amount: '1600.00', label: 'G', metadata: null, createdAt: new Date() },
  { id: 8, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Sales', parentCategory: null, date: new Date('2026-08-01'), amount: '1700.00', label: 'H', metadata: null, createdAt: new Date() },
  { id: 9, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Sales', parentCategory: null, date: new Date('2026-09-01'), amount: '1800.00', label: 'I', metadata: null, createdAt: new Date() },
  { id: 10, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Sales', parentCategory: null, date: new Date('2026-10-01'), amount: '1850.00', label: 'J', metadata: null, createdAt: new Date() },
  { id: 11, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Sales', parentCategory: null, date: new Date('2026-11-01'), amount: '1930.00', label: 'K', metadata: null, createdAt: new Date() },
  { id: 12, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Sales', parentCategory: null, date: new Date('2026-12-01'), amount: '2000.00', label: 'L', metadata: null, createdAt: new Date() },
  { id: 13, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Marketing', parentCategory: null, date: new Date('2026-01-01'), amount: '500.00', label: 'M', metadata: null, createdAt: new Date() },
  { id: 14, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Marketing', parentCategory: null, date: new Date('2026-02-01'), amount: '520.00', label: 'N', metadata: null, createdAt: new Date() },
  { id: 15, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Marketing', parentCategory: null, date: new Date('2026-03-01'), amount: '550.00', label: 'O', metadata: null, createdAt: new Date() },
  { id: 16, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Marketing', parentCategory: null, date: new Date('2026-04-01'), amount: '530.00', label: 'P', metadata: null, createdAt: new Date() },
  { id: 17, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Marketing', parentCategory: null, date: new Date('2026-05-01'), amount: '560.00', label: 'Q', metadata: null, createdAt: new Date() },
  { id: 18, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Marketing', parentCategory: null, date: new Date('2026-06-01'), amount: '580.00', label: 'R', metadata: null, createdAt: new Date() },
  { id: 19, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Marketing', parentCategory: null, date: new Date('2026-07-01'), amount: '600.00', label: 'S', metadata: null, createdAt: new Date() },
  { id: 20, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Marketing', parentCategory: null, date: new Date('2026-08-01'), amount: '590.00', label: 'T', metadata: null, createdAt: new Date() },
  { id: 21, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Marketing', parentCategory: null, date: new Date('2026-09-01'), amount: '610.00', label: 'U', metadata: null, createdAt: new Date() },
  { id: 22, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Marketing', parentCategory: null, date: new Date('2026-10-01'), amount: '605.00', label: 'V', metadata: null, createdAt: new Date() },
  { id: 23, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Marketing', parentCategory: null, date: new Date('2026-11-01'), amount: '620.00', label: 'W', metadata: null, createdAt: new Date() },
  { id: 24, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Marketing', parentCategory: null, date: new Date('2026-12-01'), amount: '640.00', label: 'X', metadata: null, createdAt: new Date() },
];

describe('runCurationPipeline', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('orchestrates computation -> scoring end-to-end', async () => {
    vi.mocked(dataRowsQueries.getRowsByDataset).mockResolvedValue(fixtureRows as never);

    const { insights } = await runCurationPipeline(1, 1);

    expect(dataRowsQueries.getRowsByDataset).toHaveBeenCalledWith(1, 1, undefined);
    expect(insights.length).toBeGreaterThan(0);
    expect(insights.length).toBeLessThanOrEqual(8);

    for (const insight of insights) {
      expect(insight).toHaveProperty('stat');
      expect(insight).toHaveProperty('score');
      expect(insight).toHaveProperty('breakdown');
      expect(insight.stat).toHaveProperty('statType');
      expect(insight.stat).toHaveProperty('value');
    }
  });

  // Without the categoryPlans pass-through in runCurationPipeline this returns
  // nothing: the fetch would run, the plans would be discarded, and every other
  // test here would still pass because they all mock zero plans.
  it('passes fetched plans into computation so a variance stat is produced', async () => {
    vi.mocked(dataRowsQueries.getRowsByDataset).mockResolvedValue(fixtureRows as never);
    vi.mocked(categoryPlansQueries.listCategoryPlans).mockResolvedValue([
      { category: 'Marketing', plannedMonthly: 500 },
    ]);

    const { insights } = await runCurationPipeline(1, 1);
    const variance = insights.find((i) => i.stat.statType === 'category_variance');

    expect(variance?.stat.category).toBe('Marketing');
    expect(variance?.stat.details).toMatchObject({ plannedMonthly: 500 });
  });

  // The client is what carries RLS context, and plans are fetched with the same
  // one the rows are, so a worker passing dbAdmin gets both and a request-scoped
  // caller gets both. Pinned because passing the default instead would fail the
  // tenant_isolation policy only in production.
  it('fetches plans with the org and the caller client, like the rows', async () => {
    vi.mocked(dataRowsQueries.getRowsByDataset).mockResolvedValue(fixtureRows as never);
    const client = { marker: 'caller-client' } as never;

    await runCurationPipeline(7, 1, client);

    expect(categoryPlansQueries.listCategoryPlans).toHaveBeenCalledWith(7, client);
    expect(dataRowsQueries.getRowsByDataset).toHaveBeenCalledWith(7, 1, client);
  });

  it('returns sorted by score descending', async () => {
    vi.mocked(dataRowsQueries.getRowsByDataset).mockResolvedValue(fixtureRows as never);

    const { insights } = await runCurationPipeline(1, 1);

    for (let i = 1; i < insights.length; i++) {
      expect(insights[i - 1]!.score).toBeGreaterThanOrEqual(insights[i]!.score);
    }
  });

  it('returns empty array for empty dataset', async () => {
    vi.mocked(dataRowsQueries.getRowsByDataset).mockResolvedValue([]);

    const { insights } = await runCurationPipeline(1, 1);
    expect(insights).toEqual([]);
  });

  it('never leaks DataRow references into output', async () => {
    vi.mocked(dataRowsQueries.getRowsByDataset).mockResolvedValue(fixtureRows as never);

    const { insights } = await runCurationPipeline(1, 1);

    for (const insight of insights) {
      const statKeys = Object.keys(insight.stat);
      expect(statKeys).not.toContain('orgId');
      expect(statKeys).not.toContain('datasetId');
      expect(statKeys).not.toContain('id');
      expect(statKeys).not.toContain('label');
      expect(statKeys).not.toContain('metadata');
    }
  });

  it('fetches active stat corrections for the org and excludes the matching instance from scoring', async () => {
    vi.mocked(dataRowsQueries.getRowsByDataset).mockResolvedValue(fixtureRows as never);

    const { insights: baseline } = await runCurationPipeline(1, 1);
    const target = baseline.find((i) => i.stat.statType === 'trend' && i.stat.category === 'Sales');
    expect(target).toBeDefined();

    const { statInstanceId } = await import('./computation.js');
    const targetId = statInstanceId(target!.stat, 1);

    vi.mocked(statCorrectionsQueries.getActiveCorrectionStatIds).mockResolvedValueOnce([targetId]);

    const { insights: excluded } = await runCurationPipeline(1, 1);

    expect(excluded.some((i) => i.stat.statType === 'trend' && i.stat.category === 'Sales')).toBe(false);
    // Marketing's trend instance has a different id, an unrelated correction never touches it.
    expect(excluded.some((i) => i.stat.statType === 'trend' && i.stat.category === 'Marketing')).toBe(true);
    expect(statCorrectionsQueries.getActiveCorrectionStatIds).toHaveBeenCalledWith(1, undefined);
  });

  it('no corrections in play leaves scoring untouched', async () => {
    vi.mocked(dataRowsQueries.getRowsByDataset).mockResolvedValue(fixtureRows as never);
    vi.mocked(statCorrectionsQueries.getActiveCorrectionStatIds).mockResolvedValueOnce([]);

    const { insights } = await runCurationPipeline(1, 1);

    expect(insights.length).toBeGreaterThan(0);
  });

  // evaluateOrg.ts fetches the org's active corrections itself and passes them
  // through this param so it doesn't also pay for the query below internally,
  // exactly once per job run instead of twice.
  it('skips its own getActiveCorrectionStatIds query when the caller already fetched the ids', async () => {
    vi.mocked(dataRowsQueries.getRowsByDataset).mockResolvedValue(fixtureRows as never);

    const { insights: baseline } = await runCurationPipeline(1, 1);
    const target = baseline.find((i) => i.stat.statType === 'trend' && i.stat.category === 'Sales');
    expect(target).toBeDefined();

    const { statInstanceId } = await import('./computation.js');
    const targetId = statInstanceId(target!.stat, 1);

    vi.mocked(statCorrectionsQueries.getActiveCorrectionStatIds).mockClear();

    const { insights: excluded } = await runCurationPipeline(1, 1, undefined, null, [targetId]);

    expect(statCorrectionsQueries.getActiveCorrectionStatIds).not.toHaveBeenCalled();
    expect(excluded.some((i) => i.stat.statType === 'trend' && i.stat.category === 'Sales')).toBe(false);
  });
});

describe('runFullPipeline', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns cached content on cache hit', async () => {
    vi.mocked(aiSummariesQueries.getCachedSummary).mockResolvedValue({
      id: 1,
      orgId: 1,
      datasetId: 1,
      content: 'Cached summary here.',
      transparencyMetadata: {},
      promptVersion: 'v1',
      isSeed: false,
      createdAt: new Date(),
      staleAt: null,
    } as never);

    const result = await runFullPipeline(1, 1);

    expect(result.content).toBe('Cached summary here.');
    expect(result.fromCache).toBe(true);
    expect(dataRowsQueries.getRowsByDataset).not.toHaveBeenCalled();
    expect(generateInterpretation).not.toHaveBeenCalled();
  });

  it('runs full pipeline and stores result on cache miss', async () => {
    vi.mocked(aiSummariesQueries.getCachedSummary).mockResolvedValue(undefined as never);
    vi.mocked(dataRowsQueries.getRowsByDataset).mockResolvedValue(fixtureRows as never);
    vi.mocked(generateInterpretation).mockResolvedValue('Fresh AI analysis.');
    vi.mocked(aiSummariesQueries.storeSummary).mockResolvedValue({} as never);

    const result = await runFullPipeline(1, 1);

    expect(result.content).toBe('Fresh AI analysis.');
    expect(result.fromCache).toBe(false);
    expect(dataRowsQueries.getRowsByDataset).toHaveBeenCalledWith(1, 1, undefined);
    expect(generateInterpretation).toHaveBeenCalledWith(
      expect.objectContaining({ user: expect.stringContaining('business analyst') }),
    );
    expect(aiSummariesQueries.storeSummary).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: 1,
        datasetId: 1,
        content: 'Fresh AI analysis.',
        metadata: expect.objectContaining({ promptVersion: 'v2.4', insightCount: expect.any(Number) }),
        promptVersion: 'v2.4',
      }),
    );
  });

  it('skips Claude call entirely on cache hit', async () => {
    vi.mocked(aiSummariesQueries.getCachedSummary).mockResolvedValue({
      id: 1,
      orgId: 1,
      datasetId: 1,
      content: 'From cache.',
      transparencyMetadata: {},
      promptVersion: 'v1',
      isSeed: false,
      createdAt: new Date(),
      staleAt: null,
    } as never);

    await runFullPipeline(1, 1);

    expect(generateInterpretation).not.toHaveBeenCalled();
    expect(aiSummariesQueries.storeSummary).not.toHaveBeenCalled();
  });

  it('strips hallucinated stat refs before cache write and returns the stripped content', async () => {
    vi.mocked(aiSummariesQueries.getCachedSummary).mockResolvedValue(undefined as never);
    vi.mocked(dataRowsQueries.getRowsByDataset).mockResolvedValue(fixtureRows as never);
    // LLM hallucinates a stat ID that's not in the pipeline output
    vi.mocked(generateInterpretation).mockResolvedValue(
      'Runway is tight <stat id="runaway"/> this quarter.',
    );
    vi.mocked(aiSummariesQueries.storeSummary).mockResolvedValue({} as never);

    const result = await runFullPipeline(1, 1);

    // return value matches what the next cache hit will return, no
    // asymmetry between first call and cache-hit call. Two spaces between
    // "tight" and "this" are intentional, stripInvalidStatRefs removes the
    // tag without collapsing surrounding whitespace.
    expect(result.content).toBe('Runway is tight  this quarter.');
    expect(result.fromCache).toBe(false);

    // cache receives the stripped version
    const storeCall = vi.mocked(aiSummariesQueries.storeSummary).mock.calls[0]!;
    expect(storeCall[0]).toMatchObject({ content: 'Runway is tight  this quarter.' });
  });

  it('keeps a valid cite ref and strips a hallucinated one before cache write', async () => {
    vi.mocked(aiSummariesQueries.getCachedSummary).mockResolvedValue(undefined as never);
    vi.mocked(dataRowsQueries.getRowsByDataset).mockResolvedValue(fixtureRows as never);
    vi.mocked(aiSummariesQueries.storeSummary).mockResolvedValue({} as never);

    const { insights } = await runCurationPipeline(1, 1);
    const { statInstanceId } = await import('./computation.js');
    const validId = statInstanceId(insights[0]!.stat, 1);

    vi.mocked(generateInterpretation).mockResolvedValue(
      `Solid quarter <cite id="${validId}"/>. Also a fabricated point <cite id="ghost"/>.`,
    );

    const result = await runFullPipeline(1, 1);

    expect(result.content).toContain(`<cite id="${validId}"/>`);
    expect(result.content).not.toContain('<cite id="ghost"/>');

    const storeCall = vi.mocked(aiSummariesQueries.storeSummary).mock.calls[0]!;
    expect(storeCall[0]).toMatchObject({ content: result.content });
  });

  it('logs how many refs and figures failed, not the ids or numbers the model wrote', async () => {
    vi.mocked(aiSummariesQueries.getCachedSummary).mockResolvedValue(undefined as never);
    vi.mocked(dataRowsQueries.getRowsByDataset).mockResolvedValue(fixtureRows as never);
    vi.mocked(aiSummariesQueries.storeSummary).mockResolvedValue({} as never);
    vi.mocked(generateInterpretation).mockResolvedValue(
      'Westgate Bakery brought in $991,234 <stat id="WestgateBakery"/> ' +
        '<cite id="1:breakdown:Westgate Bakery:0"/>.',
    );

    await runFullPipeline(1, 1);

    const warnings = vi.mocked(logger.warn).mock.calls;
    expect(warnings).toContainEqual([
      expect.objectContaining({ invalidRefCount: 1 }),
      'AI summary referenced unknown stat IDs, stripped before cache',
    ]);
    expect(warnings).toContainEqual([
      expect.objectContaining({ invalidRefCount: 1 }),
      'AI summary referenced unknown stat instance IDs, stripped before cache',
    ]);
    expect(warnings).toContainEqual([
      expect.objectContaining({ unmatchedCount: 1 }),
      'AI summary validation flagged unmatched numbers',
    ]);
    const logged = JSON.stringify(warnings);
    expect(logged).not.toContain('Westgate');
    expect(logged).not.toContain('991,234');
  });

  // AC: "given an approved correction, when runFullPipeline runs for that org,
  // then the matching stat is excluded from the real generation output",
  // through runCurationPipeline, which the dashboard stream and the digest
  // also call, rather than a direct unit-level scoreInsights call.
  it('excludes an approved Tier 2 correction from the real runFullPipeline generation output', async () => {
    vi.mocked(aiSummariesQueries.getCachedSummary).mockResolvedValue(undefined as never);
    vi.mocked(dataRowsQueries.getRowsByDataset).mockResolvedValue(trendFixtureRows as never);
    vi.mocked(generateInterpretation).mockResolvedValue('Fresh AI analysis.');
    vi.mocked(aiSummariesQueries.storeSummary).mockResolvedValue({} as never);

    const { insights: baselineInsights } = await runCurationPipeline(1, 1);
    const target = baselineInsights.find((i) => i.stat.statType === 'trend' && i.stat.category === 'Sales');
    expect(target).toBeDefined();

    const { statInstanceId } = await import('./computation.js');
    const targetId = statInstanceId(target!.stat, 1);

    vi.mocked(statCorrectionsQueries.getActiveCorrectionStatIds).mockResolvedValueOnce([targetId]);

    await runFullPipeline(1, 1);

    const promptArg = vi.mocked(generateInterpretation).mock.calls[0]![0] as { user: string };
    // Sales trend renders as "$1000 -> $2000" in the assembled prompt, Marketing's
    // never overlaps with that string, so its absence proves the specific
    // instance was dropped before the prompt reached the model, not the
    // whole Sales category or all Trend stats.
    expect(promptArg.user).not.toContain('$1000 -> $2000');
    expect(promptArg.user).toContain('Marketing');
  });

  // AC: "given the expiry scenario, when the sweep flips the row, the
  // suppressed stat reappears on the next request", exercised through
  // runCurationPipeline's own lookup, which a real user's next dashboard
  // load also goes through, not just against getActiveCorrectionStatIds.
  it('a stat suppressed by a Tier 2 correction reappears once the correction has expired', async () => {
    vi.mocked(aiSummariesQueries.getCachedSummary).mockResolvedValue(undefined as never);
    vi.mocked(dataRowsQueries.getRowsByDataset).mockResolvedValue(trendFixtureRows as never);
    vi.mocked(generateInterpretation).mockResolvedValue('Fresh AI analysis.');
    vi.mocked(aiSummariesQueries.storeSummary).mockResolvedValue({} as never);

    const { insights: baselineInsights } = await runCurationPipeline(1, 1);
    const target = baselineInsights.find((i) => i.stat.statType === 'trend' && i.stat.category === 'Sales');
    expect(target).toBeDefined();

    const { statInstanceId } = await import('./computation.js');
    const targetId = statInstanceId(target!.stat, 1);

    // While approved and unexpired, the stat is excluded.
    vi.mocked(statCorrectionsQueries.getActiveCorrectionStatIds).mockResolvedValueOnce([targetId]);
    await runFullPipeline(1, 1);
    const suppressedPrompt = vi.mocked(generateInterpretation).mock.calls[0]![0] as { user: string };
    expect(suppressedPrompt.user).not.toContain('$1000 -> $2000');

    // Once the expiry sweep has flipped the correction to 'expired', it no
    // longer shows up as an active correction, so a fresh (cache-invalidated)
    // request stops excluding it.
    vi.mocked(statCorrectionsQueries.getActiveCorrectionStatIds).mockResolvedValueOnce([]);
    vi.mocked(aiSummariesQueries.getCachedSummary).mockResolvedValueOnce(undefined as never);
    await runFullPipeline(1, 1);
    const reappearedPrompt = vi.mocked(generateInterpretation).mock.calls[1]![0] as { user: string };
    expect(reappearedPrompt.user).toContain('$1000 -> $2000');
  });
});

describe('cash flow end-to-end pipeline', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('surfaces cash flow in prompt and metadata without leaking row labels', async () => {
    // Monthly nets: Jan -7000, Feb -3000, Mar -1000. Median = -3000, direction burning, monthsBurning 3.
    // Every row carries an identifiable label, the privacy check greps for these exact strings below.
    const burningRows = [
      { id: 100, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Revenue', parentCategory: 'Income',   date: new Date('2026-01-01'), amount: '10000.00', label: 'Acme Corp invoice #4218',  metadata: null, createdAt: new Date() },
      { id: 101, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Rent',    parentCategory: 'Expenses', date: new Date('2026-01-01'), amount: '7000.00',  label: 'Main St landlord wire',    metadata: null, createdAt: new Date() },
      { id: 102, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Payroll', parentCategory: 'Expenses', date: new Date('2026-01-01'), amount: '10000.00', label: 'Gusto payroll batch #JK2', metadata: null, createdAt: new Date() },
      { id: 103, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Revenue', parentCategory: 'Income',   date: new Date('2026-02-01'), amount: '10000.00', label: 'Widget sales Feb',         metadata: null, createdAt: new Date() },
      { id: 104, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Rent',    parentCategory: 'Expenses', date: new Date('2026-02-01'), amount: '7000.00',  label: 'Main St landlord wire',    metadata: null, createdAt: new Date() },
      { id: 105, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Payroll', parentCategory: 'Expenses', date: new Date('2026-02-01'), amount: '6000.00',  label: 'Gusto payroll batch #JK3', metadata: null, createdAt: new Date() },
      { id: 106, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Revenue', parentCategory: 'Income',   date: new Date('2026-03-01'), amount: '10000.00', label: 'Widget sales Mar',         metadata: null, createdAt: new Date() },
      { id: 107, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Rent',    parentCategory: 'Expenses', date: new Date('2026-03-01'), amount: '7000.00',  label: 'Main St landlord wire',    metadata: null, createdAt: new Date() },
      { id: 108, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Payroll', parentCategory: 'Expenses', date: new Date('2026-03-01'), amount: '4000.00',  label: 'Gusto payroll batch #JK4', metadata: null, createdAt: new Date() },
    ];

    vi.mocked(dataRowsQueries.getRowsByDataset).mockResolvedValue(burningRows as never);

    const { insights } = await runCurationPipeline(1, 1);
    const { assemblePrompt } = await import('./assembly.js');
    const result = assemblePrompt(insights, 1);

    // metadata: cash_flow present, prompt version bumped
    expect(result.metadata.statTypes).toContain('cash_flow');
    expect(result.metadata.promptVersion).toBe('v2.4');

    // prompt: cash flow framing with signed monthly net
    expect(result.user).toMatch(/Cash Flow: burning/);
    expect(result.user).toMatch(/-\$[\d,]+\/mo/);
    expect(result.user).toMatch(/over 3 months/);

    // privacy boundary: no row-level labels survive assembly
    const sensitiveLabels = [
      'Acme Corp invoice #4218',
      'Main St landlord wire',
      'Gusto payroll batch #JK2',
      'Gusto payroll batch #JK3',
      'Gusto payroll batch #JK4',
      'Widget sales Feb',
      'Widget sales Mar',
    ];
    for (const label of sensitiveLabels) {
      expect(result.user).not.toContain(label);
    }
  });
});

describe('runway end-to-end pipeline', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('surfaces runway in prompt and metadata when cash balance is fresh', async () => {
    const now = new Date('2026-04-20T00:00:00.000Z');
    const cashAsOfDate = new Date('2026-04-10T00:00:00.000Z').toISOString();

    // Burning business: 5k/mo net loss over 3 months. Cash = 15000 → ~3.0 months runway.
    const burningRows = [
      { id: 200, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Revenue', parentCategory: 'Income',   date: new Date('2026-02-01'), amount: '10000.00', label: 'Acme Corp invoice #4218',  metadata: null, createdAt: new Date() },
      { id: 201, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Rent',    parentCategory: 'Expenses', date: new Date('2026-02-01'), amount: '15000.00', label: 'Main St landlord wire',    metadata: null, createdAt: new Date() },
      { id: 202, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Revenue', parentCategory: 'Income',   date: new Date('2026-03-01'), amount: '10000.00', label: 'Widget sales Mar',         metadata: null, createdAt: new Date() },
      { id: 203, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Rent',    parentCategory: 'Expenses', date: new Date('2026-03-01'), amount: '15000.00', label: 'Main St landlord wire',    metadata: null, createdAt: new Date() },
      { id: 204, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Revenue', parentCategory: 'Income',   date: new Date('2026-04-01'), amount: '10000.00', label: 'Widget sales Apr',         metadata: null, createdAt: new Date() },
      { id: 205, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Rent',    parentCategory: 'Expenses', date: new Date('2026-04-01'), amount: '15000.00', label: 'Main St landlord wire',    metadata: null, createdAt: new Date() },
    ];

    vi.mocked(dataRowsQueries.getRowsByDataset).mockResolvedValue(burningRows as never);

    const { computeStats } = await import('./computation.js');
    const { scoreInsights } = await import('./scoring.js');
    const { assemblePrompt } = await import('./assembly.js');

    const stats = computeStats(burningRows as never, {
      financials: { cashOnHand: 15000, cashAsOfDate },
      now,
    });
    const insights = scoreInsights(stats);
    const result = assemblePrompt(insights, 1);

    expect(result.metadata.statTypes).toContain('runway');
    expect(result.metadata.promptVersion).toBe('v2.4');
    expect(result.user).toMatch(/Runway:\s+3\.0\s+months/);
    expect(result.user).toContain('cash $15,000');
    expect(result.user).toContain('as of 2026-04-10');
    expect(result.user).toContain('confidence: high');

    // Privacy regression guard, no row labels leak into runway framing
    for (const label of ['Acme Corp invoice #4218', 'Main St landlord wire', 'Widget sales Mar', 'Widget sales Apr']) {
      expect(result.user).not.toContain(label);
    }
  });

  it('low-confidence runway when cash balance is 100 days old', async () => {
    const now = new Date('2026-04-20T00:00:00.000Z');
    const staleDate = new Date(now);
    staleDate.setUTCDate(staleDate.getUTCDate() - 100);

    const burningRows = [
      { id: 300, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Revenue', parentCategory: 'Income',   date: new Date('2026-02-01'), amount: '10000.00', label: null, metadata: null, createdAt: new Date() },
      { id: 301, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Rent',    parentCategory: 'Expenses', date: new Date('2026-02-01'), amount: '15000.00', label: null, metadata: null, createdAt: new Date() },
      { id: 302, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Revenue', parentCategory: 'Income',   date: new Date('2026-03-01'), amount: '10000.00', label: null, metadata: null, createdAt: new Date() },
      { id: 303, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Rent',    parentCategory: 'Expenses', date: new Date('2026-03-01'), amount: '15000.00', label: null, metadata: null, createdAt: new Date() },
      { id: 304, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Revenue', parentCategory: 'Income',   date: new Date('2026-04-01'), amount: '10000.00', label: null, metadata: null, createdAt: new Date() },
      { id: 305, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Rent',    parentCategory: 'Expenses', date: new Date('2026-04-01'), amount: '15000.00', label: null, metadata: null, createdAt: new Date() },
    ];

    const { computeStats } = await import('./computation.js');
    const { scoreInsights } = await import('./scoring.js');
    const { assemblePrompt } = await import('./assembly.js');

    const stats = computeStats(burningRows as never, {
      financials: { cashOnHand: 15000, cashAsOfDate: staleDate.toISOString() },
      now,
    });
    const insights = scoreInsights(stats);
    const result = assemblePrompt(insights, 1);

    expect(result.user).toContain('confidence: low');
  });
});

describe('break-even end-to-end pipeline', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('surfaces break-even in prompt and metadata when fixed costs are set', async () => {
    // margin_trend (and break_even, which inherits its sampleSize outright)
    // scores the thinner of its recent/prior halves. 6 months split 3-and-3
    // sits below the floor of 6, so this needs enough months on each side of
    // the split to clear it: 16 months here, 8 recent and 8 prior.
    // Revenue 50k, expenses 40k every month → margin 20% throughout.
    // monthlyFixedCosts 15k → break-even 75k. Current revenue 50k → gap 25k.
    const burningRows = [
      { id: 400, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Revenue', parentCategory: 'Income',   date: new Date('2026-01-15'), amount: '50000.00', label: 'Acme Corp invoice #4218', metadata: null, createdAt: new Date() },
      { id: 401, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Rent',    parentCategory: 'Expenses', date: new Date('2026-01-15'), amount: '40000.00', label: 'Main St landlord wire',   metadata: null, createdAt: new Date() },
      { id: 402, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Revenue', parentCategory: 'Income',   date: new Date('2026-02-15'), amount: '50000.00', label: 'Widget sales Feb',        metadata: null, createdAt: new Date() },
      { id: 403, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Rent',    parentCategory: 'Expenses', date: new Date('2026-02-15'), amount: '40000.00', label: 'Main St landlord wire',   metadata: null, createdAt: new Date() },
      { id: 404, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Revenue', parentCategory: 'Income',   date: new Date('2026-03-15'), amount: '50000.00', label: 'Widget sales Mar',        metadata: null, createdAt: new Date() },
      { id: 405, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Rent',    parentCategory: 'Expenses', date: new Date('2026-03-15'), amount: '40000.00', label: 'Main St landlord wire',   metadata: null, createdAt: new Date() },
      { id: 406, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Revenue', parentCategory: 'Income',   date: new Date('2026-04-15'), amount: '50000.00', label: 'Widget sales Apr',        metadata: null, createdAt: new Date() },
      { id: 407, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Rent',    parentCategory: 'Expenses', date: new Date('2026-04-15'), amount: '40000.00', label: 'Main St landlord wire',   metadata: null, createdAt: new Date() },
      { id: 408, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Revenue', parentCategory: 'Income',   date: new Date('2026-05-15'), amount: '50000.00', label: 'Widget sales May',        metadata: null, createdAt: new Date() },
      { id: 409, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Rent',    parentCategory: 'Expenses', date: new Date('2026-05-15'), amount: '40000.00', label: 'Main St landlord wire',   metadata: null, createdAt: new Date() },
      { id: 410, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Revenue', parentCategory: 'Income',   date: new Date('2026-06-15'), amount: '50000.00', label: 'Widget sales Jun',        metadata: null, createdAt: new Date() },
      { id: 411, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Rent',    parentCategory: 'Expenses', date: new Date('2026-06-15'), amount: '40000.00', label: 'Main St landlord wire',   metadata: null, createdAt: new Date() },
    ];
    let nextId = 412;
    for (let m = 7; m <= 16; m++) {
      const date = new Date(2026, m - 1, 15);
      burningRows.push(
        { id: nextId++, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Revenue', parentCategory: 'Income', date, amount: '50000.00', label: 'Monthly revenue', metadata: null, createdAt: new Date() },
        { id: nextId++, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Rent', parentCategory: 'Expenses', date, amount: '40000.00', label: 'Monthly rent', metadata: null, createdAt: new Date() },
      );
    }

    const { computeStats } = await import('./computation.js');
    const { scoreInsights } = await import('./scoring.js');
    const { assemblePrompt } = await import('./assembly.js');

    const stats = computeStats(burningRows as never, {
      financials: { monthlyFixedCosts: 15_000 },
    });
    const insights = scoreInsights(stats);
    const result = assemblePrompt(insights, 1);

    expect(result.metadata.statTypes).toContain('break_even');
    expect(result.metadata.promptVersion).toBe('v2.4');
    expect(result.user).toMatch(/Break-Even:\s+\$75,000\/mo/);
    expect(result.user).toMatch(/at 20\.0% margin/);
    expect(result.user).toMatch(/gap \$25,000/);

    // Privacy regression guard, no row labels leak into break-even framing
    for (const label of ['Acme Corp invoice #4218', 'Main St landlord wire', 'Widget sales Mar', 'Widget sales Apr']) {
      expect(result.user).not.toContain(label);
    }
  });

  it('above-break-even fixture: reassuring negative gap without prescriptive framing', async () => {
    // Same margin (20%), same fixed costs (15k), but revenue 100k, well above break-even.
    // Expected: break-even 75k, gap -25k. 16 months total (8 recent, 8 prior),
    // same floor-clearing reason as the fixture above.
    const healthyRows = [
      { id: 500, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Revenue', parentCategory: 'Income',   date: new Date('2026-01-15'), amount: '100000.00', label: null, metadata: null, createdAt: new Date() },
      { id: 501, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Rent',    parentCategory: 'Expenses', date: new Date('2026-01-15'), amount: '80000.00',  label: null, metadata: null, createdAt: new Date() },
      { id: 502, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Revenue', parentCategory: 'Income',   date: new Date('2026-02-15'), amount: '100000.00', label: null, metadata: null, createdAt: new Date() },
      { id: 503, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Rent',    parentCategory: 'Expenses', date: new Date('2026-02-15'), amount: '80000.00',  label: null, metadata: null, createdAt: new Date() },
      { id: 504, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Revenue', parentCategory: 'Income',   date: new Date('2026-03-15'), amount: '100000.00', label: null, metadata: null, createdAt: new Date() },
      { id: 505, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Rent',    parentCategory: 'Expenses', date: new Date('2026-03-15'), amount: '80000.00',  label: null, metadata: null, createdAt: new Date() },
      { id: 506, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Revenue', parentCategory: 'Income',   date: new Date('2026-04-15'), amount: '100000.00', label: null, metadata: null, createdAt: new Date() },
      { id: 507, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Rent',    parentCategory: 'Expenses', date: new Date('2026-04-15'), amount: '80000.00',  label: null, metadata: null, createdAt: new Date() },
    ];
    let nextId = 508;
    for (let m = 5; m <= 16; m++) {
      const date = new Date(2026, m - 1, 15);
      healthyRows.push(
        { id: nextId++, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Revenue', parentCategory: 'Income', date, amount: '100000.00', label: null, metadata: null, createdAt: new Date() },
        { id: nextId++, orgId: 1, datasetId: 1, sourceType: 'csv', category: 'Rent', parentCategory: 'Expenses', date, amount: '80000.00', label: null, metadata: null, createdAt: new Date() },
      );
    }

    const { computeStats } = await import('./computation.js');
    const { scoreInsights } = await import('./scoring.js');
    const { assemblePrompt } = await import('./assembly.js');

    const stats = computeStats(healthyRows as never, {
      financials: { monthlyFixedCosts: 15_000 },
    });
    const insights = scoreInsights(stats);
    const result = assemblePrompt(insights, 1);

    expect(result.metadata.statTypes).toContain('break_even');
    expect(result.user).toMatch(/Break-Even:\s+\$75,000\/mo/);
    // Gap is negative, prompt should render the minus sign explicitly.
    expect(result.user).toMatch(/gap -\$25,000/);
  });
});

describe('chart-tag pipeline integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
  });

  it('assembles a prompt with the stat-type allowlist injected', async () => {
    const { readFileSync } = await import('node:fs');
    // path-aware mock, scoring config still loads JSON, prompt-template
    // calls return the allowlist-aware mock
    vi.mocked(readFileSync).mockImplementation((...args: unknown[]) => {
      const p = String(args[0]);
      if (p.includes('prompt-templates')) {
        return 'Allowlist: {{allowedStatTypes}}\nStats:\n{{statSummaries}}\n';
      }
      return JSON.stringify({
        version: '1.0',
        topN: 8,
        weights: { novelty: 0.35, actionability: 0.4, specificity: 0.25 },
        thresholds: { anomalyZScore: 2.0, trendMinDataPoints: 3, significantChangePercent: 10 },
      });
    });

    const { computeStats } = await import('./computation.js');
    const { scoreInsights } = await import('./scoring.js');
    const { assemblePrompt } = await import('./assembly.js');

    const stats = computeStats(fixtureRows as never);
    const insights = scoreInsights(stats);
    const result = assemblePrompt(insights, 1, 'v2');

    expect(result.user).toMatch(/Allowlist: [a-z_, ]+/);
    const allowlistMatch = result.user.match(/Allowlist: ([a-z_, ]+)/);
    expect(allowlistMatch).not.toBeNull();
    const advertised = allowlistMatch![1]!.split(', ').sort();
    expect(advertised).toEqual([...result.metadata.statTypes].sort());
  });

  it('validateStatRefs rejects unknown IDs and accepts mapped ones together', async () => {
    const { computeStats } = await import('./computation.js');
    const { scoreInsights } = await import('./scoring.js');
    const { validateStatRefs } = await import('./validator.js');

    const stats = computeStats(fixtureRows as never);
    const insights = scoreInsights(stats);
    const allowedIds = [...new Set(insights.map((i) => i.stat.statType))];

    // simulate an LLM output with one valid ID and one hallucinated ID
    const validId = allowedIds[0]!;
    const fakeSummary = `First paragraph <stat id="${validId}"/> grounded.\n\nSecond <stat id="runaway"/> hallucinated.`;

    const report = validateStatRefs(fakeSummary, insights.map((i) => i.stat));
    expect(report.invalidRefs).toEqual(['runaway']);
  });

  it('stripInvalidStatRefs preserves valid tags for downstream binding', async () => {
    const { stripInvalidStatRefs } = await import('./validator.js');

    const summary = '<stat id="runway"/> kept and <stat id="ghost"/> stripped.';
    const cleaned = stripInvalidStatRefs(summary, ['ghost']);

    expect(cleaned).toBe('<stat id="runway"/> kept and  stripped.');
  });
});

describe('cash forecast end-to-end pipeline', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('surfaces cash forecast in prompt and metadata alongside runway when both are present', async () => {
    // 8 months of burning data, fresh cashOnHand, monthlyFixedCosts set.
    // Revenue 10k/mo, expenses 15k/mo → margin -50% (suppresses margin trend
    // but not needed for forecast). Net -5k/mo, cashOnHand 50k, asOf 15 days ago.
    const burningRows = [];
    let id = 600;
    for (let m = 1; m <= 8; m++) {
      burningRows.push({
        id: id++, orgId: 1, datasetId: 1, sourceType: 'csv' as const,
        category: 'Revenue', parentCategory: 'Income',
        date: new Date(2026, m - 1, 15, 12), amount: '10000.00',
        label: 'Acme Corp invoice', metadata: null, createdAt: new Date(),
      });
      burningRows.push({
        id: id++, orgId: 1, datasetId: 1, sourceType: 'csv' as const,
        category: 'Payroll', parentCategory: 'Expenses',
        date: new Date(2026, m - 1, 15, 12), amount: '15000.00',
        label: 'Main St landlord wire', metadata: null, createdAt: new Date(),
      });
    }

    const now = new Date(2026, 8, 15, 12); // Sep 15 2026 local
    const staleCashDate = new Date(now.getTime() - 15 * 24 * 60 * 60 * 1000);

    const { computeStats } = await import('./computation.js');
    const { scoreInsights } = await import('./scoring.js');
    const { assemblePrompt } = await import('./assembly.js');

    const stats = computeStats(burningRows as never, {
      financials: {
        cashOnHand: 50_000,
        cashAsOfDate: staleCashDate.toISOString(),
        monthlyFixedCosts: 15_000,
      },
      now,
    });
    const insights = scoreInsights(stats);
    const result = assemblePrompt(insights, 1);

    // Forecast emits
    expect(result.metadata.statTypes).toContain('cash_forecast');
    expect(result.metadata.promptVersion).toBe('v2.4');
    expect(result.user).toMatch(/Cash Forecast: balance \$/);

    // Runway also emits from the same fixture, both should be ranked in.
    expect(result.metadata.statTypes).toContain('runway');

    // Ranking guard: runway score > cash_forecast score when runway is <6 months
    const ranked = insights.filter(
      (i) => i.stat.statType === 'runway' || i.stat.statType === 'cash_forecast',
    );
    const runway = ranked.find((i) => i.stat.statType === 'runway')!;
    const forecast = ranked.find((i) => i.stat.statType === 'cash_forecast')!;
    expect(runway.score).toBeGreaterThan(forecast.score);

    // Privacy regression, row labels must not leak into the assembled prompt
    for (const leak of ['Acme Corp invoice', 'Main St landlord wire']) {
      expect(result.user).not.toContain(leak);
    }
  });

  it('suppresses forecast when cashOnHand is absent but still emits other stats', async () => {
    const burningRows = [];
    let id = 700;
    for (let m = 1; m <= 6; m++) {
      burningRows.push({
        id: id++, orgId: 1, datasetId: 1, sourceType: 'csv' as const,
        category: 'Revenue', parentCategory: 'Income',
        date: new Date(2026, m - 1, 15, 12), amount: '10000.00',
        label: null, metadata: null, createdAt: new Date(),
      });
      burningRows.push({
        id: id++, orgId: 1, datasetId: 1, sourceType: 'csv' as const,
        category: 'Rent', parentCategory: 'Expenses',
        date: new Date(2026, m - 1, 15, 12), amount: '15000.00',
        label: null, metadata: null, createdAt: new Date(),
      });
    }

    const { computeStats } = await import('./computation.js');
    const { scoreInsights } = await import('./scoring.js');
    const { assemblePrompt } = await import('./assembly.js');

    // No financials at all, forecast can't form without cashOnHand
    const stats = computeStats(burningRows as never);
    const insights = scoreInsights(stats);
    const result = assemblePrompt(insights, 1);

    expect(result.metadata.statTypes).not.toContain('cash_forecast');
    expect(result.user).not.toMatch(/Cash Forecast:/);
  });
});

// The landing page tells visitors which single details can reach Claude. This
// renders every stat the rows produce, not only the top eight, and holds the
// page to that list.
describe('single-row details in the prompt', () => {
  it('carries an unusual amount, a category range and the biggest customer, and no other row detail', async () => {
    const row = (
      month: number,
      day: number,
      side: 'Income' | 'Expenses',
      amount: number,
      label: string,
      counterparty: string | null,
    ) => ({
      category: side === 'Income' ? 'Catering' : 'Supplies',
      parentCategory: side,
      date: new Date(Date.UTC(2026, month - 1, day, 12)),
      amount: amount.toFixed(2),
      label,
      counterparty,
    });

    const rows = Array.from({ length: 12 }, (_, i) => i + 1).flatMap((month) => [
      row(month, 3, 'Income', 9_000, 'Invoice 4471', 'Harbor Street Hotel'),
      row(month, 11, 'Income', 2_100, 'Invoice 4472', 'Delgado Bakery'),
      row(month, 17, 'Expenses', 430 + month, 'Flour and sugar', 'Okafor Mills'),
      row(month, 19, 'Expenses', month === 5 ? 6_218.37 : 455 + month, 'Walk-in freezer repair', null),
    ]);

    const { computeStats } = await import('./computation.js');
    const { assemblePrompt } = await import('./assembly.js');

    const breakdown = { novelty: 1, actionability: 1, specificity: 1 };
    const prompt = computeStats(rows)
      .map((stat) => assemblePrompt([{ stat, score: 1, breakdown }], 1).user)
      .join('\n');

    expect(prompt).toContain('[Supplies] Anomaly (2026-05): $6218.37');
    expect(prompt).toContain('range: $431 to $6218');
    expect(prompt).toContain('Harbor Street Hotel accounts for');

    for (const detail of ['Delgado', 'Okafor', 'Invoice', 'Flour', 'freezer']) {
      expect(prompt).not.toContain(detail);
    }
    expect(prompt).not.toMatch(/\d{4}-\d{2}-\d{2}/);
  });
});
