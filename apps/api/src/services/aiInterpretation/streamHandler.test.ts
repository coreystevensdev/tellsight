import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Mock } from 'vitest';
import { DrizzleQueryError } from 'drizzle-orm';

// One test here stands up a real HTTP server and aborts a real client socket,
// because res.destroyed and res.writableEnded cannot be observed through a
// mock. It times out at the 5000ms default under parallel load, which matters
// now that this job can fail the build rather than being continue-on-error.
vi.setConfig({ testTimeout: 30_000 });
import { FREE_PREVIEW_WORD_LIMIT } from 'shared/constants';
import type { Response } from 'express';
import type { StreamResult } from './claudeClient.js';
import type { StreamOutcome } from './streamHandler.js';
import { StatType } from '../curation/types.js';
import type { ComputedStat } from '../curation/types.js';
import { stripInvalidCiteRefs, validateSummary } from '../curation/validator.js';

vi.mock('../../config.js', () => ({
  env: {
    CLAUDE_API_KEY: 'test-key',
    CLAUDE_MODEL: 'claude-sonnet-4-6',
  },
}));

vi.mock('../../lib/logger.js', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn().mockReturnValue({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  },
}));

const mockRunCurationPipeline = vi.fn();
const mockAssemblePrompt = vi.fn();
const mockValidateSummary = vi.fn();
const mockValidateStatRefs = vi.fn((..._args: unknown[]) => ({ invalidRefs: [] as string[] }));
const mockStripInvalidStatRefs = vi.fn((...args: unknown[]) => String(args[0] ?? ''));
const mockValidateCiteRefs = vi.fn((..._args: unknown[]) => ({ invalidRefs: [] as string[] }));
const mockStripInvalidCiteRefs = vi.fn((...args: unknown[]) => String(args[0] ?? ''));
vi.mock('../curation/index.js', () => ({
  runCurationPipeline: (...args: unknown[]) => mockRunCurationPipeline(...args),
  assemblePrompt: (...args: unknown[]) => mockAssemblePrompt(...args),
  validateSummary: (...args: unknown[]) => mockValidateSummary(...args),
  validateStatRefs: (...args: unknown[]) => mockValidateStatRefs(...args),
  stripInvalidStatRefs: (...args: unknown[]) => mockStripInvalidStatRefs(...args),
  validateCiteRefs: (...args: unknown[]) => mockValidateCiteRefs(...args),
  stripInvalidCiteRefs: (...args: unknown[]) => mockStripInvalidCiteRefs(...args),
  transparencyMetadataSchema: { parse: (v: unknown) => v },
}));

const mockStreamInterpretation = vi.fn();
vi.mock('./claudeClient.js', () => ({
  streamInterpretation: (...args: unknown[]) => mockStreamInterpretation(...args),
}));

const mockStoreSummary = vi.fn();
vi.mock('../../db/queries/index.js', () => ({
  aiSummariesQueries: {
    storeSummary: (...args: unknown[]) => mockStoreSummary(...args),
  },
}));

const mockTrackEvent = vi.fn();
vi.mock('../analytics/trackEvent.js', () => ({
  trackEvent: (...args: unknown[]) => mockTrackEvent(...args),
}));

// mock Anthropic SDK error classes for instanceof checks
vi.mock('@anthropic-ai/sdk', () => {
  class APIConnectionError extends Error {}
  class APIConnectionTimeoutError extends APIConnectionError {}

  return {
    default: {
      AuthenticationError: class AuthenticationError extends Error {},
      BadRequestError: class BadRequestError extends Error {},
      RateLimitError: class RateLimitError extends Error {},
      InternalServerError: class InternalServerError extends Error {},
      APIConnectionError,
      APIConnectionTimeoutError,
    },
  };
});

function createMockRes() {
  const chunks: string[] = [];
  const headers = new Map<string, string>();
  const listeners = new Map<string, (() => void)[]>();
  const res = {
    writableEnded: false,
    destroyed: false,
    setHeader: vi.fn((k: string, v: string) => headers.set(k, v)),
    flushHeaders: vi.fn(),
    write: vi.fn((chunk: string) => chunks.push(chunk)),
    end: vi.fn(() => {
      res.writableEnded = true;
    }),
    on: vi.fn((event: string, cb: () => void) => {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event)!.push(cb);
    }),
    triggerClose: () => {
      for (const cb of listeners.get('close') ?? []) cb();
    },
  };
  return { chunks, headers, res: res as unknown as Response & { triggerClose: () => void } };
}

const defaultMetadata = {
  statTypes: ['total'],
  categoryCount: 1,
  insightCount: 1,
  scoringWeights: { novelty: 0.4, actionability: 0.4, specificity: 0.2 },
  promptVersion: 'v1',
  generatedAt: '2026-01-01T00:00:00Z',
};

