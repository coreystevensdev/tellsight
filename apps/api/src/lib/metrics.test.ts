import { describe, it, expect } from 'vitest';

import { registry } from './metrics.js';

describe('ai_summary_not_cached_total', () => {
  it('exports a zero for each tier before any summary is discarded', async () => {
    const metrics = await registry.getMetricsAsJSON();
    const notCached = metrics.find((m) => m.name === 'ai_summary_not_cached_total');

    expect(notCached?.values.map(({ labels, value }) => [labels.tier, value])).toEqual([
      ['free', 0],
      ['pro', 0],
    ]);
  });
});
