import { beforeEach, describe, expect, it, vi } from 'vitest';
import { StatType } from '../curation/types.js';

// Only the edges are mocked. The validators are real, because what is under test is which verdict
// a given text earns, and a mocked validateSummary would only assert the mock.
const mockStoreSummary = vi.fn();
vi.mock('../../db/queries/index.js', () => ({
  aiSummariesQueries: {
    storeSummary: (...args: unknown[]) => mockStoreSummary(...args),
  },
}));

// Importing the real curation module reaches anthropicProvider and then config, which would
// demand the full env. streamHandler.test.ts stubs it the same way.
vi.mock('../../config.js', () => ({
  env: { CLAUDE_API_KEY: 'test-key', CLAUDE_MODEL: 'claude-sonnet-4-6' },
}));

vi.mock('../analytics/trackEvent.js', () => ({ trackEvent: vi.fn() }));
vi.mock('../../lib/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../lib/metrics.js', () => ({ aiSummaryNotCachedTotal: { inc: vi.fn() } }));

const { checkStreamSummary, finalizeStreamSummary } = await import('./finalizeStreamSummary.js');
const { validateSummary } = await import('../curation/index.js');
type ComputedStat = Parameters<typeof checkStreamSummary>[0]['promptedStats'][number];

const revenue = {
  statType: StatType.Total,
  category: 'Sales',
  value: 4200,
  sampleSize: 10,
  details: { scope: 'category', count: 10 },
} as unknown as ComputedStat;

const base = {
  orgId: 1,
  datasetId: 7,
  userId: 2,
  tier: 'pro' as const,
  promptVersion: 'v1',
  promptedStats: [revenue],
  referenceText: 'Revenue was 4200.',
  metadata: {} as never,
};

const check = (fullText: string) =>
  checkStreamSummary({
    fullText,
    promptedStats: [revenue],
    referenceText: base.referenceText,
    datasetId: 7,
  });

// The validator only checks figures formatted as currency or percentages, so bare integers read as
// checked=0 and everything comes out clean. Measured, not assumed: these three produce
// clean/checked=1, warnings/unmatched=1 and suspicious/unmatched=3 respectively.
const CLEAN = 'Sales totalled $4,200 this month.';
const WARNINGS = 'Sales totalled $4,200 but costs were $8,282.';
const SUSPICIOUS = 'Sales hit $9,191, costs $8,282 and margin reached 73.7%.';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('checkStreamSummary', () => {
  it('keeps a summary whose figures all match a computed stat', () => {
    const checks = check(CLEAN);

    expect(checks.validationReport.status).toBe('clean');
    expect(checks.summarySaved).toBe(true);
  });

  it('withholds a summary carrying three figures that match nothing', () => {
    const checks = check(SUSPICIOUS);

    expect(checks.summarySaved).toBe(false);
    expect(checks.validationReport.status).not.toBe('clean');
    expect(checks.validationReport.status).not.toBe('warnings');
  });

  it('agrees with the cache gate on every status it produces', () => {
    // The gate and the `done` event read one predicate. If that ever split, this catches it.
    for (const text of [CLEAN, WARNINGS, SUSPICIOUS]) {
      const checks = check(text);
      const keepable =
        checks.validationReport.status === 'clean' || checks.validationReport.status === 'warnings';
      expect(checks.summarySaved).toBe(keepable);
    }
  });

  it('validates the stripped text, not the raw text', () => {
    // A bogus stat ref is stripped before validation, so its digits must not be judged as a figure.
    const checks = check(`${CLEAN} <stat id="999999"/>`);

    expect(checks.cachedText).not.toContain('999999');
    expect(checks.validationReport).toEqual(
      validateSummary(checks.cachedText, [revenue], { referenceText: base.referenceText }),
    );
  });
});

describe('finalizeStreamSummary', () => {
  it('stores a clean summary', async () => {
    const checks = check(CLEAN);

    await finalizeStreamSummary({ ...base, fullText: CLEAN, checks });

    expect(mockStoreSummary).toHaveBeenCalledTimes(1);
    expect(mockStoreSummary.mock.calls[0]?.[0].content).toBe(checks.cachedText);
  });

  it('stores a summary with warnings', async () => {
    const checks = check(WARNINGS);
    // Guard the premise: if this text stops producing warnings the assertion means nothing.
    expect(checks.validationReport.status).toBe('warnings');

    await finalizeStreamSummary({ ...base, fullText: WARNINGS, checks });

    expect(mockStoreSummary).toHaveBeenCalledTimes(1);
  });

  it('does not store a suspicious summary', async () => {
    const checks = check(SUSPICIOUS);

    await finalizeStreamSummary({ ...base, fullText: SUSPICIOUS, checks });

    expect(mockStoreSummary).not.toHaveBeenCalled();
  });

  it('does not run the chain again when the caller already ran it', async () => {
    // A sentinel the chain could not produce: if finalize recomputed, this would be overwritten.
    const checks = { ...check(CLEAN), cachedText: 'SENTINEL' };

    await finalizeStreamSummary({ ...base, fullText: CLEAN, checks });

    expect(mockStoreSummary.mock.calls[0]?.[0].content).toBe('SENTINEL');
  });

  it('still runs the chain for callers that do not stream', async () => {
    await finalizeStreamSummary({ ...base, fullText: CLEAN });

    expect(mockStoreSummary).toHaveBeenCalledTimes(1);
  });
});