describe('streamToSSE', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();

    mockRunCurationPipeline.mockResolvedValue({ insights: [], scoredPool: [] });
    // Shape has to match what assemblePrompt actually returns. It was
    // { prompt, metadata } here while production destructures
    // { system, user, metadata }, so every test in this file ran with
    // promptInput = { system: undefined, user: undefined } and the main AI
    // path had no prompt coverage at all.
    mockAssemblePrompt.mockReturnValue({
      system: 'test system prompt',
      user: 'test user prompt',
      metadata: defaultMetadata,
      promptedStats: [],
      referenceText: 'test business context and benchmarks',
    });
    mockValidateSummary.mockReturnValue({
      status: 'clean',
      unmatchedNumbers: [],
      numbersChecked: 0,
      allowedValueCount: 0,
    });
    mockStoreSummary.mockResolvedValue({});
  });

  // Nothing asserted what streamInterpretation was handed, so the prompt could
  // have arrived empty and every test still passed. It did arrive empty, for as
  // long as the mock above returned the wrong shape.
  it('hands the assembled system and user prompt to the model', async () => {
    // Once, not mockImplementation. The suite's beforeEach uses clearAllMocks,
    // which resets calls but leaves implementations in place, so a persistent
    // one set here bleeds into every later test in the file.
    mockStreamInterpretation.mockImplementationOnce(
      async (_prompt: unknown, onText: (d: string) => void) => {
        onText('ok');
        return { fullText: 'ok', usage: { inputTokens: 1, outputTokens: 1 } };
      },
    );

    const { res } = createMockRes();

    const { streamToSSE } = await import('./streamHandler.js');
    await streamToSSE(res, 1, 1, 99);

    expect(mockStreamInterpretation).toHaveBeenCalled();
    const [promptInput] = mockStreamInterpretation.mock.calls[0]!;
    expect(promptInput).toEqual({
      system: 'test system prompt',
      user: 'test user prompt',
    });
  });


  afterEach(() => {
    vi.useRealTimers();
  });

  it('sets SSE headers and flushes', async () => {
    const streamResult: StreamResult = {
      fullText: 'Analysis done.',
      usage: { inputTokens: 100, outputTokens: 50 },
    };
    mockStreamInterpretation.mockImplementation(
      async (_prompt: string, onText: (d: string) => void) => {
        onText('Analysis done.');
        return streamResult;
      },
    );

    const { res } = createMockRes();

    const { streamToSSE } = await import('./streamHandler.js');
    await streamToSSE(res, 1, 1, 99);

    expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'text/event-stream');
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-cache');
    expect(res.setHeader).toHaveBeenCalledWith('X-Accel-Buffering', 'no');
    expect(res.flushHeaders).toHaveBeenCalled();
  });

  it('streams text events and sends done', async () => {
    mockStreamInterpretation.mockImplementation(
      async (_prompt: string, onText: (d: string) => void) => {
        onText('Hello ');
        onText('world');
        return {
          fullText: 'Hello world',
          usage: { inputTokens: 100, outputTokens: 20 },
        };
      },
    );

    const { res, chunks } = createMockRes();

    const { streamToSSE } = await import('./streamHandler.js');
    await streamToSSE(res, 1, 1, 99);

    expect(chunks).toContain('event: text\ndata: {"text":"Hello "}\n\n');
    expect(chunks).toContain('event: text\ndata: {"text":"world"}\n\n');

    const doneChunk = chunks.find((c) => c.startsWith('event: done'));
    expect(doneChunk).toBeDefined();
    expect(res.end).toHaveBeenCalled();
  });

  it('caches the full response after streaming', async () => {
    mockStreamInterpretation.mockImplementation(
      async (_prompt: string, onText: (d: string) => void) => {
        onText('cached text');
        return {
          fullText: 'cached text',
          usage: { inputTokens: 100, outputTokens: 20 },
        };
      },
    );

    const { res } = createMockRes();

    const { streamToSSE } = await import('./streamHandler.js');
    await streamToSSE(res, 1, 42, 99);

    expect(mockStoreSummary).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: 1,
        datasetId: 42,
        content: 'cached text',
        metadata: defaultMetadata,
        promptVersion: 'v1',
      }),
    );
  });

  it('emits AI_SUMMARY_VALIDATION_FLAGGED when the validator finds unmatched numbers', async () => {
    mockStreamInterpretation.mockImplementation(
      async (_prompt: string, onText: (d: string) => void) => {
        onText('summary with fabricated numbers');
        return {
          fullText: 'summary with fabricated numbers',
          usage: { inputTokens: 100, outputTokens: 20 },
        };
      },
    );
    // Two figures is warnings to the real validator, and suspicious would skip the cache write.
    mockValidateSummary.mockReturnValue({
      status: 'warnings',
      numbersChecked: 5,
      allowedValueCount: 12,
      unmatchedNumbers: [
        { raw: '$87,000', value: 87000, kind: 'currency' },
        { raw: '42%', value: 42, kind: 'percent' },
      ],
    });

    const { res } = createMockRes();

    const { streamToSSE } = await import('./streamHandler.js');
    await streamToSSE(res, 1, 42, 99, 'pro');

    expect(mockTrackEvent).toHaveBeenCalledWith(
      1,
      99,
      'ai.summary_validation_flagged',
      expect.objectContaining({
        datasetId: 42,
        tier: 'pro',
        promptVersion: 'v1',
        status: 'warnings',
        numbersChecked: 5,
        unmatchedCount: 2,
      }),
    );
  });

  it('emits ai.summary_directive_language_flagged when the summary contains banned directive language', async () => {
    mockStreamInterpretation.mockImplementation(
      async (_prompt: string, onText: (d: string) => void) => {
        onText('Margins slipped. You need to cut payroll next month.');
        return {
          fullText: 'Margins slipped. You need to cut payroll next month.',
          usage: { inputTokens: 100, outputTokens: 20 },
        };
      },
    );

    const { res } = createMockRes();

    const { streamToSSE } = await import('./streamHandler.js');
    await streamToSSE(res, 1, 42, 99, 'pro');

    expect(mockTrackEvent).toHaveBeenCalledWith(
      1,
      99,
      'ai.summary_directive_language_flagged',
      expect.objectContaining({
        datasetId: 42,
        tier: 'pro',
        promptVersion: 'v1',
        phrases: ['You need to'],
      }),
    );
    // still delivered and cached, this check flags, it never blocks
    expect(mockStoreSummary).toHaveBeenCalled();
  });

  it('does not emit ai.summary_directive_language_flagged for advisory phrasing', async () => {
    mockStreamInterpretation.mockImplementation(
      async (_prompt: string, onText: (d: string) => void) => {
        onText('Margins slipped, worth investigating with your accountant.');
        return {
          fullText: 'Margins slipped, worth investigating with your accountant.',
          usage: { inputTokens: 100, outputTokens: 20 },
        };
      },
    );

    const { res } = createMockRes();

    const { streamToSSE } = await import('./streamHandler.js');
    await streamToSSE(res, 1, 42, 99, 'pro');

    expect(mockTrackEvent).not.toHaveBeenCalledWith(
      1,
      99,
      'ai.summary_directive_language_flagged',
      expect.anything(),
    );
  });

  it('strips invalid stat-refs before cache write and emits ai.chart_ref_invalid', async () => {
    mockStreamInterpretation.mockImplementation(
      async (_prompt: string, onText: (d: string) => void) => {
        onText('runway ');
        onText('<stat id="ghost"/>');
        onText(' ok');
        return {
          fullText: 'runway <stat id="ghost"/> ok',
          usage: { inputTokens: 100, outputTokens: 20 },
        };
      },
    );
    mockValidateStatRefs.mockReturnValueOnce({ invalidRefs: ['ghost'] });
    mockStripInvalidStatRefs.mockImplementationOnce((...args: unknown[]) => {
      const raw = String(args[0] ?? '');
      const invalid = (args[1] as string[] | undefined) ?? [];
      return raw.replace(/<stat\s+id="(\w+)"\s*\/>/g, (full, id) =>
        invalid.includes(id) ? '' : full,
      );
    });
    mockValidateSummary.mockReturnValueOnce({
      status: 'clean',
      numbersChecked: 0,
      allowedValueCount: 0,
      unmatchedNumbers: [],
    });

    const { res } = createMockRes();

    const { streamToSSE } = await import('./streamHandler.js');
    await streamToSSE(res, 1, 42, 99, 'pro');

    expect(mockTrackEvent).toHaveBeenCalledWith(
      1,
      99,
      'ai.chart_ref_invalid',
      expect.objectContaining({
        datasetId: 42,
        tier: 'pro',
        invalidRefCount: 1,
      }),
    );

    // the cache write received the stripped text, not the raw LLM output
    expect(mockStoreSummary).toHaveBeenCalled();
    const call = mockStoreSummary.mock.calls[0]!;
    expect(call[0]).toMatchObject({ orgId: 1, datasetId: 42, content: 'runway  ok' });
  });

  it('counts made-up stat ids instead of recording them, since the model can write a name there', async () => {
    const text = 'Most of it came from Harbor Co <stat id="HarborCo"/> this year.';
    mockStreamInterpretation.mockImplementationOnce(
      async (_prompt: string, onText: (d: string) => void) => {
        onText(text);
        return { fullText: text, usage: { inputTokens: 100, outputTokens: 20 } };
      },
    );
    mockValidateStatRefs.mockReturnValueOnce({ invalidRefs: ['HarborCo'] });

    const { res } = createMockRes();
    const { streamToSSE } = await import('./streamHandler.js');
    await streamToSSE(res, 1, 42, 99, 'pro');

    expect(mockTrackEvent).toHaveBeenCalledWith(1, 99, 'ai.chart_ref_invalid', {
      datasetId: 42,
      tier: 'pro',
      promptVersion: expect.any(String),
      invalidRefCount: 1,
      validStatIds: expect.any(Array),
    });
    const { logger } = await import('../../lib/logger.js');
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ invalidRefCount: 1 }),
      'AI summary referenced unknown stat IDs, stripped before cache',
    );
    const recorded = JSON.stringify([mockTrackEvent.mock.calls, (logger.warn as Mock).mock.calls]);
    expect(recorded).not.toContain('HarborCo');
  });

  it('strips invalid cite-refs before cache write and emits ai.cite_ref_invalid', async () => {
    mockStreamInterpretation.mockImplementation(
      async (_prompt: string, onText: (d: string) => void) => {
        onText('runway ');
        onText('<cite id="ghost"/>');
        onText(' ok');
        return {
          fullText: 'runway <cite id="ghost"/> ok',
          usage: { inputTokens: 100, outputTokens: 20 },
        };
      },
    );
    mockValidateCiteRefs.mockReturnValueOnce({ invalidRefs: ['ghost'] });
    mockStripInvalidCiteRefs.mockImplementationOnce((...args: unknown[]) => {
      const raw = String(args[0] ?? '');
      const invalid = (args[1] as string[] | undefined) ?? [];
      return raw.replace(/<cite\s+id="([^"]+)"\s*\/>/g, (full, id) =>
        invalid.includes(id) ? '' : full,
      );
    });
    mockValidateSummary.mockReturnValueOnce({
      status: 'clean',
      numbersChecked: 0,
      allowedValueCount: 0,
      unmatchedNumbers: [],
    });

    const { res } = createMockRes();

    const { streamToSSE } = await import('./streamHandler.js');
    await streamToSSE(res, 1, 42, 99, 'pro');

    expect(mockTrackEvent).toHaveBeenCalledWith(
      1,
      99,
      'ai.cite_ref_invalid',
      expect.objectContaining({
        datasetId: 42,
        tier: 'pro',
        invalidRefCount: 1,
      }),
    );

    expect(mockStoreSummary).toHaveBeenCalled();
    const call = mockStoreSummary.mock.calls[0]!;
    expect(call[0]).toMatchObject({ orgId: 1, datasetId: 42, content: 'runway  ok' });
  });

  it('counts made-up cite ids instead of recording them, since an id can carry a customer name', async () => {
    const madeUp = '42:Total:Acme Bakery:2026';
    const text = `Revenue held up <cite id="${madeUp}"/> this year.`;
    mockStreamInterpretation.mockImplementationOnce(
      async (_prompt: string, onText: (d: string) => void) => {
        onText(text);
        return { fullText: text, usage: { inputTokens: 100, outputTokens: 20 } };
      },
    );
    mockValidateCiteRefs.mockReturnValueOnce({ invalidRefs: [madeUp] });

    const { res } = createMockRes();
    const { streamToSSE } = await import('./streamHandler.js');
    await streamToSSE(res, 1, 42, 99, 'pro');

    expect(mockTrackEvent).toHaveBeenCalledWith(1, 99, 'ai.cite_ref_invalid', {
      datasetId: 42,
      tier: 'pro',
      promptVersion: expect.any(String),
      invalidRefCount: 1,
    });
    const { logger } = await import('../../lib/logger.js');
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ invalidRefCount: 1 }),
      'AI summary referenced unknown stat instance IDs, stripped before cache',
    );
    const recorded = JSON.stringify([mockTrackEvent.mock.calls, (logger.warn as Mock).mock.calls]);
    expect(recorded).not.toContain('Acme Bakery');
  });

  it('does not emit the validation event when the validator returns clean', async () => {
    mockStreamInterpretation.mockImplementation(
      async (_prompt: string, onText: (d: string) => void) => {
        onText('clean summary');
        return {
          fullText: 'clean summary',
          usage: { inputTokens: 100, outputTokens: 20 },
        };
      },
    );
    // default beforeEach already returns clean, reassert for clarity
    mockValidateSummary.mockReturnValue({
      status: 'clean',
      numbersChecked: 3,
      allowedValueCount: 8,
      unmatchedNumbers: [],
    });

    const { res } = createMockRes();

    const { streamToSSE } = await import('./streamHandler.js');
    await streamToSSE(res, 1, 1, 99);

    expect(mockTrackEvent).not.toHaveBeenCalled();
  });

  // The model is told to compare against the benchmarks, so the validator must see them too.
  it('validates against the business context and benchmarks the prompt carried', async () => {
    mockStreamInterpretation.mockImplementation(
      async (_prompt: string, onText: (d: string) => void) => {
        onText('Most restaurants net 3-9%.');
        return { fullText: 'Most restaurants net 3-9%.', usage: { inputTokens: 100, outputTokens: 20 } };
      },
    );

    const { res } = createMockRes();
    const { streamToSSE } = await import('./streamHandler.js');
    await streamToSSE(res, 1, 1, 99);

    expect(mockValidateSummary).toHaveBeenCalledWith('Most restaurants net 3-9%.', [], {
      referenceText: 'test business context and benchmarks',
    });
  });

  describe('caching by validation status', () => {
    function streamOnce(text: string) {
      mockStreamInterpretation.mockImplementationOnce(
        async (_prompt: string, onText: (d: string) => void) => {
          onText(text);
          return { fullText: text, usage: { inputTokens: 100, outputTokens: 20 } };
        },
      );
    }

    it('does not cache a suspicious summary but still delivers and reports it', async () => {
      streamOnce('Revenue reached $87,000 on a 42% margin. You need to cut payroll by 19%.');
      mockValidateSummary.mockReturnValueOnce({
        status: 'suspicious',
        numbersChecked: 3,
        allowedValueCount: 12,
        unmatchedNumbers: [
          { raw: '$87,000', value: 87000, kind: 'currency' },
          { raw: '42%', value: 42, kind: 'percent' },
          { raw: '19%', value: 19, kind: 'percent' },
        ],
      });

      const { res, chunks } = createMockRes();
      const { streamToSSE } = await import('./streamHandler.js');
      const result = await streamToSSE(res, 1, 42, 99, 'pro');

      expect(mockStoreSummary).not.toHaveBeenCalled();
      expect(result.ok).toBe(true);
      expect(chunks.find((c) => c.startsWith('event: done'))).toBeDefined();

      const { logger } = await import('../../lib/logger.js');
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          orgId: 1,
          datasetId: 42,
          status: 'suspicious',
          unmatchedCount: 3,
        }),
        'AI summary not cached, validator marked it suspicious',
      );

      // The directive check runs after validation, so skipping the write must not skip it.
      const events = mockTrackEvent.mock.calls.map((call) => call[2]);
      expect(events).toContain('ai.summary_validation_flagged');
      expect(events).toContain('ai.summary_directive_language_flagged');
    });

    async function notCachedCount(tier: string) {
      const { registry } = await import('../../lib/metrics.js');
      const metric = (await registry.getMetricsAsJSON()).find(
        (m) => m.name === 'ai_summary_not_cached_total',
      );
      const samples = (metric?.values ?? []) as { labels: Record<string, string>; value: number }[];
      return samples.find((v) => v.labels.tier === tier)?.value ?? 0;
    }

    it('counts a summary it keeps out of the cache under the tier that streamed it', async () => {
      const before = { free: await notCachedCount('free'), pro: await notCachedCount('pro') };
      streamOnce('Revenue reached $87,000 on a 42% margin. Payroll rose 19%.');
      mockValidateSummary.mockReturnValueOnce({
        status: 'suspicious',
        numbersChecked: 3,
        allowedValueCount: 12,
        unmatchedNumbers: [
          { raw: '$87,000', value: 87000, kind: 'currency' },
          { raw: '42%', value: 42, kind: 'percent' },
          { raw: '19%', value: 19, kind: 'percent' },
        ],
      });

      const { res } = createMockRes();
      const { streamToSSE } = await import('./streamHandler.js');
      await streamToSSE(res, 1, 42, 99, 'free');

      expect(mockStoreSummary).not.toHaveBeenCalled();
      expect(await notCachedCount('free')).toBe(before.free + 1);
      expect(await notCachedCount('pro')).toBe(before.pro);
    });

    it.each(['clean', 'warnings'] as const)('counts nothing for a summary marked %s', async (status) => {
      const before = await notCachedCount('pro');
      streamOnce('Revenue reached $87,000.');
      mockValidateSummary.mockReturnValueOnce({
        status,
        numbersChecked: 1,
        allowedValueCount: 12,
        unmatchedNumbers:
          status === 'warnings'
            ? [{ raw: '$87,000', value: 87000, kind: 'currency' }]
            : [],
      });

      const { res } = createMockRes();
      const { streamToSSE } = await import('./streamHandler.js');
      await streamToSSE(res, 1, 42, 99, 'pro');

      expect(await notCachedCount('pro')).toBe(before);
    });

    it.each(['clean', 'warnings'] as const)('caches a summary marked %s', async (status) => {
      streamOnce('Revenue reached $87,000.');
      mockValidateSummary.mockReturnValueOnce({
        status,
        numbersChecked: 1,
        allowedValueCount: 12,
        unmatchedNumbers:
          status === 'warnings'
            ? [{ raw: '$87,000', value: 87000, kind: 'currency' }]
            : [],
      });

      const { res } = createMockRes();
      const { streamToSSE } = await import('./streamHandler.js');
      await streamToSSE(res, 1, 42, 99, 'pro');

      expect(mockStoreSummary).toHaveBeenCalledOnce();
      expect(mockStoreSummary).toHaveBeenCalledWith(
        expect.objectContaining({ orgId: 1, datasetId: 42, content: 'Revenue reached $87,000.' }),
      );
    });

    it('keeps a status it has never seen out of the cache', async () => {
      streamOnce('Revenue reached $87,000.');
      mockValidateSummary.mockReturnValueOnce({
        status: 'unreviewed',
        numbersChecked: 1,
        allowedValueCount: 12,
        unmatchedNumbers: [],
      });

      const { res } = createMockRes();
      const { streamToSSE } = await import('./streamHandler.js');
      await streamToSSE(res, 1, 42, 99, 'pro');

      expect(mockStoreSummary).not.toHaveBeenCalled();
    });
  });

  describe('checking the text it stores', () => {
    const total = (value: number): ComputedStat => ({
      statType: StatType.Total,
      category: null,
      value,
      sampleSize: 12,
      details: { scope: 'overall', count: 12 },
    });

    // The real strip and validator, so the text each one sees is the text the other produced.
    function streamWithMadeUpCite(text: string, promptedStats: ComputedStat[] = []) {
      mockStreamInterpretation.mockImplementationOnce(
        async (_prompt: string, onText: (d: string) => void) => {
          onText(text);
          return { fullText: text, usage: { inputTokens: 100, outputTokens: 20 } };
        },
      );
      mockAssemblePrompt.mockReturnValueOnce({
        system: 'test system prompt',
        user: 'test user prompt',
        metadata: defaultMetadata,
        promptedStats,
        referenceText: '',
      });
      mockValidateCiteRefs.mockReturnValueOnce({ invalidRefs: ['bogus'] });
      mockStripInvalidCiteRefs.mockImplementationOnce((...args: unknown[]) =>
        stripInvalidCiteRefs(String(args[0]), args[1] as string[]),
      );
      mockValidateSummary.mockImplementationOnce(validateSummary);
    }

    it('caches a summary whose only figures sat inside a made-up cite, since the stored text has none', async () => {
      streamWithMadeUpCite(
        'Revenue rose <cite id="bogus">$9,999 and 77% and $123,456</cite> this year.',
      );

      const { res } = createMockRes();
      const { streamToSSE } = await import('./streamHandler.js');
      await streamToSSE(res, 1, 42, 99, 'pro');

      expect(mockValidateSummary).toHaveBeenCalledWith('Revenue rose  this year.', [], {
        referenceText: '',
      });
      expect(mockStoreSummary).toHaveBeenCalledWith(
        expect.objectContaining({ content: 'Revenue rose  this year.' }),
      );
    });

    it('checks the figures that stripping a cite joins together, since those are what it stores', async () => {
      streamWithMadeUpCite(
        'We took $1<cite id="bogus">x</cite>2,000, $3<cite id="bogus">y</cite>4,000 and $5<cite id="bogus">z</cite>6,000.',
        [total(1), total(3), total(5)],
      );

      const { res } = createMockRes();
      const { streamToSSE } = await import('./streamHandler.js');
      await streamToSSE(res, 1, 42, 99, 'pro');

      expect(mockValidateSummary).toHaveBeenCalledWith(
        'We took $12,000, $34,000 and $56,000.',
        expect.any(Array),
        { referenceText: '' },
      );
      expect(mockStoreSummary).not.toHaveBeenCalled();
    });
  });

  it('sends error event on stream failure', async () => {
    mockStreamInterpretation.mockRejectedValue(new Error('API blew up'));

    const { res, chunks } = createMockRes();

    const { streamToSSE } = await import('./streamHandler.js');
    await streamToSSE(res, 1, 1, 99);

    const errorChunk = chunks.find((c) => c.startsWith('event: error'));
    expect(errorChunk).toBeDefined();
    expect(errorChunk).toContain('STREAM_ERROR');
    expect(errorChunk).toContain('"retryable":true');
    expect(res.end).toHaveBeenCalled();
  });

  it('sends partial event on timeout when text was already streamed', async () => {
    mockStreamInterpretation.mockImplementation(
      async (_prompt: string, onText: (d: string) => void, signal?: AbortSignal) => {
        onText('Some partial ');
        onText('content here');
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('aborted')));
        });
      },
    );

    const { res, chunks } = createMockRes();

    const { streamToSSE } = await import('./streamHandler.js');
    const promise = streamToSSE(res, 1, 1, 99);

    await vi.advanceTimersByTimeAsync(15_000);
    await promise;

    const partialChunk = chunks.find((c) => c.startsWith('event: partial'));
    expect(partialChunk).toBeDefined();
    expect(partialChunk).toContain('Some partial content here');
    // metadata should be included so TransparencyPanel works in timeout state
    expect(partialChunk).toContain('"metadata"');
    expect(partialChunk).toContain('"promptVersion"');

    const doneChunk = chunks.find((c) => c.startsWith('event: done'));
    expect(doneChunk).toBeDefined();
    expect(doneChunk).toContain('"usage":null');
    expect(doneChunk).toContain('"reason":"timeout"');
    expect(res.end).toHaveBeenCalled();
  });

  it('sends TIMEOUT error on timeout with no text received', async () => {
    mockStreamInterpretation.mockImplementation(
      async (_prompt: string, _onText: (d: string) => void, signal?: AbortSignal) => {
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('aborted')));
        });
      },
    );

    const { res, chunks } = createMockRes();

    const { streamToSSE } = await import('./streamHandler.js');
    const promise = streamToSSE(res, 1, 1, 99);

    await vi.advanceTimersByTimeAsync(15_000);
    await promise;

    const errorChunk = chunks.find((c) => c.startsWith('event: error'));
    expect(errorChunk).toBeDefined();
    expect(errorChunk).toContain('"code":"TIMEOUT"');
    expect(errorChunk).toContain('"retryable":true');
    expect(res.end).toHaveBeenCalledTimes(1);
  });

  it('does not cache partial results on timeout', async () => {
    mockStreamInterpretation.mockImplementation(
      async (_prompt: string, onText: (d: string) => void, signal?: AbortSignal) => {
        onText('partial');
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('aborted')));
        });
      },
    );

    const { res } = createMockRes();

    const { streamToSSE } = await import('./streamHandler.js');
    const promise = streamToSSE(res, 1, 1, 99);

    await vi.advanceTimersByTimeAsync(15_000);
    await promise;

    expect(mockStoreSummary).not.toHaveBeenCalled();
  });

  it('handles client disconnect gracefully', async () => {
    let abortSignal: AbortSignal | undefined;
    mockStreamInterpretation.mockImplementation(
      async (_prompt: string, _cb: (d: string) => void, signal?: AbortSignal) => {
        abortSignal = signal;
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('aborted')));
        });
      },
    );

    const { res } = createMockRes();

    const { streamToSSE } = await import('./streamHandler.js');
    const promise = streamToSSE(res, 1, 1, 99);

    await vi.advanceTimersByTimeAsync(100);
    res.triggerClose();

    await promise;

    expect(res.write).not.toHaveBeenCalledWith(expect.stringContaining('event: error'));
    expect(abortSignal?.aborted).toBe(true);
  });

  it('does not treat res.on(close) firing after normal completion as a disconnect', async () => {
    // simulates the real-world race: a 'close' event can land shortly after res.end()
    // (called inside onText's truncation branch) even on a successful delivery, not
    // because the client left. Without the res.writableEnded guard, this would flip
    // clientDisconnected to true and the free-tier success below would incorrectly
    // report { ok: false }.
    const longText = Array.from({ length: 200 }, (_, i) => `word${i}`).join(' ');
    const { res, chunks } = createMockRes();
    mockStreamInterpretation.mockImplementation(
      async (_prompt: string, onText: (d: string) => void) => {
        onText(longText);
        res.triggerClose();
        throw new Error('aborted');
      },
    );

    const { streamToSSE } = await import('./streamHandler.js');
    const result = await streamToSSE(res, 1, 1, 99, 'free');

    expect(result.ok).toBe(true);
    const doneChunk = chunks.find((c) => c.startsWith('event: done'));
    expect(doneChunk).toContain('"reason":"free_preview"');
  });

  it('bails out immediately when res is already destroyed before streaming starts', async () => {
    const { res } = createMockRes();
    res.destroyed = true;

    const { streamToSSE } = await import('./streamHandler.js');
    const result = await streamToSSE(res, 1, 1, 99);

    expect(result).toEqual({ ok: false, clientDisconnected: true });
    expect(res.setHeader).not.toHaveBeenCalled();
    expect(res.flushHeaders).not.toHaveBeenCalled();
    expect(mockRunCurationPipeline).not.toHaveBeenCalled();
  });

  it('sends PIPELINE_ERROR when curation pipeline fails', async () => {
    mockRunCurationPipeline.mockRejectedValue(new Error('bad data shape'));

    const { res, chunks } = createMockRes();

    const { streamToSSE } = await import('./streamHandler.js');
    await streamToSSE(res, 1, 1, 99);

    const errorChunk = chunks.find((c) => c.startsWith('event: error'));
    expect(errorChunk).toBeDefined();
    expect(errorChunk).toContain('"code":"PIPELINE_ERROR"');
    expect(errorChunk).toContain('"retryable":true');
    expect(mockStreamInterpretation).not.toHaveBeenCalled();
    expect(res.end).toHaveBeenCalledTimes(1);
  });

  it('sends EMPTY_RESPONSE when Claude returns no text', async () => {
    mockStreamInterpretation.mockImplementation(
      async () => ({
        fullText: '',
        usage: { inputTokens: 100, outputTokens: 0 },
      }),
    );

    const { res, chunks } = createMockRes();

    const { streamToSSE } = await import('./streamHandler.js');
    await streamToSSE(res, 1, 1, 99);

    const errorChunk = chunks.find((c) => c.startsWith('event: error'));
    expect(errorChunk).toBeDefined();
    expect(errorChunk).toContain('"code":"EMPTY_RESPONSE"');
    expect(errorChunk).toContain('"retryable":true');
    expect(mockStoreSummary).not.toHaveBeenCalled();
  });

  describe('error type mapping', () => {
    it.each([
      ['AuthenticationError', 'AI_AUTH_ERROR', false],
      ['RateLimitError', 'RATE_LIMITED', false],
      ['BadRequestError', 'STREAM_ERROR', false],
      ['InternalServerError', 'AI_UNAVAILABLE', true],
      ['APIConnectionError', 'AI_UNAVAILABLE', true],
      ['APIConnectionTimeoutError', 'TIMEOUT', true],
    ] as const)('maps %s to %s (retryable=%s)', async (errorClass, expectedCode, expectedRetryable) => {
      const Anthropic = (await import('@anthropic-ai/sdk')).default;
      const ErrorClass = Anthropic[errorClass] as new (msg: string) => Error;
      mockStreamInterpretation.mockRejectedValue(new ErrorClass('test'));

      const { res, chunks } = createMockRes();

      const { streamToSSE } = await import('./streamHandler.js');
      await streamToSSE(res, 1, 1, 99);

      const errorChunk = chunks.find((c) => c.startsWith('event: error'));
      expect(errorChunk).toContain(`"code":"${expectedCode}"`);
      expect(errorChunk).toContain(`"retryable":${expectedRetryable}`);
    });
  });

  it('flushes headers before pipeline runs, all errors are SSE-delivered', async () => {
    const callOrder: string[] = [];
    mockRunCurationPipeline.mockImplementation(async () => {
      callOrder.push('pipeline');
      throw new Error('pipeline boom');
    });

    const { res, chunks } = createMockRes();
    (res.flushHeaders as Mock).mockImplementation(() => {
      callOrder.push('flushHeaders');
    });

    const { streamToSSE } = await import('./streamHandler.js');
    await streamToSSE(res, 1, 1, 99);

    expect(callOrder).toEqual(['flushHeaders', 'pipeline']);
    const errorChunk = chunks.find((c) => c.startsWith('event: error'));
    expect(errorChunk).toContain('"code":"PIPELINE_ERROR"');
  });

  it('logs warning but does not throw when storeSummary fails', async () => {
    mockStreamInterpretation.mockImplementation(
      async (_prompt: string, onText: (d: string) => void) => {
        onText('good text');
        return {
          fullText: 'good text',
          usage: { inputTokens: 100, outputTokens: 20 },
        };
      },
    );
    const dbError = new Error('DB constraint violation');
    mockStoreSummary.mockRejectedValue(dbError);

    const { res, chunks } = createMockRes();

    const { streamToSSE } = await import('./streamHandler.js');
    const result = await streamToSSE(res, 1, 1, 99);

    // stream was delivered successfully
    const doneChunk = chunks.find((c) => c.startsWith('event: done'));
    expect(doneChunk).toBeDefined();
    expect(result.ok).toBe(true);

    // verify warning was logged, not an unhandled rejection
    const { logger } = await import('../../lib/logger.js');
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ errName: 'Error' }),
      'failed to cache AI summary, stream already delivered',
    );
  });

  it('logs a failed cache write by type and code, since the query error prints the summary', async () => {
    const summary = 'Revenue at Acme Bakery reached $87,000.';
    mockStreamInterpretation.mockImplementationOnce(
      async (_prompt: string, onText: (d: string) => void) => {
        onText(summary);
        return { fullText: summary, usage: { inputTokens: 100, outputTokens: 20 } };
      },
    );
    const violation = Object.assign(
      new Error('insert or update on table "ai_summaries" violates foreign key constraint'),
      { code: '23503' },
    );
    mockStoreSummary.mockRejectedValueOnce(
      new DrizzleQueryError(
        'insert into "ai_summaries" ("org_id", "dataset_id", "content") values ($1, $2, $3)',
        [1, 42, summary],
        violation,
      ),
    );

    const { res } = createMockRes();
    const { streamToSSE } = await import('./streamHandler.js');
    await streamToSSE(res, 1, 42, 99, 'pro');

    const { logger } = await import('../../lib/logger.js');
    const warnings = (logger.warn as Mock).mock.calls;
    const failedWrite = warnings.find(
      (call) => call[1] === 'failed to cache AI summary, stream already delivered',
    );
    expect(failedWrite?.[0]).toEqual({
      orgId: 1,
      datasetId: 42,
      errName: 'DrizzleQueryError',
      pgCode: '23503',
    });
    expect(JSON.stringify(warnings)).not.toContain('Acme Bakery');
  });

  // Each of these used to log what the model wrote: the ref ids, the invented
  // figures with the sentence around them, and on a failed cache write the
  // drizzle message, which carries every bound parameter including the summary.
  it('logs counts, never the summary text or what it cited', async () => {
    const summary =
      'Pemberton Floral paid $87,000 <stat id="PembertonFloral"/> <cite id="42:breakdown:Pemberton Floral:0"/>';
    mockStreamInterpretation.mockImplementation(
      async (_prompt: string, onText: (d: string) => void) => {
        onText(summary);
        return { fullText: summary, usage: { inputTokens: 100, outputTokens: 20 } };
      },
    );
    mockValidateStatRefs.mockReturnValueOnce({ invalidRefs: ['PembertonFloral'] });
    mockValidateCiteRefs.mockReturnValueOnce({ invalidRefs: ['42:breakdown:Pemberton Floral:0'] });
    mockValidateSummary.mockReturnValueOnce({
      status: 'warnings',
      numbersChecked: 1,
      allowedValueCount: 4,
      unmatchedNumbers: [
        { raw: '$87,000', value: 87000, kind: 'currency', context: 'Pemberton Floral paid $87,000' },
      ],
    });
    const dbError = new DrizzleQueryError(
      'insert into "ai_summaries" ("org_id", "dataset_id", "content") values ($1, $2, $3)',
      [1, 42, summary],
      new Error('connection terminated'),
    );
    mockStoreSummary.mockRejectedValueOnce(dbError);

    const { res } = createMockRes();
    const { streamToSSE } = await import('./streamHandler.js');
    await streamToSSE(res, 1, 42, 99, 'pro');

    const { logger } = await import('../../lib/logger.js');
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
    expect(warnings).toContainEqual([
      { orgId: 1, datasetId: 42, errName: 'DrizzleQueryError', pgCode: undefined },
      'failed to cache AI summary, stream already delivered',
    ]);

    const strings: string[] = [];
    JSON.stringify(warnings, (_key, value: unknown) => {
      if (value instanceof Error) return undefined;
      if (typeof value === 'string') strings.push(value);
      return value;
    });
    expect(strings.join('\n')).not.toContain('Pemberton');
    expect(strings.join('\n')).not.toContain('87,000');
  });

  it('calls res.end only once on double-end race', async () => {
    // stream completes just before timeout fires
    mockStreamInterpretation.mockImplementation(
      async (_prompt: string, onText: (d: string) => void) => {
        onText('full text');
        return {
          fullText: 'full text',
          usage: { inputTokens: 100, outputTokens: 20 },
        };
      },
    );

    const { res } = createMockRes();

    const { streamToSSE } = await import('./streamHandler.js');
    await streamToSSE(res, 1, 1, 99);

    expect(res.end).toHaveBeenCalledTimes(1);
  });

  describe('free-tier truncation', () => {
    function generateWords(count: number): string {
      return Array.from({ length: count }, (_, i) => `word${i}`).join(' ');
    }

    it('truncates at the free-preview limit and sends upgrade_required for free tier', async () => {
      const longText = generateWords(200);
      mockStreamInterpretation.mockImplementation(
        async (_prompt: string, onText: (d: string) => void) => {
          onText(longText);
          // abort fires synchronously inside onText, just throw
          throw new Error('aborted');
        },
      );

      const { res, chunks } = createMockRes();

      const { streamToSSE } = await import('./streamHandler.js');
      const result = await streamToSSE(res, 1, 1, 99, 'free');

      const upgradeChunk = chunks.find((c) => c.startsWith('event: upgrade_required'));
      expect(upgradeChunk).toBeDefined();
      expect(upgradeChunk).toContain('"wordCount"');
      // The limit is a floor and nothing more. The check runs once per delta, so
      // whatever the provider sends in the chunk that crosses the line is
      // delivered: this mock hands over all 200 words at once and the free tier
      // gets all 200. No upper bound is asserted because streamHandler does not
      // control chunk size. Without the floor the test asserted only that some
      // number came back, and would have passed at any limit.
      const reported = Number(/"wordCount":(\d+)/.exec(upgradeChunk!)![1]);
      expect(reported).toBeGreaterThanOrEqual(FREE_PREVIEW_WORD_LIMIT);

      const doneChunk = chunks.find((c) => c.startsWith('event: done'));
      expect(doneChunk).toBeDefined();
      expect(doneChunk).toContain('"reason":"free_preview"');

      expect(res.end).toHaveBeenCalled();
      expect(result.ok).toBe(true);
    });

    it('streams fully for pro tier', async () => {
      const longText = generateWords(200);
      mockStreamInterpretation.mockImplementation(
        async (_prompt: string, onText: (d: string) => void) => {
          onText(longText);
          return {
            fullText: longText,
            usage: { inputTokens: 100, outputTokens: 200 },
          };
        },
      );

      const { res, chunks } = createMockRes();

      const { streamToSSE } = await import('./streamHandler.js');
      await streamToSSE(res, 1, 1, 99, 'pro');

      const upgradeChunk = chunks.find((c) => c.startsWith('event: upgrade_required'));
      expect(upgradeChunk).toBeUndefined();

      const doneChunk = chunks.find((c) => c.startsWith('event: done'));
      expect(doneChunk).toBeDefined();
    });

    it('does not truncate if word count is under limit', async () => {
      const shortText = generateWords(40);
      mockStreamInterpretation.mockImplementation(
        async (_prompt: string, onText: (d: string) => void) => {
          onText(shortText);
          return {
            fullText: shortText,
            usage: { inputTokens: 100, outputTokens: 50 },
          };
        },
      );

      const { res, chunks } = createMockRes();

      const { streamToSSE } = await import('./streamHandler.js');
      await streamToSSE(res, 1, 1, 99, 'free');

      const upgradeChunk = chunks.find((c) => c.startsWith('event: upgrade_required'));
      expect(upgradeChunk).toBeUndefined();
    });

    it('timeout takes precedence over truncation when it fires first', async () => {
      // stream under the word limit then stall until timeout
      const shortText = generateWords(30);
      mockStreamInterpretation.mockImplementation(
        async (_prompt: string, onText: (d: string) => void, signal?: AbortSignal) => {
          onText(shortText);
          return new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(new Error('aborted')));
          });
        },
      );

      const { res, chunks } = createMockRes();

      const { streamToSSE } = await import('./streamHandler.js');
      const promise = streamToSSE(res, 1, 1, 99, 'free');

      await vi.advanceTimersByTimeAsync(15_000);
      await promise;

      // timeout should produce partial, not upgrade_required
      const upgradeChunk = chunks.find((c) => c.startsWith('event: upgrade_required'));
      expect(upgradeChunk).toBeUndefined();

      const partialChunk = chunks.find((c) => c.startsWith('event: partial'));
      expect(partialChunk).toBeDefined();
    });

    it('aborts Claude stream after truncation to save tokens', async () => {
      let abortSignal: AbortSignal | undefined;
      const longText = generateWords(200);
      mockStreamInterpretation.mockImplementation(
        async (_prompt: string, onText: (d: string) => void, signal?: AbortSignal) => {
          abortSignal = signal;
          onText(longText);
          // abort fires synchronously inside onText, just throw
          throw new Error('aborted');
        },
      );

      const { res } = createMockRes();

      const { streamToSSE } = await import('./streamHandler.js');
      await streamToSSE(res, 1, 1, 99, 'free');

      expect(abortSignal?.aborted).toBe(true);
    });

    it('does not cache truncated free-tier summaries', async () => {
      const longText = generateWords(200);
      mockStreamInterpretation.mockImplementation(
        async (_prompt: string, onText: (d: string) => void) => {
          onText(longText);
          throw new Error('aborted');
        },
      );

      const { res } = createMockRes();

      const { streamToSSE } = await import('./streamHandler.js');
      await streamToSSE(res, 1, 1, 99, 'free');

      expect(mockStoreSummary).not.toHaveBeenCalled();
    });
  });
});

