import { describe, it, expect, vi, beforeEach } from 'vitest';

import type { ScoredInsight } from './types.js';
import { StatType } from './types.js';

vi.mock('node:fs', () => ({
  // Same pattern as assembly.test.ts: force the split-template lookup to miss
  // so the legacy single-file path renders this fixed content regardless of
  // which prompt version is requested.
  readFileSync: vi.fn((path: string) => {
    // assemblePrompt now loads scoring.ts's config too (topN, for the
    // filter-then-cap gate), so this mock has to answer that path with real
    // JSON or scoring.ts's module load throws before any test body runs.
    if (path.includes('scoring-weights.json')) {
      return '{"version":"1.0","topN":8,"weights":{"novelty":0.35,"actionability":0.4,"specificity":0.25},"thresholds":{"anomalyZScore":2,"trendMinDataPoints":3,"significantChangePercent":10}}';
    }
    if (path.includes('-system.md') || path.includes('-user.md')) {
      const err = new Error('ENOENT: no such file (test mock)') as Error & { code: string };
      err.code = 'ENOENT';
      throw err;
    }
    return 'Agent prompt template\n{{statSummaries}}';
  }),
}));

vi.mock('../../lib/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const mockGenerateWithTools = vi.fn();
vi.mock('../aiInterpretation/claudeClient.js', () => ({
  generateWithTools: (...args: unknown[]) => mockGenerateWithTools(...args),
}));

import { logger } from '../../lib/logger.js';
import { statInstanceId } from './computation.js';
import { generateProposals } from './proposals.js';

const DATASET_ID = 1;
const NOW = new Date('2026-06-25T12:00:00Z'); // Thursday, ISO week 2026-W26

const revenueTrend: ScoredInsight = {
  stat: {
    statType: StatType.Trend,
    category: 'Sales',
    value: 0.15,
    sampleSize: 6,
    details: {
      slope: 0.15,
      intercept: 100,
      growthPercent: 15,
      dataPoints: 6,
      firstValue: 400,
      lastValue: 460,
      firstPeriod: '2026-01',
      lastPeriod: '2026-06',
    },
  },
  score: 0.8,
  breakdown: { novelty: 0.8, actionability: 0.8, specificity: 0.8 },
};

const marketingBreakdown: ScoredInsight = {
  stat: {
    statType: StatType.CategoryBreakdown,
    category: 'Marketing',
    value: 3000,
    sampleSize: 10,
    details: { percentage: 72, absoluteTotal: 3000, transactionCount: 10, min: 100, max: 900 },
  },
  score: 0.7,
  breakdown: { novelty: 0.7, actionability: 0.7, specificity: 0.7 },
};

const insights = [revenueTrend, marketingBreakdown];
const trendId = statInstanceId(revenueTrend.stat, DATASET_ID);
const breakdownId = statInstanceId(marketingBreakdown.stat, DATASET_ID);

function toolCall(input: Record<string, unknown>) {
  return { name: 'record_proposal', input };
}

function validInput(over: Record<string, unknown> = {}) {
  return {
    kind: 'trend',
    severity: 'notice',
    title: 'Sales trending up',
    explanation: 'Sales grew 15% over the trailing period.',
    recommendation: 'Worth investigating what drove the increase.',
    confidence: 0.85,
    evidence: [trendId],
    subject: 'sales',
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('generateProposals', () => {
  it('returns an empty array when the model calls the tool zero times', async () => {
    mockGenerateWithTools.mockResolvedValue([]);

    const result = await generateProposals(insights, DATASET_ID, null, NOW);

    expect(result).toEqual([]);
  });

  it('returns one validated proposal with a code-derived dedupKey and period', async () => {
    mockGenerateWithTools.mockResolvedValue([toolCall(validInput())]);

    const result = await generateProposals(insights, DATASET_ID, null, NOW);

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      kind: 'trend',
      title: 'Sales trending up',
      dedupKey: 'trend:sales:default',
      period: '2026-W26',
    });
  });

  it('derives a different dedupKey when facet is present', async () => {
    mockGenerateWithTools.mockResolvedValue([toolCall(validInput({ facet: 'accelerating' }))]);

    const result = await generateProposals(insights, DATASET_ID, null, NOW);

    expect(result[0]!.dedupKey).toBe('trend:sales:accelerating');
  });

  it('returns two validated proposals for two genuine findings', async () => {
    mockGenerateWithTools.mockResolvedValue([
      toolCall(validInput({ title: 'Sales trending up' })),
      toolCall(
        validInput({
          title: 'Marketing concentration risk',
          evidence: [breakdownId],
          subject: 'marketing',
        }),
      ),
    ]);

    const result = await generateProposals(insights, DATASET_ID, null, NOW);

    expect(result).toHaveLength(2);
    expect(result.map((p) => p.title)).toEqual([
      'Sales trending up',
      'Marketing concentration risk',
    ]);
  });

  it('drops a call that fails schema validation but keeps other valid calls', async () => {
    mockGenerateWithTools.mockResolvedValue([
      toolCall(validInput({ title: 'Good finding' })),
      toolCall(validInput({ confidence: 4.2, title: 'Bad confidence' })),
    ]);

    const result = await generateProposals(insights, DATASET_ID, null, NOW);

    expect(result).toHaveLength(1);
    expect(result[0]!.title).toBe('Good finding');
  });

  it('drops a call whose evidence cites a stat ID outside the allowed set', async () => {
    mockGenerateWithTools.mockResolvedValue([
      toolCall(validInput({ title: 'Good finding' })),
      toolCall(validInput({ title: 'Out of scope', evidence: ['not-a-real-stat-id'] })),
    ]);

    const result = await generateProposals(insights, DATASET_ID, null, NOW);

    expect(result).toHaveLength(1);
    expect(result[0]!.title).toBe('Good finding');
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ outOfScopeCount: 1 }),
      expect.any(String),
    );
  });

  it('drops a call missing a subject and logs it, without touching other calls', async () => {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { subject, ...noSubject } = validInput({ title: 'No subject' });

    mockGenerateWithTools.mockResolvedValue([
      toolCall(validInput({ title: 'Good' })),
      toolCall(noSubject),
    ]);

    const result = await generateProposals(insights, DATASET_ID, null, NOW);

    expect(result).toHaveLength(1);
    expect(result[0]!.title).toBe('Good');
    expect(logger.warn).toHaveBeenCalledWith(
      expect.anything(),
      'record_proposal call missing a subject for dedup',
    );
  });

  it('drops a call whose input is not an object', async () => {
    mockGenerateWithTools.mockResolvedValue([
      toolCall(validInput({ title: 'Good' })),
      { name: 'record_proposal', input: 'oops' },
    ]);

    const result = await generateProposals(insights, DATASET_ID, null, NOW);

    expect(result).toHaveLength(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ inputType: 'string' }),
      'record_proposal call had a non-object input',
    );
  });

  it('logs which field a rejected call got wrong without logging what the model wrote', async () => {
    mockGenerateWithTools.mockResolvedValue([
      toolCall(
        validInput({
          title: 'Hartwell Catering is 41% of revenue',
          explanation: 'Hartwell Catering paid $18,400 of the $44,900 total.',
          facet: 42,
        }),
      ),
    ]);

    await generateProposals(insights, DATASET_ID, null, NOW);

    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        inputType: 'object',
        fieldTypes: expect.objectContaining({ facet: 'number', title: 'string' }),
      }),
      'record_proposal call had a non-string facet',
    );
    const logged = JSON.stringify(vi.mocked(logger.warn).mock.calls);
    expect(logged).not.toContain('Hartwell');
    expect(logged).not.toContain('18,400');
  });

  it('drops a call whose facet is not a string', async () => {
    mockGenerateWithTools.mockResolvedValue([toolCall(validInput({ facet: 42 }))]);

    const result = await generateProposals(insights, DATASET_ID, null, NOW);

    expect(result).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.anything(),
      'record_proposal call had a non-string facet',
    );
  });

  it('treats a null facet the same as an omitted facet', async () => {
    mockGenerateWithTools.mockResolvedValue([toolCall(validInput({ facet: null }))]);

    const result = await generateProposals(insights, DATASET_ID, null, NOW);

    expect(result).toHaveLength(1);
    expect(result[0]!.dedupKey).toBe('trend:sales:default');
  });

  it('trims whitespace around an evidence id before checking it against the allowed set', async () => {
    mockGenerateWithTools.mockResolvedValue([
      toolCall(validInput({ evidence: [`  ${trendId}  `] })),
    ]);

    const result = await generateProposals(insights, DATASET_ID, null, NOW);

    expect(result).toHaveLength(1);
    expect(result[0]!.evidence).toEqual([trendId]);
  });

  it('treats a whitespace-only subject as missing', async () => {
    mockGenerateWithTools.mockResolvedValue([toolCall(validInput({ subject: '   ' }))]);

    const result = await generateProposals(insights, DATASET_ID, null, NOW);

    expect(result).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.anything(),
      'record_proposal call missing a subject for dedup',
    );
  });

  it('treats an empty-string facet the same as an omitted facet', async () => {
    mockGenerateWithTools.mockResolvedValue([toolCall(validInput({ facet: '' }))]);

    const result = await generateProposals(insights, DATASET_ID, null, NOW);

    expect(result[0]!.dedupKey).toBe('trend:sales:default');
  });

  it('drops a duplicate dedupKey within the same batch, keeping the first when both are equally strong', async () => {
    mockGenerateWithTools.mockResolvedValue([
      toolCall(validInput({ title: 'First mention' })),
      toolCall(validInput({ title: 'Second mention, same subject and kind' })),
    ]);

    const result = await generateProposals(insights, DATASET_ID, null, NOW);

    expect(result).toHaveLength(1);
    expect(result[0]!.title).toBe('First mention');
  });

  it('keeps the higher-severity call on a duplicate dedupKey, even when it comes second', async () => {
    mockGenerateWithTools.mockResolvedValue([
      toolCall(validInput({ title: 'Weak first guess', severity: 'notice' })),
      toolCall(validInput({ title: 'Stronger correction', severity: 'critical' })),
    ]);

    const result = await generateProposals(insights, DATASET_ID, null, NOW);

    expect(result).toHaveLength(1);
    expect(result[0]!.title).toBe('Stronger correction');
  });

  it('treats subjects differing only by surrounding whitespace as the same dedup identity', async () => {
    mockGenerateWithTools.mockResolvedValue([
      toolCall(validInput({ title: 'First mention', subject: ' sales ' })),
      toolCall(validInput({ title: 'Second mention, padded subject', subject: 'sales' })),
    ]);

    const result = await generateProposals(insights, DATASET_ID, null, NOW);

    expect(result).toHaveLength(1);
  });

  it('keeps a valid action payload on the resulting proposal', async () => {
    mockGenerateWithTools.mockResolvedValue([
      toolCall(
        validInput({
          action: {
            type: 'flagInvoice',
            targetRef: 'invoice-42',
            estimatedImpact: { amount: 500, currency: 'USD' },
          },
        }),
      ),
    ]);

    const result = await generateProposals(insights, DATASET_ID, null, NOW);

    expect(result).toHaveLength(1);
    expect(result[0]!.action).toEqual({
      type: 'flagInvoice',
      targetRef: 'invoice-42',
      estimatedImpact: { amount: 500, currency: 'USD' },
    });
  });

  it('derives the correct ISO week across a year boundary', async () => {
    mockGenerateWithTools.mockResolvedValue([toolCall(validInput())]);

    const newYearsEve = await generateProposals(
      insights,
      DATASET_ID,
      null,
      new Date('2025-12-31T12:00:00Z'),
    );
    const newYearsDay = await generateProposals(
      insights,
      DATASET_ID,
      null,
      new Date('2026-01-01T12:00:00Z'),
    );

    expect(newYearsEve[0]!.period).toBe('2026-W01');
    expect(newYearsDay[0]!.period).toBe('2026-W01');
  });

  it('caps output at 5, keeping the highest severity then confidence', async () => {
    const severities = ['info', 'notice', 'warning', 'critical', 'info', 'critical'] as const;
    mockGenerateWithTools.mockResolvedValue(
      severities.map((severity, i) =>
        toolCall(
          validInput({
            title: `Finding ${i}`,
            subject: `subject-${i}`,
            severity,
            confidence: severity === 'critical' && i === 5 ? 0.95 : 0.7,
          }),
        ),
      ),
    );

    const result = await generateProposals(insights, DATASET_ID, null, NOW);

    expect(result).toHaveLength(5);
    expect(result.map((p) => p.severity)).toEqual([
      'critical',
      'critical',
      'warning',
      'notice',
      'info',
    ]);
    expect(result[0]!.title).toBe('Finding 5');
  });

  it('ignores a call to an unrecognized tool name', async () => {
    mockGenerateWithTools.mockResolvedValue([{ name: 'some_other_tool', input: validInput() }]);

    const result = await generateProposals(insights, DATASET_ID, null, NOW);

    expect(result).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ toolName: 'some_other_tool' }),
      'agent called an unrecognized tool',
    );
  });

  it('propagates errors from generateWithTools, e.g. a cost budget rejection', async () => {
    mockGenerateWithTools.mockRejectedValue(new Error('exceeded safety cap'));

    await expect(generateProposals(insights, DATASET_ID, null, NOW)).rejects.toThrow(
      'exceeded safety cap',
    );
  });

  it('logs what each surviving proposal cited', async () => {
    // ADR 0003 asked whether proposals cite more than one direction-bearing stat
    // often enough to make the movement check a no-op. Only dropped proposals
    // logged evidence, and a proposal citing two skips the check and is kept, so
    // the question was unanswerable from the logs (DW-263).
    mockGenerateWithTools.mockResolvedValue([
      {
        name: 'record_proposal',
        input: {
          kind: 'trend',
          severity: 'notice',
          title: 'Sales are trending up',
          explanation: 'Sales grew 15% across the period.',
          recommendation: 'You might consider whether the pace is sustainable.',
          confidence: 0.8,
          evidence: [trendId],
          subject: 'sales',
        },
      },
    ]);

    await generateProposals(insights, DATASET_ID, null, NOW);

    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ keptEvidence: [['trend']] }),
      'agent proposal generation complete',
    );
  });

  // The instance id embeds the stat's category, which is the tenant's own label,
  // so a kept proposal logs the stat type it cited rather than the id.
  it('logs no proposal text, subject or category label from a run', async () => {
    mockGenerateWithTools.mockResolvedValue([
      toolCall(validInput({ title: 'Sales are trending up', subject: 'sales' })),
      toolCall(validInput({ title: 'Sales are trending up again', subject: 'sales' })),
    ]);

    await generateProposals(insights, DATASET_ID, null, NOW);

    const logged = JSON.stringify([
      vi.mocked(logger.info).mock.calls,
      vi.mocked(logger.warn).mock.calls,
    ]);
    expect(logged).toContain('agent proposal dropped: duplicate within batch');
    expect(logged).not.toContain(trendId);
    expect(logged).not.toContain('Sales');
    expect(logged).not.toContain('trending up');
    expect(logged).not.toContain('trend:sales');
  });

  it('reports the tool-call count even when every proposal is dropped', async () => {
    // The case that motivated the callback: the model flagged a 2.4-month runway
    // citing the right stat and validation dropped it over a movement token, so
    // the caller saw zero proposals and could not tell that from silence.
    mockGenerateWithTools.mockResolvedValue([
      { name: 'record_proposal', input: { nope: true } },
      { name: 'record_proposal', input: { nope: true } },
    ]);
    const onToolCalls = vi.fn();

    const result = await generateProposals(insights, DATASET_ID, null, NOW, undefined, onToolCalls);

    expect(result).toEqual([]);
    expect(onToolCalls).toHaveBeenCalledWith(2);
  });

  it('reports zero tool calls when the model genuinely stays silent', async () => {
    mockGenerateWithTools.mockResolvedValue([]);
    const onToolCalls = vi.fn();

    await generateProposals(insights, DATASET_ID, null, NOW, undefined, onToolCalls);

    expect(onToolCalls).toHaveBeenCalledWith(0);
  });

  it('does not count a call to some other tool', async () => {
    mockGenerateWithTools.mockResolvedValue([{ name: 'something_else', input: {} }]);
    const onToolCalls = vi.fn();

    await generateProposals(insights, DATASET_ID, null, NOW, undefined, onToolCalls);

    expect(onToolCalls).toHaveBeenCalledWith(0);
  });

  it('forwards the onCost callback to generateWithTools', async () => {
    mockGenerateWithTools.mockResolvedValue([]);
    const onCost = vi.fn();

    await generateProposals(insights, DATASET_ID, null, NOW, onCost);

    expect(mockGenerateWithTools).toHaveBeenCalledWith(
      expect.any(Object),
      expect.any(Array),
      onCost,
    );
  });

  // generateProposals hands assemblePrompt the full curated candidate pool
  // (evaluateOrg.ts's runCurationPipeline output), the same breadth the
  // dashboard gets, not one rule-selected stat. It keeps the default gate:
  // a below-floor stat must not reach the model for it to possibly cite.
  it('suppresses a below-floor stat from the prompt', async () => {
    const belowFloorAnomaly: ScoredInsight = {
      stat: {
        statType: StatType.Anomaly,
        category: 'Payroll',
        value: 9_000,
        comparison: 4_000,
        sampleSize: 2, // anomaly's floor is 8
        details: {
          direction: 'above',
          zScore: 3.1,
          iqrBounds: { lower: 3_000, upper: 5_000 },
          deviation: 4_000,
          period: '2026-05',
        },
      },
      score: 0.95,
      breakdown: { novelty: 0.95, actionability: 0.9, specificity: 0.9 },
    };
    mockGenerateWithTools.mockResolvedValue([]);

    await generateProposals([...insights, belowFloorAnomaly], DATASET_ID, null, NOW);

    const promptArg = mockGenerateWithTools.mock.calls[0]![0] as { user: string };
    expect(promptArg.user).not.toContain('[Payroll] Anomaly');
  });

  // statInstanceId doesn't know about the sample-size gate, so the suppressed
  // stat's id is a real, well-formed id -- the only thing that can reject it
  // as evidence is statsById being built from promptedStats, not the full
  // candidate pool. Building it from the full pool would validate this as
  // grounded even though the model was never shown the stat.
  it('rejects evidence citing a stat the floor suppressed from the prompt', async () => {
    const belowFloorAnomaly: ScoredInsight = {
      stat: {
        statType: StatType.Anomaly,
        category: 'Payroll',
        value: 9_000,
        comparison: 4_000,
        sampleSize: 2, // anomaly's floor is 8
        details: {
          direction: 'above',
          zScore: 3.1,
          iqrBounds: { lower: 3_000, upper: 5_000 },
          deviation: 4_000,
          period: '2026-05',
        },
      },
      score: 0.95,
      breakdown: { novelty: 0.95, actionability: 0.9, specificity: 0.9 },
    };
    const belowFloorId = statInstanceId(belowFloorAnomaly.stat, DATASET_ID);
    mockGenerateWithTools.mockResolvedValue([
      toolCall(validInput({ title: 'Cites the suppressed stat', evidence: [belowFloorId] })),
    ]);

    const result = await generateProposals([...insights, belowFloorAnomaly], DATASET_ID, null, NOW);

    expect(result).toHaveLength(0);
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ outOfScopeCount: 1 }),
      expect.any(String),
    );
    expect(JSON.stringify(vi.mocked(logger.info).mock.calls)).not.toContain(belowFloorId);
  });
});
