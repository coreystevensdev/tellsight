import { SAMPLE_PROMPT_VERSION } from 'shared/constants';

import { statInstanceId } from '../services/curation/computation.js';
import { StatType, type ComputedStat, type TransparencyMetadata } from '../services/curation/types.js';

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });

// Stands in for Claude when the seed runs without a working key. The figures are
// looked up, not typed in, because buildSeedRows draws new amounts on every run.
export function buildSeedSummary(
  stats: ComputedStat[],
  datasetId: number,
): { content: string; transparencyMetadata: TransparencyMetadata } {
  const cited: ComputedStat[] = [];

  // Largest first picks the peak out of several anomalies. A total or an average has one match.
  const figure = (statType: StatType, category: string) => {
    const [stat] = stats
      .filter((s) => s.statType === statType && s.category === category)
      .sort((a, b) => b.value - a.value);
    if (!stat) throw new Error(`Seed rows produced no ${statType} for ${category}`);
    cited.push(stat);
    return `${usd.format(stat.value)}<cite id="${statInstanceId(stat, datasetId)}"/>`;
  };

  const content = [
    `December was the strongest month. Its best week brought in ${figure(StatType.Anomaly, 'Revenue')}, against ${figure(StatType.Average, 'Revenue')} in an average week.`,
    `Payroll jumped in October. One week cost ${figure(StatType.Anomaly, 'Payroll')} against an average of ${figure(StatType.Average, 'Payroll')}, and no other month came close, so it may be worth checking whether that was a one-off.`,
    `Over the twelve months the cafe took in ${figure(StatType.Total, 'Revenue')}. Payroll was the largest cost at ${figure(StatType.Total, 'Payroll')}, followed by rent at ${figure(StatType.Total, 'Rent')}.`,
    'This is sample text filled in from those figures, without calling Claude.',
  ].join('\n\n');

  return {
    content,
    transparencyMetadata: {
      statTypes: [...new Set(cited.map((s) => s.statType))],
      categoryCount: new Set(cited.map((s) => s.category)).size,
      insightCount: cited.length,
      // Nothing was ranked, so there are no weights to report.
      scoringWeights: { novelty: 0, actionability: 0, specificity: 0 },
      promptVersion: SAMPLE_PROMPT_VERSION,
      generatedAt: new Date().toISOString(),
      suppressedForSampleSize: 0,
    },
  };
}
