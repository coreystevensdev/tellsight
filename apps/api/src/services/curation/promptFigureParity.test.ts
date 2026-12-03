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

const bothWays = (x: number) => (x % 1 === 0.5 ? [Math.floor(x), Math.ceil(x)] : []);

// Both neighbours wherever one of roundedForms' roundings lands exactly on a half.
function tieForms(printed: string): string[] {
  const forms: string[] = [];
  for (const m of printed.matchAll(/\$([\d,]+(?:\.\d+)?)/g)) {
    const v = parseFloat(m[1]!.replace(/,/g, ''));
    if (v < 1) continue;
    const lead = 10 ** Math.floor(Math.log10(v));
    for (const n of bothWays(v / lead)) forms.push(`$${(n * lead).toLocaleString('en-US')}`);
    if (v >= 1000) for (const n of bothWays(v / 1000)) forms.push(`$${n}k`);
  }
  for (const m of printed.matchAll(/(\d+(?:\.\d+)?)%/g)) {
    const v = parseFloat(m[1]!);
    if (v < 1) continue;
    const lead = 10 ** Math.floor(Math.log10(v));
    for (const n of bothWays(v / lead)) forms.push(`${n * lead}%`);
    for (const n of bothWays(v)) forms.push(`${n}%`);
  }
  return forms;
}

// A percent worked out from printed figures, to a tenth or a whole percent.
function percentForms(x: number): string[] {
  const forms = [`${x.toFixed(1)}%`];
  if (x >= 1) forms.push(...[Math.round(x), ...bothWays(x)].map((n) => `${n}%`));
  return [...new Set(forms)];
}

const signedFigures = (printed: string, re: RegExp) =>
  [...printed.matchAll(re)].map((m) => Number(m[2]!.replace(/,/g, '')) * (m[1] ? -1 : 1));

// What a line printed as a share of a whole, and the pairs a change runs between, by position.
function sharesAndPairs(type: StatType, printed: string): { shares: number[]; pairs: number[][] } {
  const d = signedFigures(printed, /(-?)\$([\d,]+(?:\.\d+)?)/g);
  const p = signedFigures(printed, /(-?)(\d+(?:\.\d+)?)%/g);
  switch (type) {
    case StatType.CategoryBreakdown:
    case StatType.CustomerConcentration:
    case StatType.TaxSetAside:
      return { shares: p.slice(0, 1), pairs: [] };
    case StatType.BreakEven:
      return { shares: p.slice(0, 1), pairs: [d.slice(0, 2)] };
    case StatType.MarginTrend:
      return { shares: p.slice(0, 2), pairs: [p.slice(0, 2)] };
    case StatType.Trend:
    case StatType.YearOverYear:
    case StatType.CategoryVariance:
      return { shares: [], pairs: [d.slice(0, 2)] };
    case StatType.CashForecast:
      return { shares: [], pairs: [[d[0]!, d.at(-1)!]] };
    default:
      return { shares: [], pairs: [] };
  }
}

