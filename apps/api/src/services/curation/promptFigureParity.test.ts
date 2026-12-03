import { describe, it, expect, vi } from 'vitest';
import type { BusinessProfile, CategoryPlan } from 'shared/types';

// scoring.js imports the real logger, which loads config and throws without an .env.
vi.mock('../../lib/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { computeStats, statInstanceId } from './computation.js';
import type { DataRow } from './computationPrimitives.js';
import { rankInsights, scoringConfig } from './scoring.js';
import { assemblePrompt } from './assembly.js';
import { validateSummary } from './validator.js';
import { StatType } from './types.js';
import type { AssembledContext, RunwayFinancials } from './types.js';

const NOW = new Date('2026-11-15T12:00:00Z');
const DATASET_ID = 7;

// October's actuals below land 20% over, 35% over and 15% under these.
const PLANS: CategoryPlan[] = [
  { category: 'Payroll', plannedMonthly: 6000 },
  { category: 'Marketing', plannedMonthly: 1000 },
  { category: 'Supplies', plannedMonthly: 2000 },
];

const FINANCIALS: RunwayFinancials = {
  cashOnHand: 42000,
  cashAsOfDate: '2026-11-01',
  monthlyFixedCosts: 8400,
  taxSetAsidePercent: 25,
};

const RESTAURANT: BusinessProfile = {
  businessType: 'restaurant',
  revenueRange: '100k_500k',
  teamSize: '2_5',
  topConcern: 'cash_flow',
};

const CUSTOMERS = [
  ['Harbor Co', 6400],
  ['Lin Bakery', 2600],
  ['Ortiz Design', 1900],
  ['Pike Street Gym', 1300],
] as const;

// Thirteen months to October 2026. `burning` halves the last quarter's revenue so runway appears.
function cafeRows(burning = false): DataRow[] {
  const rows: DataRow[] = [];
  for (let i = 0; i < 13; i++) {
    const day = (d: number) => new Date(Date.UTC(2025, 9 + i, d));
    const october2026 = i === 12;
    const expense = (category: string, d: number, amount: number) =>
      rows.push({ category, parentCategory: 'Expenses', date: day(d), amount: amount.toFixed(2), sourceType: 'csv' });

    for (const [counterparty, base] of CUSTOMERS) {
      const amount = burning && i >= 10 ? base * 0.5 : base * (1 + i * 0.02);
      rows.push({
        category: 'Revenue',
        parentCategory: 'Income',
        date: day(5),
        amount: amount.toFixed(2),
        counterparty,
        sourceType: 'csv',
      });
    }
    expense('Payroll', 1, october2026 ? 7200 : 6000);
    expense('Rent', 1, 2400);
    expense('Marketing', 10, october2026 ? 1350 : 900 + (i % 3) * 40);
    expense('Supplies', 12, october2026 ? 1700 : i === 4 ? 6400 : 1500 + (i % 4) * 55);
    // Under $10, where whole-dollar rounding is bigger than the 2% tolerance.
    expense('Bank Fees', 28, 2.75 + (i % 5) * 1.1);
  }
  return rows;
}

function statLines(ctx: AssembledContext): { id: string; printed: string }[] {
  return ctx.user
    .split('\n')
    .filter((line) => line.startsWith('- ['))
    .map((line) => {
      const marker = line.match(/ \[cite: ([^\]]+)\]$/)!;
      return { id: marker[1]!, printed: line.slice(0, marker.index) };
    });
}

// Against its own stat alone, so a figure can't pass because another stat happens to share it.
function unmatchedOnEachLine(ctx: AssembledContext): string[] {
  const statsById = new Map(ctx.promptedStats.map((s) => [statInstanceId(s, DATASET_ID), s]));
  return statLines(ctx).flatMap(({ id, printed }) => {
    const stat = statsById.get(id)!;
    return validateSummary(printed, [stat]).unmatchedNumbers.map((u) => `${stat.statType}: ${u.raw}`);
  });
}

function allStatsContext(rows: DataRow[]): AssembledContext {
  const stats = computeStats(rows, { now: NOW, financials: FINANCIALS, categoryPlans: PLANS });
  return assemblePrompt(rankInsights(stats), DATASET_ID, undefined, null, NOW, '', true);
}

// The stream's own selection: plans loaded, no financials, sample-size floor, top 8.
function streamContext(): AssembledContext {
  const stats = computeStats(cafeRows(), {
    now: NOW,
    trendMinPoints: scoringConfig.thresholds.trendMinDataPoints,
    categoryPlans: PLANS,
  });
  return assemblePrompt(
    rankInsights(stats, new Set(), DATASET_ID),
    DATASET_ID,
    undefined,
    RESTAURANT,
    NOW,
  );
}