// Real http.Server + real Response, not createMockRes(). Proves the
// res.destroyed/writableEnded timing claim streamToSSE's early-return
// guard relies on. Needs real timers, so this is a sibling describe
// rather than nested under streamToSSE's fake-timer beforeEach.
describe('streamToSSE disconnect timing against a real server', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sees res.destroyed true and res.writableEnded false after a real client abort', async () => {
    const { createTestApp } = await import('../../test/helpers/testApp.js');
    const { streamToSSE } = await import('./streamHandler.js');

    let captured:
      | { destroyed: boolean; writableEnded: boolean; outcome: StreamOutcome }
      | undefined;

    const { server, baseUrl } = await createTestApp((app) => {
      app.get('/stream-test', async (_req, res) => {
        // mirrors aiSummary.ts's rate-limit wait: register close before the
        // async gate so a disconnect during that gate isn't missed, leaving
        // res.destroyed as the only signal left for streamToSSE to check.
        await new Promise<void>((resolve) => res.once('close', resolve));

        const outcome = await streamToSSE(res, 1, 1, 99);
        captured = { destroyed: res.destroyed, writableEnded: res.writableEnded, outcome };
      });
    });

    try {
      const controller = new AbortController();
      const requestFailed = fetch(`${baseUrl}/stream-test`, { signal: controller.signal }).catch(() => {});

      await new Promise((resolve) => setTimeout(resolve, 50));
      controller.abort();
      await requestFailed;

      await vi.waitFor(() => expect(captured).toBeDefined());

      expect(captured?.destroyed).toBe(true);
      expect(captured?.writableEnded).toBe(false);
      expect(captured?.outcome).toEqual({ ok: false, clientDisconnected: true });
      expect(mockRunCurationPipeline).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

// NFR2 and NFR3 have no CI-measurable assertion, because the runner streams
// against a dummy Claude key. Production observability is the only place those
// thresholds can be checked, so these guard that the metric still records at
// all rather than checking a wall-clock number.
describe('AI latency instrumentation (NFR2, NFR3)', () => {
  // Sibling of describe('streamToSSE'), so it never received that block's
  // beforeEach. It passed anyway because clearAllMocks resets calls and leaves
  // implementations, so whatever the last test up there configured was still in
  // place. Run this describe on its own and both tests failed with
  // "expected +0 to be 1": assemblePrompt returned undefined, the destructure in
  // streamHandler threw, the PIPELINE_ERROR branch ran, and no metric was ever
  // observed. The tests did catch a removed .observe(), but only by accident of
  // file ordering.
  //
  // Real timers deliberately: this measures latency, and the sibling block runs
  // on fake ones.
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();

    mockRunCurationPipeline.mockResolvedValue({ insights: [], scoredPool: [] });
    mockAssemblePrompt.mockReturnValue({
      system: 'test system prompt',
      user: 'test user prompt',
      metadata: defaultMetadata,
      promptedStats: [],
      referenceText: 'test business context and benchmarks',
    });
    mockValidateSummary.mockReturnValue({
      status: 'clean',
      unmatchedNumbers: [],
      numbersChecked: 0,
      allowedValueCount: 0,
    });
    mockStoreSummary.mockResolvedValue({});
  });

  // prom-client reports a histogram under its base name; the _count and _sum
  // samples live inside values[] under metricName, not as separate metrics.
  async function observationCount(metric: string, labels: Record<string, string>) {
    const { registry } = await import('../../lib/metrics.js');
    const json = await registry.getMetricsAsJSON();
    const found = json.find((m) => m.name === metric);
    if (!found) return 0;
    const samples = found.values as {
      labels: Record<string, string>;
      value: number;
      metricName?: string;
    }[];
    const count = samples.find(
      (v) =>
        v.metricName === `${metric}_count` &&
        Object.entries(labels).every(([k, val]) => v.labels[k] === val),
    );
    return count?.value ?? 0;
  }

  it('records first-token and completion latency on a successful stream', async () => {
    const before = {
      firstToken: await observationCount('ai_summary_first_token_seconds', { tier: 'pro' }),
      complete: await observationCount('ai_summary_complete_seconds', {
        tier: 'pro',
        outcome: 'complete',
      }),
    };

    mockStreamInterpretation.mockImplementation(
      async (_prompt: string, onText: (d: string) => void) => {
        onText('Revenue ');
        onText('is up.');
        return { fullText: 'Revenue is up.', usage: { inputTokens: 10, outputTokens: 5 } };
      },
    );

    const { res } = createMockRes();
    const { streamToSSE } = await import('./streamHandler.js');
    await streamToSSE(res, 1, 42, 99, 'pro');

    expect(
      await observationCount('ai_summary_first_token_seconds', { tier: 'pro' }),
    ).toBe(before.firstToken + 1);
    expect(
      await observationCount('ai_summary_complete_seconds', {
        tier: 'pro',
        outcome: 'complete',
      }),
    ).toBe(before.complete + 1);
  });

  it('records first-token latency once, not once per delta', async () => {
    const before = await observationCount('ai_summary_first_token_seconds', { tier: 'pro' });

    mockStreamInterpretation.mockImplementation(
      async (_prompt: string, onText: (d: string) => void) => {
        for (const word of ['a ', 'b ', 'c ', 'd ']) onText(word);
        return { fullText: 'a b c d ', usage: { inputTokens: 10, outputTokens: 5 } };
      },
    );

    const { res } = createMockRes();
    const { streamToSSE } = await import('./streamHandler.js');
    await streamToSSE(res, 1, 42, 99, 'pro');

    expect(
      await observationCount('ai_summary_first_token_seconds', { tier: 'pro' }),
    ).toBe(before + 1);
  });
});