const everyPrompt = () => [streamContext(), allStatsContext(cafeRows()), allStatsContext(cafeRows(true))];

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

  it('pass rounded either way where a printed figure sits exactly on a tie', () => {
    const checked: string[] = [];
    const refused: string[] = [];
    for (const ctx of everyPrompt()) {
      const statsById = new Map(ctx.promptedStats.map((s) => [statInstanceId(s, DATASET_ID), s]));
      for (const { id, printed } of statLines(ctx)) {
        const stat = statsById.get(id)!;
        for (const form of tieForms(printed)) {
          checked.push(form);
          if (validateSummary(`That came to ${form}.`, [stat]).unmatchedNumbers.length > 0) {
            refused.push(`${stat.statType}: ${form}`);
          }
        }
      }
    }

    // $650, $1,500, 8.5%, 15.0%, 25%, 35.0% and 52.5% each sit on one.
    expect(new Set(checked)).toEqual(
      new Set(['$600', '$700', '$1,000', '$2,000', '$1k', '$2k', '8%', '9%', '10%', '20%', '30%', '40%', '52%', '53%']),
    );
    expect(refused).toEqual([]);
  });

  it('pass as the rest of each share or margin a line printed', () => {
    const covered = new Set<string>();
    const refused: string[] = [];
    for (const ctx of everyPrompt()) {
      const statsById = new Map(ctx.promptedStats.map((s) => [statInstanceId(s, DATASET_ID), s]));
      for (const { id, printed } of statLines(ctx)) {
        const stat = statsById.get(id)!;
        for (const share of sharesAndPairs(stat.statType, printed).shares) {
          covered.add(stat.statType);
          for (const form of percentForms(100 - share)) {
            if (validateSummary(`The rest came to ${form}.`, [stat]).unmatchedNumbers.length > 0) {
              refused.push(`${stat.statType}: ${form} from ${share}%`);
            }
          }
        }
      }
    }

    expect([...covered].sort()).toEqual(
      [
        StatType.BreakEven,
        StatType.CategoryBreakdown,
        StatType.CustomerConcentration,
        StatType.MarginTrend,
        StatType.TaxSetAside,
      ].sort(),
    );
    expect(refused).toEqual([]);
  });

  it('pass as the change between a pair one line printed, against either end', () => {
    const covered = new Set<string>();
    const coarse = new Set<string>();
    const refused: string[] = [];
    for (const ctx of everyPrompt()) {
      const statsById = new Map(ctx.promptedStats.map((s) => [statInstanceId(s, DATASET_ID), s]));
      for (const { id, printed } of statLines(ctx)) {
        const stat = statsById.get(id)!;
        for (const [a, b] of sharesAndPairs(stat.statType, printed).pairs) {
          // The prompt gives no percentage across zero.
          if (a! * b! < 0) continue;
          // Under $25 a whole dollar is more than the 2% tolerance, so the rounded ends give another change.
          if (stat.statType !== StatType.MarginTrend && Math.min(Math.abs(a!), Math.abs(b!)) < 25) {
            coarse.add(`${stat.statType}: ${stat.category}`);
            continue;
          }
          covered.add(stat.statType);
          for (const base of [a!, b!]) {
            const change = (Math.abs(a! - b!) / Math.abs(base)) * 100;
            if (change === 0) continue;
            for (const form of percentForms(change)) {
              if (validateSummary(`That is ${form}.`, [stat]).unmatchedNumbers.length > 0) {
                refused.push(`${stat.statType}: ${form} between ${a} and ${b}`);
              }
            }
          }
        }
      }
    }

    expect([...covered].sort()).toEqual(
      [
        StatType.BreakEven,
        StatType.CashForecast,
        StatType.CategoryVariance,
        StatType.MarginTrend,
        StatType.Trend,
        StatType.YearOverYear,
      ].sort(),
    );
    expect([...coarse]).toEqual(['trend: Bank Fees']);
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

  // Nothing this prompt prints, or a reader could work out from one line, gives 61%, 44% or 72%.
  const labelled =
    'Q4 \u2013 61% of annual revenue came from catering. Week 2 - 44% of orders were online. Top 3 - 72% of customers came back.';

  it.each([
    ['as written', labelled],
    ['with hyphens', labelled.replace(/ \u2013 /g, ' - ')],
    ['with en dashes', labelled.replace(/ - /g, ' \u2013 ')],
  ])('do not cover a share invented after a label and a spaced dash, %s', (_, summary) => {
    const ctx = streamContext();

    const report = validateSummary(summary, ctx.promptedStats, {
      referenceText: ctx.referenceText,
    });

    expect(report.unmatchedNumbers.map((u) => u.raw)).toEqual(['61%', '44%', '72%']);
    expect(report.status).toBe('suspicious');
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
