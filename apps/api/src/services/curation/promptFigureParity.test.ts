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

describe('figures assemblePrompt prints', () => {
  it('pass validateSummary against the stat that printed them, for every stat type', () => {
    const covered = new Set<string>();
    const unmatched: string[] = [];
    for (const rows of [cafeRows(), cafeRows(true)]) {
      const stats = computeStats(rows, { now: NOW, financials: FINANCIALS, categoryPlans: PLANS });
      const ctx = assemblePrompt(rankInsights(stats), DATASET_ID, undefined, null, NOW, '', true);
      for (const stat of ctx.promptedStats) covered.add(stat.statType);
      unmatched.push(...unmatchedOnEachLine(ctx));
    }

    expect([...covered].sort()).toEqual(Object.values(StatType).sort());
    expect(unmatched).toEqual([]);
  });

  // The stream's own selection: plans loaded, no financials, sample-size floor, top 8.
  it('leave a summary of the stream prompt clean, benchmarks included', () => {
    const stats = computeStats(cafeRows(), {
      now: NOW,
      trendMinPoints: scoringConfig.thresholds.trendMinDataPoints,
      categoryPlans: PLANS,
    });
    const ctx = assemblePrompt(rankInsights(stats, new Set(), DATASET_ID), DATASET_ID, undefined, RESTAURANT, NOW);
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
    expect(validateSummary(prose, []).unmatchedNumbers.map((u) => u.raw)).toEqual(
      expect.arrayContaining(['9%', '3%', '5%']),
    );
  });

  it('do not cover a range the prompt never gave', () => {
    const { referenceText } = assemblePrompt([], DATASET_ID, undefined, RESTAURANT, NOW);
    const report = validateSummary('Most restaurants net 12-18%.', [], { referenceText });

    // The 12 has no percent sign of its own, so today only 18% is read.
    expect(report.unmatchedNumbers.map((u) => u.raw)).toContain('18%');
  });
});