// Each printed figure rounded or ranged, the way v2.4-system.md asks prose to soften it.
function roundedForms(printed: string): string[] {
  const forms: string[] = [];
  for (const m of printed.matchAll(/\$([\d,]+(?:\.\d+)?)/g)) {
    const v = parseFloat(m[1]!.replace(/,/g, ''));
    if (v === 0) continue;
    const oneFigure = Number(v.toPrecision(1));
    forms.push(`$${oneFigure.toLocaleString('en-US')}`);
    if (oneFigure >= 1000) forms.push(`$${oneFigure / 1000}k`);
    if (v >= 1000) {
      const k = Math.floor(v / 1000);
      forms.push(`$${Math.round(v / 1000)}k`, `$${k}-${k + 1}k`);
    } else {
      const step = v >= 10 ? 10 : 1;
      const lo = Math.floor(v / step) * step;
      forms.push(`$${lo}-${lo + step}`);
    }
  }
  for (const m of printed.matchAll(/(\d+(?:\.\d+)?)%/g)) {
    const v = parseFloat(m[1]!);
    if (v === 0) continue;
    forms.push(`${Number(v.toPrecision(1))}%`, `${Math.floor(v)}-${Math.floor(v) + 1}%`);
    // Not below 1%, where a whole percent is coarser than the figure's first digit.
    if (v >= 1) forms.push(`${Math.round(v)}%`);
  }
  return forms;
}

describe('figures assemblePrompt prints', () => {
  it('pass validateSummary against the stat that printed them, for every stat type', () => {
    const covered = new Set<string>();
    const unmatched: string[] = [];
    for (const rows of [cafeRows(), cafeRows(true)]) {
      const ctx = allStatsContext(rows);
      for (const stat of ctx.promptedStats) covered.add(stat.statType);
      unmatched.push(...unmatchedOnEachLine(ctx));
    }

    expect([...covered].sort()).toEqual(Object.values(StatType).sort());
    expect(unmatched).toEqual([]);
  });

  it('pass in round thousands, one significant figure, a whole percent and a range around them', () => {
    const prompts = [streamContext(), allStatsContext(cafeRows()), allStatsContext(cafeRows(true))];
    let checked = 0;
    const refused: string[] = [];
    for (const ctx of prompts) {
      const statsById = new Map(ctx.promptedStats.map((s) => [statInstanceId(s, DATASET_ID), s]));
      for (const { id, printed } of statLines(ctx)) {
        const stat = statsById.get(id)!;
        for (const form of roundedForms(printed)) {
          checked++;
          if (validateSummary(`That came to ${form}.`, [stat]).unmatchedNumbers.length > 0) {
            refused.push(`${stat.statType}: ${form}`);
          }
        }
      }
    }

    expect(checked).toBeGreaterThan(0);
    expect(refused).toEqual([]);
  });

  it('leave a summary of the stream prompt clean, benchmarks included', () => {
    const ctx = streamContext();
    const summary = [
      ...statLines(ctx).map((line) => line.printed),
      'Restaurants usually net 3-9%, full-service closer to 3% to 5%, at $100K to $500K a year.',
    ].join('\n');

    const report = validateSummary(summary, ctx.promptedStats, { referenceText: ctx.referenceText });

    expect(ctx.promptedStats.map((s) => s.statType)).toContain(StatType.CategoryVariance);
    expect(report.unmatchedNumbers).toEqual([]);
  });

  it('clear a plan-vs-actual summary quoting the plan, the spend and the variance', () => {
    const variance = computeStats(cafeRows(), { now: NOW, categoryPlans: PLANS }).filter(
      (s) => s.statType === StatType.CategoryVariance,
    );
    const summary =
      'Payroll came in at $7,200 against a $6,000 plan in October, $1,200 or 20.0% over. ' +
      'Marketing ran $1,350 against $1,000, 35.0% over. Supplies sat 15.0% under its $2,000 plan at $1,700.';

    expect(validateSummary(summary, variance).status).toBe('clean');
  });
});

describe('injected benchmarks', () => {
  const prose = 'Most restaurants net 3-9%, and full-service ones 3% to 5%.';

  it('count as printed figures', () => {
    const { referenceText } = assemblePrompt([], DATASET_ID, undefined, RESTAURANT, NOW);

    expect(validateSummary(prose, [], { referenceText }).unmatchedNumbers).toEqual([]);
    // Without them every figure in the sentence goes unmatched.
    const withoutBenchmarks = validateSummary(prose, []).unmatchedNumbers.map((u) => u.raw);
    expect(withoutBenchmarks).toEqual(['3-9%', '3%', '5%']);
  });

  it('count both ends of a printed range', () => {
    const { referenceText } = assemblePrompt([], DATASET_ID, undefined, RESTAURANT, NOW);
    const report = validateSummary('The best of them net 9%.', [], { referenceText });

    expect(report.unmatchedNumbers).toEqual([]);
  });

  it('do not cover a range the prompt never gave', () => {
    const { referenceText } = assemblePrompt([], DATASET_ID, undefined, RESTAURANT, NOW);
    const report = validateSummary('Most restaurants net 12-18%.', [], { referenceText });

    expect(report.unmatchedNumbers.map((u) => u.raw)).toEqual(['12-18%']);
  });
});
