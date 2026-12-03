import { describe, it, expect } from 'vitest';

import { citeTagCapture } from 'shared/constants';
import type { ComputedStat } from './types.js';
import { StatType } from './types.js';
import {
  validateSummary,
  validateStatRefs,
  stripInvalidStatRefs,
  validateCiteRefs,
  stripInvalidCiteRefs,
} from './validator.js';

function totalStat(value: number, count = 12): ComputedStat {
  return {
    statType: StatType.Total,
    category: null,
    value,
    sampleSize: count,
    details: { scope: 'overall', count },
  };
}

function breakdown(value: number, percentage: number, absoluteTotal: number): ComputedStat {
  return {
    statType: StatType.CategoryBreakdown,
    category: 'Acme Corp',
    value,
    sampleSize: 12,
    details: {
      percentage,
      absoluteTotal,
      transactionCount: 12,
      min: 18000,
      max: 52000,
    },
  };
}

function trend(growth: number, first: number, last: number): ComputedStat {
  return {
    statType: StatType.Trend,
    category: 'Acme Corp',
    value: 0,
    sampleSize: 12,
    details: {
      slope: 0,
      intercept: first,
      growthPercent: growth,
      dataPoints: 12,
      firstValue: first,
      lastValue: last,
      firstPeriod: '2025-01',
      lastPeriod: '2025-12',
    },
  };
}

// With no stats nothing can match, so every figure the scanner reads comes back unmatched.
function figuresIn(text: string): number[] {
  return validateSummary(text, []).unmatchedNumbers.map((u) => u.value);
}

describe('validateSummary', () => {
  it('returns clean when every number in the summary matches a stat value', () => {
    const stats = [totalStat(629000), breakdown(520000, 83, 520000)];
    const summary = 'Revenue totaled $629,000 with Acme at 83% of the book.';

    const report = validateSummary(summary, stats);

    expect(report.status).toBe('clean');
    expect(report.unmatchedNumbers).toHaveLength(0);
    expect(report.numbersChecked).toBe(2);
  });

  it('flags a hallucinated dollar amount as suspicious', () => {
    const stats = [totalStat(629000)];
    const summary = 'Your Q3 revenue was $87,000, a surprising jump.';

    const report = validateSummary(summary, stats);

    expect(report.status).toBe('warnings');
    expect(report.unmatchedNumbers).toHaveLength(1);
    expect(report.unmatchedNumbers[0]!.value).toBe(87000);
    expect(report.unmatchedNumbers[0]!.kind).toBe('currency');
  });

  it('escalates to suspicious when three or more numbers are unmatched', () => {
    const stats = [totalStat(629000)];
    const summary = 'Revenue was $87k, margin is 42%, and churn hit 15%.';

    const report = validateSummary(summary, stats);

    expect(report.status).toBe('suspicious');
    expect(report.unmatchedNumbers.length).toBeGreaterThanOrEqual(3);
  });

  it('allows pairwise sums of stat values (derived arithmetic)', () => {
    const stats: ComputedStat[] = [
      { statType: StatType.Total, category: 'Food', value: 400000, sampleSize: 100, details: { scope: 'food', count: 100 } },
      { statType: StatType.Total, category: 'Drinks', value: 229000, sampleSize: 50, details: { scope: 'drinks', count: 50 } },
    ];
    // 400000 + 229000 = 629000
    const summary = 'Combined revenue across both categories was $629,000.';

    const report = validateSummary(summary, stats);

    expect(report.status).toBe('clean');
  });

  it('allows the v1.2 counterfactual remainder for concentration findings', () => {
    // Acme is 83% of revenue at $520,000, so everyone else is 520000 * 17 / 83 = 106,506, about $8,876 a month.
    const stats = [breakdown(520000, 83, 520000)];
    const summary = 'If Acme stepped back, the remaining book runs closer to $8,900/month.';

    const report = validateSummary(summary, stats);

    expect(report.status).toBe('clean');
  });

  it('derives the rest of revenue from the share the category is of it', () => {
    const stats = [breakdown(83000, 83, 83000)];

    const right = validateSummary('Everyone else brought in $17,000, about $1,417 a month.', stats);
    const scaledByTheShare = validateSummary('Everyone else brought in $14,110, about $1,176 a month.', stats);

    expect(right.unmatchedNumbers).toEqual([]);
    expect(scaledByTheShare.unmatchedNumbers.map((u) => u.value)).toEqual([14110, 1176]);
  });

  it.each([
    [
      'a trend',
      (n: number): ComputedStat => ({
        statType: StatType.Trend,
        category: 'Pastries',
        value: 0,
        sampleSize: n,
        details: {
          slope: 5,
          intercept: 400,
          growthPercent: 10,
          dataPoints: n,
          firstValue: 400,
          lastValue: 440,
          firstPeriod: '2025-03',
          lastPeriod: '2025-10',
        },
      }),
      8,
    ],
    [
      'cash flow',
      (n: number): ComputedStat => ({
        statType: StatType.CashFlow,
        category: null,
        value: -500,
        sampleSize: n,
        details: {
          monthlyNet: -500,
          trailingMonths: n,
          direction: 'burning',
          monthsBurning: n,
          recentMonths: [],
        },
      }),
      3,
    ],
    [
      'the tax set-aside',
      (n: number): ComputedStat => ({
        statType: StatType.TaxSetAside,
        category: null,
        value: 4500,
        sampleSize: n,
        details: {
          netProfit: 18000,
          ratePercent: 25,
          setAside: 4500,
          monthsCovered: n,
          revenue: 60000,
          expenses: 42000,
        },
      }),
      9,
    ],
    [
      'customer concentration',
      (n: number): ComputedStat => ({
        statType: StatType.CustomerConcentration,
        category: null,
        value: 55,
        sampleSize: n,
        details: {
          topCustomer: 'Harbor Co',
          topCustomerRevenue: 55000,
          sharePercent: 55,
          totalRevenue: 100000,
          attributedRevenue: 100000,
          unattributedRevenue: 0,
          customerCount: 4,
          monthsCovered: n,
        },
      }),
      7,
    ],
  ])('derives the run-rate over the months %s printed', (_, spanStat, n) => {
    const acme = Math.round(83000 / n).toLocaleString('en-US');
    const rest = Math.round(17000 / n).toLocaleString('en-US');
    const summary = `Acme brings in about $${acme} a month, and everyone else about $${rest}.`;

    const report = validateSummary(summary, [breakdown(83000, 83, 83000), spanStat(n)]);

    expect(report.unmatchedNumbers).toEqual([]);
  });

  it('accepts k/M suffix variants of stat values within tolerance', () => {
    const stats = [totalStat(63000)];
    const summary = 'December closed at $63k, a strong finish.';

    const report = validateSummary(summary, stats);

    expect(report.status).toBe('clean');
  });

  it('accepts a total the summary writes out in millions', () => {
    const report = validateSummary('Revenue reached $2.4 million this year.', [totalStat(2400000)]);

    expect(report.unmatchedNumbers).toEqual([]);
  });

  it('reads every magnitude word and abbreviation as the number it names', () => {
    const summary = 'Costs ran $2.4 million, $1.2bn, $3MM, $5mn, $7 thousand, $2 Billion and $.5M.';

    expect(figuresIn(summary)).toEqual([2.4e6, 1.2e9, 3e6, 5e6, 7e3, 2e9, 5e5]);
  });

  it('leaves the amount alone when the next word only starts like a magnitude', () => {
    expect(figuresIn('It cost $5 but saved $5 more over $5 months.')).toEqual([5, 5, 5]);
  });

  it('leaves the amount alone when a magnitude letter starts an abbreviation', () => {
    const summary = 'Plans start at $40 B2B, held $4,000 m/m, fell $5 b/c of it.';

    expect(figuresIn(summary)).toEqual([40, 4000, 5]);
  });

  it('keeps the magnitude on a per-month rate', () => {
    expect(figuresIn('Payroll runs $4k/mo.')).toEqual([4000]);
  });

  it('reads a hyphenated magnitude word', () => {
    expect(figuresIn('A $2.4-million year.')).toEqual([2.4e6]);
  });

  it('does not take a magnitude word from the next line', () => {
    expect(figuresIn('Fees were $5\nmillion-dollar months are rare.')).toEqual([5]);
  });

  it('reads a percentage written without its leading zero', () => {
    expect(figuresIn('Fees were .5% of sales.')).toEqual([0.5]);
  });

  it('reads a percentage with a thousands separator as one figure', () => {
    expect(figuresIn('Up 1,200% on last year.')).toEqual([1200]);
  });

  it('does not start a number at the last dot of an ellipsis', () => {
    expect(figuresIn('It rose...5% overall.')).toEqual([5]);
  });

  it('leaves M&A out of the amount before it', () => {
    expect(figuresIn('A $5 M&A deal, and a $5M&A one.')).toEqual([5, 5]);
  });

  it('reads digits a misplaced comma splits as one number', () => {
    expect(figuresIn('It came to $1,2345.')).toEqual([12345]);
  });

  it('gives a bare amount before "to" the magnitude after it, as its own figure', () => {
    expect(figuresIn('Somewhere in the $22 to $23k range.')).toEqual([22000, 23000]);
    expect(figuresIn('Revenue grew from $1.1 to $1.4 million.')).toEqual([1.1e6, 1.4e6]);
  });

  it('keeps the bare amount before "to" when the magnitude would carry it past the other end', () => {
    expect(figuresIn('Anywhere from $500 to $1k.')).toEqual([500, 1000]);
  });

  it('skips a dollar sign with no digits after it', () => {
    const report = validateSummary('Prices in $, not %, and $12 at the door.', []);

    expect(report.numbersChecked).toBe(1);
    expect(report.unmatchedNumbers.map((u) => u.value)).toEqual([12]);
  });

  it('accepts rounded values within the default 2% tolerance', () => {
    // stat is 62,987 but LLM rounds to 63,000, diff is 0.02%, well under tolerance
    const stats = [totalStat(62987)];
    const summary = 'Revenue came in at $63,000 for the period.';

    const report = validateSummary(summary, stats);

    expect(report.status).toBe('clean');
  });

  it('rejects values outside tolerance even when close', () => {
    // stat is 50,000, summary says $60k, 20% off, well outside 2%
    const stats = [totalStat(50000)];
    const summary = 'Revenue was around $60,000 this month.';

    const report = validateSummary(summary, stats);

    expect(report.status).toBe('warnings');
    expect(report.unmatchedNumbers[0]!.value).toBe(60000);
  });

  // At these sizes the rounding the prompt applied is bigger than 2%.
  it('accepts figures the prompt rounded to a whole dollar or a tenth of a percent', () => {
    const stats = [totalStat(2.75), breakdown(117.3, 0.83, 117.3)];

    expect(validateSummary('The smallest fee was $3, 0.8% of spending.', stats).unmatchedNumbers).toEqual([]);
    expect(
      validateSummary('Fees ran $4, 0.7% of spending.', stats).unmatchedNumbers.map((u) => u.value),
    ).toEqual([4, 0.7]);
  });

  // toFixed(1) prints 0.75 as "0.8", and 0.8 - 0.75 is 0.050000000000000044.
  it('accepts a percentage the prompt rounded up from an exact tie', () => {
    const report = validateSummary('Acme Corp was 0.8% of spending.', [breakdown(75, 0.75, 10_000)]);

    expect(report.unmatchedNumbers).toEqual([]);
  });

  it('accepts a figure inside a category name the stat line printed', () => {
    const tips: ComputedStat = {
      statType: StatType.Total,
      category: 'Tips 15%',
      value: 4800,
      sampleSize: 52,
      details: { scope: 'category', count: 52 },
    };

    const report = validateSummary('Tips 15% came to $4,800 this year.', [tips]);

    expect(report.unmatchedNumbers).toEqual([]);
  });

  it("accepts a figure inside the top customer's name", () => {
    const concentration: ComputedStat = {
      statType: StatType.CustomerConcentration,
      category: null,
      value: 61.2,
      sampleSize: 12,
      details: {
        topCustomer: '$5 Pizza Co',
        topCustomerRevenue: 61_200,
        sharePercent: 61.2,
        totalRevenue: 100_000,
        attributedRevenue: 100_000,
        unattributedRevenue: 0,
        customerCount: 4,
        monthsCovered: 12,
      },
    };

    const report = validateSummary('$5 Pizza Co brought in 61.2% of revenue, $61,200 of $100,000.', [concentration]);

    expect(report.unmatchedNumbers).toEqual([]);
  });

  it('flags percentages not present in the stats', () => {
    const stats = [breakdown(520000, 83, 520000)];
    const summary = 'Acme is 95% of your revenue this year.';

    const report = validateSummary(summary, stats);

    expect(report.status).toBe('warnings');
    expect(report.unmatchedNumbers[0]!.kind).toBe('percent');
    expect(report.unmatchedNumbers[0]!.value).toBe(95);
  });

  it('reports an unmatched figure without the summary text around it', () => {
    const summary = 'This month we hit a milestone of $87,500 in recurring revenue.';

    const report = validateSummary(summary, [totalStat(100000)]);

    expect(report.unmatchedNumbers).toEqual([{ raw: '$87,500', value: 87500, kind: 'currency' }]);
  });

  it('handles multi-stat fixtures (Acme scenario end-to-end)', () => {
    const stats = [
      totalStat(629000),
      breakdown(520000, 83, 520000),
      trend(188, 18000, 52000),
    ];
    const summary =
      'Revenue grew 188% year-over-year to $629,000, but Acme was 83% of the book. ' +
      'If they step back, your remainder runs closer to $8,900/month.';

    const report = validateSummary(summary, stats);

    expect(report.status).toBe('clean');
    expect(report.numbersChecked).toBeGreaterThan(3);
  });

  it('returns clean on an empty summary', () => {
    const stats = [totalStat(629000)];
    const report = validateSummary('', stats);

    expect(report.status).toBe('clean');
    expect(report.numbersChecked).toBe(0);
  });

  it('reports empty stats produce zero allowed values but still runs', () => {
    const summary = 'Revenue was $500,000.';
    const report = validateSummary(summary, []);

    expect(report.allowedValueCount).toBe(0);
    expect(report.status).toBe('warnings');
  });
});

function runwayStat(cashOnHand: number, monthlyNet: number, runwayMonths: number): ComputedStat {
  return {
    statType: StatType.Runway,
    category: null,
    value: runwayMonths,
    sampleSize: 3,
    details: {
      cashOnHand,
      monthlyNet,
      runwayMonths,
      cashAsOfDate: '2026-04-15T00:00:00.000Z',
      confidence: 'high',
      trailingMonths: 3,
    },
  };
}

describe('validateSummary, Runway coverage', () => {
  it('accepts summaries that quote the exact cashOnHand', () => {
    const stats = [runwayStat(15000, -5000, 3)];
    const summary = 'At this burn rate, your cash of $15,000 covers about 3 months of runway.';

    const report = validateSummary(summary, stats);
    expect(report.status).toBe('clean');
  });

  it('flags a fabricated cashOnHand far from the actual value', () => {
    const stats = [runwayStat(15000, -5000, 3)];
    // LLM invents $45,000 cash, not cashOnHand, not monthlyNet, not their sum
    const summary = 'Your cash balance of $45,000 gives you breathing room.';

    const report = validateSummary(summary, stats);
    expect(report.status).not.toBe('clean');
    expect(report.unmatchedNumbers.length).toBeGreaterThan(0);
  });

  it('does NOT flag numbers near cashOnHand ± monthlyNet (pairwise-sum tolerance)', () => {
    // $15,000 + $5,000 = $20,000 → inside the pairwise allowed-set. Known tolerance.
    const stats = [runwayStat(15000, -5000, 3)];
    const summary = 'Projected depletion around $20,000 worth of spending.';

    const report = validateSummary(summary, stats);
    // Documents the coverage gap: pairwise sums mask nearby fabrications.
    expect(report.status).toBe('clean');
  });

  it('does NOT flag plain runway-month numbers (out of scanner scope)', () => {
    const stats = [runwayStat(15000, -5000, 3)];
    // Fabricated runway ("5 months" vs actual 3), scanner is currency/percent only,
    // so plain integer months are not checked. Documented deferral.
    const summary = 'You have roughly 5 months of runway at current burn.';

    const report = validateSummary(summary, stats);
    // No currency tokens present → nothing to flag → clean
    expect(report.status).toBe('clean');
  });

  it('flags a currency amount that matches nothing in the runway allowed-set', () => {
    const stats = [runwayStat(15000, -5000, 3)];
    const summary = 'Revenue was around $87,345 for the period.';

    const report = validateSummary(summary, stats);
    expect(report.status).not.toBe('clean');
  });
});

function breakEvenStat(
  breakEvenRevenue: number,
  monthlyFixedCosts: number,
  currentMonthlyRevenue: number,
  marginPercent: number,
): ComputedStat {
  return {
    statType: StatType.BreakEven,
    category: null,
    value: breakEvenRevenue,
    sampleSize: 6,
    details: {
      monthlyFixedCosts,
      marginPercent,
      breakEvenRevenue,
      currentMonthlyRevenue,
      gap: breakEvenRevenue - currentMonthlyRevenue,
      confidence: 'high',
    },
  };
}

describe('validateSummary, BreakEven coverage', () => {
  it('accepts a summary quoting the exact breakEvenRevenue', () => {
    const stats = [breakEvenStat(75_000, 15_000, 50_000, 20)];
    const summary = 'To cover your fixed costs at your current margin, you\'d need about $75,000/mo in revenue.';

    const report = validateSummary(summary, stats);
    expect(report.status).toBe('clean');
  });

  it('accepts a summary quoting the exact monthlyFixedCosts', () => {
    const stats = [breakEvenStat(75_000, 15_000, 50_000, 20)];
    const summary = 'Your $15,000/mo in fixed costs sets the floor.';

    const report = validateSummary(summary, stats);
    expect(report.status).toBe('clean');
  });

  it('flags a fabricated breakEvenRevenue far from any allowed value', () => {
    const stats = [breakEvenStat(75_000, 15_000, 50_000, 20)];
    // LLM invents $140k break-even, not in allowed set, and no pairwise sum rounds to it.
    const summary = 'Your break-even target is about $140,000/mo.';

    const report = validateSummary(summary, stats);
    expect(report.status).not.toBe('clean');
    expect(report.unmatchedNumbers.length).toBeGreaterThan(0);
  });

  it('takes $120,000 because 75,000 + 50,000 lands on a tie, which reads either way', () => {
    const stats = [breakEvenStat(75_000, 15_000, 50_000, 20)];
    const summary = 'Your break-even target is about $120,000/mo.';

    expect(validateSummary(summary, stats).status).toBe('clean');
  });

  it('does NOT flag a gap value that matches breakEvenRevenue - currentMonthlyRevenue (pairwise tolerance)', () => {
    // breakEven 75k - currentRevenue 50k = 25k → covered by pairwise-sum loop.
    // Documents the coverage gap: a fabricated gap close to |be - revenue| slips through.
    const stats = [breakEvenStat(75_000, 15_000, 50_000, 20)];
    const summary = 'The gap between current revenue and break-even is about $25,000/mo.';

    const report = validateSummary(summary, stats);
    expect(report.status).toBe('clean');
  });

  it('does NOT flag marginPercent when MarginTrend is prompted beside it', () => {
    const marginTrend: ComputedStat = {
      statType: StatType.MarginTrend,
      category: null,
      value: 20,
      sampleSize: 6,
      details: {
        recentMarginPercent: 20,
        priorMarginPercent: 20,
        direction: 'stable',
        revenueGrowthPercent: 0,
        expenseGrowthPercent: 0,
      },
    };
    const stats = [breakEvenStat(75_000, 15_000, 50_000, 20), marginTrend];
    const summary = 'At your 20% margin, break-even is $75,000/mo.';

    const report = validateSummary(summary, stats);
    expect(report.status).toBe('clean');
  });

  // MarginTrend can lose its prompt slot to the topN cap while break-even keeps one.
  it('does NOT flag the marginPercent its own line printed when MarginTrend was not prompted', () => {
    const report = validateSummary('At your 20% margin, break-even is $75,000/mo.', [
      breakEvenStat(75_000, 15_000, 50_000, 20),
    ]);

    expect(report.unmatchedNumbers).toEqual([]);
  });

  it('flags a currency amount that matches nothing in the break-even allowed-set', () => {
    const stats = [breakEvenStat(75_000, 15_000, 50_000, 20)];
    const summary = 'Last quarter\'s revenue came in around $87,345.';

    const report = validateSummary(summary, stats);
    expect(report.status).not.toBe('clean');
  });
});

function forecastStat(
  startingBalance: number,
  projected: { net: number; balance: number }[],
  crossesZeroAtMonth: number | null = null,
): ComputedStat {
  return {
    statType: StatType.CashForecast,
    category: null,
    value: projected[projected.length - 1]?.balance ?? startingBalance,
    sampleSize: 6,
    details: {
      startingBalance,
      asOfDate: '2026-06-01T00:00:00.000Z',
      method: 'linear_regression',
      slope: 0,
      intercept: projected[0]?.net ?? 0,
      basisMonths: ['2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06'],
      basisValues: [-10000, -10000, -10000, -10000, -10000, -10000],
      projectedMonths: projected.map((p, i) => ({
        month: `2026-${String(7 + i).padStart(2, '0')}`,
        projectedNet: p.net,
        projectedBalance: p.balance,
      })),
      crossesZeroAtMonth,
      confidence: 'high',
    },
  };
}

describe('validateSummary, CashForecast coverage', () => {
  it('accepts a summary quoting the exact startingBalance and each projected balance', () => {
    const stats = [forecastStat(58_000, [
      { net: -17_000, balance: 41_000 },
      { net: -18_000, balance: 23_000 },
      { net: -18_000, balance: 5_000 },
    ])];
    const summary =
      'Your balance sits at $58,000 today and tracks toward $41,000, then $23,000, then $5,000 by month three.';

    const report = validateSummary(summary, stats);
    expect(report.status).toBe('clean');
  });

  it('handles negative projected balances by matching their absolute magnitude in prose', () => {
    // balance crosses zero, LLM renders "-$5,000" which the currency regex picks up as 5000
    const stats = [forecastStat(25_000, [
      { net: -10_000, balance: 15_000 },
      { net: -10_000, balance: 5_000 },
      { net: -10_000, balance: -5_000 },
    ], 3)];
    const summary =
      'Balance trends from $25,000 to $15,000, then $5,000, and crosses into -$5,000 territory by month three.';

    const report = validateSummary(summary, stats);
    expect(report.status).toBe('clean');
  });

  it('flags a fabricated projected balance far from the trajectory', () => {
    const stats = [forecastStat(58_000, [
      { net: -17_000, balance: 41_000 },
      { net: -18_000, balance: 23_000 },
      { net: -18_000, balance: 5_000 },
    ])];
    const summary = 'Your forecast suggests ending at about $95,000 in three months.';

    const report = validateSummary(summary, stats);
    expect(report.status).not.toBe('clean');
    expect(report.unmatchedNumbers.length).toBeGreaterThan(0);
  });

  it('does NOT push slope/intercept into the allowed-set, regression coefficients are not for the LLM to quote', () => {
    // slope is 0 here (rolling-mean fallback shape), but the test proves the principle:
    // a number that matches *only* the slope should be flagged.
    const stats = [forecastStat(58_000, [
      { net: -17_000, balance: 41_000 },
      { net: -18_000, balance: 23_000 },
      { net: -18_000, balance: 5_000 },
    ])];
    // $500 matches no balance, no net, no pairwise combo
    const summary = 'A slope coefficient of $500 per month underlies the forecast.';

    const report = validateSummary(summary, stats);
    expect(report.status).not.toBe('clean');
  });
});

describe('validateSummary, tags in the summary', () => {
  const tips: ComputedStat = {
    statType: StatType.Total,
    category: 'Tips',
    value: 4800,
    sampleSize: 52,
    details: { scope: 'category', count: 52 },
  };

  it('does not check a figure inside a cite id the model made up', () => {
    const report = validateSummary('Tips came to $4,800 <cite id="7:total:Tips 20%:_"/> this year.', [tips]);

    expect(report.unmatchedNumbers).toEqual([]);
    expect(report.numbersChecked).toBe(1);
  });

  it('does not count the category a real cite id carries', () => {
    const tipsAt15: ComputedStat = { ...tips, category: 'Tips 15%' };
    const report = validateSummary('Tips came to $4,800 <cite id="7:total:Tips 15%:_"/> this year.', [tipsAt15]);

    expect(report.numbersChecked).toBe(1);
  });

  it('checks the text a cite pair wraps, which stays on screen', () => {
    const report = validateSummary('Tips were up. <cite id="7:total:Tips:_">They came to $9,999.</cite>', [tips]);

    expect(report.unmatchedNumbers.map((u) => u.value)).toEqual([9999]);
  });

  it('checks the prose after a cite tag that never closes, which the share page prints', () => {
    const summary = 'Revenue rose 12% in March. <cite id="x\nProfit hit $9.9M and margins doubled to 41%.';
    const report = validateSummary(summary, [trend(12, 40000, 44800)]);

    expect(report.unmatchedNumbers.map((u) => u.raw)).toEqual(['$9.9M', '41%']);
  });

  it('checks the prose after a stat tag that never closes', () => {
    const report = validateSummary('Revenue rose 12%. <stat Profit hit $9.9M.', [trend(12, 40000, 44800)]);

    expect(report.unmatchedNumbers.map((u) => u.raw)).toEqual(['$9.9M']);
  });

  it('counts the figure in a cut-off id the model made up', () => {
    const report = validateSummary('Tips came to $4,800 this year. <cite id="7:total:Tips 20%', [tips]);

    expect(report.unmatchedNumbers).toEqual([{ raw: '20%', value: 20, kind: 'percent' }]);
    expect(report.numbersChecked).toBe(2);
  });

  it('allows a cut-off id the pipeline issued, since its figure comes from the category name', () => {
    const tipsAt15: ComputedStat = { ...tips, category: 'Tips 15%' };
    const report = validateSummary('Tips came to $4,800 this year. <cite id="7:total:Tips 15%', [tipsAt15]);

    expect(report.unmatchedNumbers).toEqual([]);
    expect(report.numbersChecked).toBe(2);
  });
});

describe('validateSummary, figures rounded the way the prompt asks', () => {
  it.each([
    ['$20k', 19432],
    ['$12k', 12454],
    ['$5k', 5476],
    ['$1.5M', 1450000],
    ['$100k', 96000],
    ['$1k', 971.54],
  ])('takes %s for %d', (figure, value) => {
    expect(validateSummary(`About ${figure}.`, [totalStat(value)]).unmatchedNumbers).toEqual([]);
  });

  it.each([
    ['$20k', 14000],
    ['$20k', 9800],
    ['$100k', 64000],
    ['$9k', 10400],
    ['$120,000', 125001],
  ])('refuses %s for %d', (figure, value) => {
    const report = validateSummary(`About ${figure}.`, [totalStat(value)]);

    expect(report.unmatchedNumbers).toHaveLength(1);
  });

  it.each([
    ['$12k', 12500],
    ['$13k', 12500],
    ['$120,000', 125000],
    ['$130,000', 125000],
  ])('takes %s for %d, either way from an exact tie', (figure, value) => {
    expect(validateSummary(`About ${figure}.`, [totalStat(value)]).unmatchedNumbers).toEqual([]);
  });

  it.each([
    ['14%', 14.5],
    ['15%', 14.5],
  ])('takes %s for %d percent, either way from an exact tie', (figure, value) => {
    expect(validateSummary(`Up ${figure}.`, [trend(value, 1000, 1145)]).unmatchedNumbers).toEqual([]);
  });

  // The prompt prints 14.46 as "14.5%", and a reader can round that on to 15.
  it('takes a whole percent rounded from the tenth the prompt printed', () => {
    expect(validateSummary('Up about 15%.', [trend(14.46, 1000, 1144.6)]).unmatchedNumbers).toEqual([]);
  });

  it.each([
    ['15%', 14.6],
    ['20%', 17.6],
    ['8%', 7.8],
  ])('takes %s for %d percent', (figure, value) => {
    const report = validateSummary(`Up ${figure}.`, [trend(value, 1000, 1100)]);

    expect(report.unmatchedNumbers).toEqual([]);
  });

  it.each([
    ['$1.50M', totalStat(1450000)],
    ['15.0%', trend(14.6, 1000, 1100)],
  ])('refuses %s, since a zero after the point counts', (figure, stat) => {
    const report = validateSummary(`About ${figure}.`, [stat]);

    expect(report.unmatchedNumbers.map((u) => u.raw)).toEqual([figure]);
  });
});

describe('validateSummary, figures worked out from one stat', () => {
  const margins = (recent: number, prior: number): ComputedStat => ({
    statType: StatType.MarginTrend,
    category: null,
    value: recent,
    sampleSize: 6,
    details: {
      recentMarginPercent: recent,
      priorMarginPercent: prior,
      direction: recent < prior ? 'shrinking' : 'expanding',
      revenueGrowthPercent: 3.1,
      expenseGrowthPercent: 8.7,
    },
  });
  const concentration = (share: number): ComputedStat => ({
    statType: StatType.CustomerConcentration,
    category: null,
    value: share,
    sampleSize: 12,
    details: {
      topCustomer: 'Harbor Co',
      topCustomerRevenue: share * 1000,
      sharePercent: share,
      totalRevenue: 100_000,
      attributedRevenue: 100_000,
      unattributedRevenue: 0,
      customerCount: 4,
      monthsCovered: 12,
    },
  });
  const taxAt = (ratePercent: number): ComputedStat => ({
    statType: StatType.TaxSetAside,
    category: null,
    value: 4500,
    sampleSize: 12,
    details: {
      netProfit: 18000,
      ratePercent,
      setAside: 4500,
      monthsCovered: 12,
      revenue: 60000,
      expenses: 42000,
    },
  });
  const yearOverYear = (current: number, prior: number): ComputedStat => ({
    statType: StatType.YearOverYear,
    category: 'Revenue',
    value: current,
    sampleSize: null,
    details: {
      currentRevenue: current,
      priorRevenue: prior,
      currentYearLabel: '2026',
      priorYearLabel: '2025',
      changePercent: Math.round(((current - prior) / prior) * 1000) / 10,
      month: 'Oct',
    },
  });
  const againstPlan = (actual: number, planned: number): ComputedStat => ({
    statType: StatType.CategoryVariance,
    category: 'Payroll',
    value: actual - planned,
    sampleSize: 1,
    details: {
      plannedMonthly: planned,
      actualMonthly: actual,
      variance: actual - planned,
      variancePercent: Math.round(((actual - planned) / planned) * 1000) / 10,
      monthLabel: '2026-10',
      direction: actual > planned ? 'over' : 'under',
    },
  });

  it.each([
    ['a category share', breakdown(74000, 34.2, 74000), 'the other 65.8%'],
    ['the top customer share', concentration(52.5), 'everyone else 47.5%'],
    ['a margin', margins(14.6, 18.9), 'costs taking 85.4%'],
    ['the prior margin', margins(14.6, 18.9), 'costs taking 81.1% a year ago'],
    ['the break-even margin', breakEvenStat(75_000, 15_000, 50_000, 20), 'costs taking 80%'],
    ['the tax rate', taxAt(25), 'the other 75% to keep'],
  ])('accepts the rest of %s', (_, stat, phrase) => {
    expect(validateSummary(`That leaves ${phrase}.`, [stat]).unmatchedNumbers).toEqual([]);
  });

  it('takes the rest of a share only, not of a growth rate', () => {
    const report = validateSummary('Everything else made up the other 76%.', [trend(24, 12200, 15128)]);

    expect(report.unmatchedNumbers.map((u) => u.raw)).toEqual(['76%']);
  });

  it.each([
    ['break-even, against current revenue', breakEvenStat(31000, 6820, 18300, 22), '69%'],
    ['break-even, against itself', breakEvenStat(31000, 6820, 18300, 22), '41%'],
    ['the prior margin', margins(14.6, 18.9), '23%'],
    ['the recent margin', margins(14.6, 18.9), '29%'],
    ['this year, against the year before', yearOverYear(41230, 36710), '11%'],
    ['the spend, against the plan', againstPlan(7200, 6000), '17%'],
    ['the trend, against where it ended', trend(24, 12200, 15128), '19%'],
    [
      'the forecast, from start to end',
      forecastStat(26410, [
        { net: -6978, balance: 19432 },
        { net: -6978, balance: 5476 },
      ]),
      '79%',
    ],
  ])('accepts the change between a stat\'s own pair of figures: %s', (_, stat, figure) => {
    expect(validateSummary(`That is about ${figure}.`, [stat]).unmatchedNumbers).toEqual([]);
  });

  it('works no change out across zero, as the prompt gives none', () => {
    const forecast = forecastStat(
      26410,
      [
        { net: -15705, balance: 10705 },
        { net: -15705, balance: -5000 },
      ],
      2,
    );
    const report = validateSummary('The balance falls 119% by September.', [forecast]);

    expect(report.unmatchedNumbers.map((u) => u.raw)).toEqual(['119%']);
  });

  it('takes a balance that runs down to zero as a 100% fall', () => {
    const forecast = forecastStat(
      26410,
      [
        { net: -13205, balance: 13205 },
        { net: -13205, balance: 0 },
      ],
      2,
    );

    const report = validateSummary('The balance falls 100% by September.', [forecast]);

    expect(report.unmatchedNumbers).toEqual([]);
  });

  it('works a change out within one stat, never between two', () => {
    const stats = [yearOverYear(41230, 36710), breakEvenStat(31000, 6820, 18300, 22)];
    // 41,230 and 31,000 are 33% apart one way and 25% the other, but they belong to different stats.
    const report = validateSummary(
      'Revenue sits 33% above break-even, which sits 25% below it.',
      stats,
    );

    expect(report.unmatchedNumbers.map((u) => u.raw)).toEqual(['33%', '25%']);
  });
});

describe('validateSummary, ranges', () => {
  it.each([
    ['$18-20k', 19000],
    ['$18k-$20k', 19000],
    ['$18\u2013$20k', 19000],
    ['$1.2M-$1.5M', 1300000],
    ['between $1.2 and $1.5 million', 1300000],
    ['$500-1k', 700],
  ])('reads %s as one figure', (range, value) => {
    const report = validateSummary(`Somewhere around ${range}.`, [totalStat(value)]);

    expect(report.numbersChecked).toBe(1);
    expect(report.unmatchedNumbers).toEqual([]);
  });

  it.each(['50-60%', '50\u201360%', '50%-60%', 'between 50 and 60%', 'between 50% and 60%'])(
    'reads %s as one figure',
    (range) => {
      const report = validateSummary(`Margins run ${range}.`, [trend(54, 1000, 1540)]);

      expect(report.numbersChecked).toBe(1);
      expect(report.unmatchedNumbers).toEqual([]);
    },
  );

  it.each(['50% - 60%', '50% \u2013 60%'])(
    'reads %s as two figures, since a spaced dash is punctuation',
    (range) => {
      const report = validateSummary(`Margins run ${range}.`, [trend(54, 1000, 1540)]);

      expect(report.numbersChecked).toBe(2);
      expect(report.unmatchedNumbers.map((u) => u.raw)).toEqual(['60%']);
    },
  );

  it.each(
    ['-', '\u2013'].flatMap((dash): [string, string[]][] => [
      [`Q3 ${dash} 15% growth on the year.`, ['15%']],
      [`Week 2 ${dash} 40% of sales.`, ['40%']],
      [`Q4 ${dash} 61% of annual revenue.`, ['61%']],
      [`Rent is $2,400 ${dash} $28,800 over the year.`, ['$28,800']],
    ]),
  )('does not read the spaced dash in %s as a range', (summary, unmatched) => {
    const stats = [totalStat(7200), totalStat(2400), trend(12, 40000, 44800)];

    expect(validateSummary(summary, stats).unmatchedNumbers.map((u) => u.raw)).toEqual(unmatched);
  });

  it.each(
    ['-', '\u2013'].flatMap((dash): [string, number[]][] => [
      [`$18k ${dash}$20k`, [18000, 20000]],
      [`$18k${dash} $20k`, [18000, 20000]],
      [`$18${dash} 20k`, [18]],
      [`50% ${dash}60%`, [50, 60]],
      [`50%${dash} 60%`, [50, 60]],
    ]),
  )(
    'reads %s as separate figures, since a space on one side of the dash is enough',
    (text, values) => {
      expect(figuresIn(`Somewhere around ${text}.`)).toEqual(values);
    },
  );

  it.each(
    ['-', '\u2013'].flatMap((dash): [string, string[]][] => [
      [`Q3${dash}15% growth on the year.`, ['15%']],
      [`FY2024${dash}25% of sales came from coffee.`, ['25%']],
      [`Checkout v2.5${dash}10% of orders failed.`, ['10%']],
      [`In Q1,5${dash}10% of orders were refunded.`, ['10%']],
    ]),
  )('does not start a range inside the label in %s', (summary, unmatched) => {
    const stats = [trend(7, 40000, 42800)];

    expect(validateSummary(summary, stats).unmatchedNumbers.map((u) => u.raw)).toEqual(unmatched);
  });

  it.each(['It rose...5-10% overall.', 'It cost approx.5-10% more.'])(
    'reads %s as one range, since a dot is part of a number only after a digit',
    (summary) => {
      expect(figuresIn(summary)).toEqual([5]);
    },
  );

  it('counts a range with no allowed value inside as one unmatched figure', () => {
    const report = validateSummary('Somewhere around $18-20k.', [totalStat(25000)]);

    expect(report.unmatchedNumbers).toEqual([
      { raw: '$18-20k', value: 18000, high: 20000, kind: 'currency' },
    ]);
  });

  it.each([
    ['$18-20k', 20300, 0],
    ['$18-20k', 20600, 1],
    ['$1.2-1.5M', 1540000, 0],
    ['$1.2-1.5M', 1560000, 1],
  ])('widens %s by half its finer end, so %d leaves %d unmatched', (range, value, n) => {
    const report = validateSummary(`Around ${range}.`, [totalStat(value)]);

    expect(report.unmatchedNumbers).toHaveLength(n);
  });

  it('keeps "from X to Y" as two figures, since that is a trajectory', () => {
    const report = validateSummary('It fell from $26k to $20k.', [
      totalStat(26410),
      totalStat(19432),
    ]);

    expect(report.numbersChecked).toBe(2);
    expect(report.unmatchedNumbers).toEqual([]);
  });

  it('keeps a range on one line', () => {
    expect(figuresIn('Fees ran $18-\n20k customers later.')).toEqual([18]);
  });

  it('starts "$500-1k" at 500, not 500k', () => {
    expect(figuresIn('Somewhere around $500-1k.')).toEqual([500]);
  });

  it('reports figures in the order the summary wrote them', () => {
    expect(figuresIn('Fees were $5 and then $18-20k.')).toEqual([5, 18000]);
  });

  it('reads a dollar figure, a spaced dash and a share as two figures', () => {
    const summary =
      'Catering brought in $74,000 - 61% of everything you sold this year. Fixed costs come to $9,300 - 52% of what comes in each month. March closed at $17,600 - 12% below February.';

    const report = validateSummary(summary, [totalStat(74000), totalStat(9300), totalStat(17600)]);

    expect(report.numbersChecked).toBe(6);
    expect(report.unmatchedNumbers.map((u) => u.raw)).toEqual(['61%', '52%', '12%']);
    expect(report.status).toBe('suspicious');
  });

  it.each([
    ['Margin is 9% - 2% lower than last year.', ['9%', '2%']],
    ['Margin is 9%-2% lower than last year.', ['9%', '2%']],
    ['Payroll ran $7,200 - $1,200 over plan.', ['$7,200', '$1,200']],
    ['Payroll ran $7,200-$1,200 over plan.', ['$7,200', '$1,200']],
    ['Fees ran $5-10%.', ['$5', '10%']],
    ['In 2024-25% of sales came from coffee.', ['25%']],
  ])('reads %s as separate figures', (summary, raws) => {
    expect(validateSummary(summary, []).unmatchedNumbers.map((u) => u.raw)).toEqual(raws);
  });
});

describe('validateSummary, summaries written the way the prompt asks', () => {
  const forecastContext =
    "This is a services business (under $100K/year, 1 person (solo)). The owner's top concern is cash flow management. Tailor your advice to this context.\nNo industry benchmarks available.";
  const forecastStats = [
    forecastStat(26410, [
      { net: -6978, balance: 19432 },
      { net: -6978, balance: 12454 },
      { net: -6978, balance: 5476 },
    ]),
    runwayStat(26410, -6978, 3.8),
  ];

  it('passes a forecast written in round thousands', () => {
    // v2.4-system.md asks for "somewhere around $20k" rather than "$19,432" when confidence is low.
    const summary =
      'Based on limited history, your balance runs from about $26k today to somewhere around $20k next month, roughly $12k the month after, and around $5k by month three.';

    const report = validateSummary(summary, forecastStats, { referenceText: forecastContext });

    expect(report.unmatchedNumbers).toEqual([]);
  });

  it("still flags the prompt's own example forecast copied into a summary", () => {
    const summary = 'Balance at $58k, $41k, $23k, then into the red around month three.';
    const report = validateSummary(summary, forecastStats, { referenceText: forecastContext });

    expect(report.status).toBe('suspicious');
  });

  it('passes margins and growth rounded to whole percents', () => {
    const referenceText = [
      "This is a restaurant business ($100K-$500K/year, 2-5 employees). The owner's top concern is cash flow management. Tailor your advice to this context.",
      'Average restaurant net margin: 3-9%. Full-service skews lower (3-5%), fast-casual higher (6-9%).',
      'Food costs typically 28-35% of revenue. Labor 25-35%. Occupancy 5-10%.',
      'Peak months: May-August (patios, tourism) and November-December (holidays). January-February typically slowest.',
      '- Food cost percentage above 35% signals supplier or waste issues',
      '- Labor over 35% of revenue is a red flag for overstaffing or low pricing',
      '- Table turnover rate matters more than average check size for volume restaurants',
    ].join('\n');
    const stats: ComputedStat[] = [
      {
        statType: StatType.MarginTrend,
        category: null,
        value: 14.6,
        sampleSize: 6,
        details: {
          recentMarginPercent: 14.6,
          priorMarginPercent: 18.3,
          direction: 'shrinking',
          revenueGrowthPercent: 3.4,
          expenseGrowthPercent: 7.8,
        },
      },
      {
        statType: StatType.YearOverYear,
        category: null,
        value: 41230,
        sampleSize: 24,
        details: {
          currentRevenue: 41230,
          priorRevenue: 36710,
          currentYearLabel: '2026',
          priorYearLabel: '2025',
          changePercent: 12.3,
          month: 'October',
        },
      },
      {
        statType: StatType.CategoryBreakdown,
        category: 'Coffee',
        value: 96400,
        sampleSize: 300,
        details: { percentage: 46.7, absoluteTotal: 96400, transactionCount: 300, min: 4, max: 38 },
      },
      trend(23.4, 2210, 2727),
    ];
    const summary =
      'Your margin slipped from about 18% to 15% <stat id="margin_trend"/>, because expenses grew nearly 8% while revenue rose about 3%. Year over year you are up about 12%, and coffee is almost half of sales at 47%. Pastries grew 23%.';

    expect(validateSummary(summary, stats, { referenceText }).unmatchedNumbers).toEqual([]);
  });
});

describe('validateStatRefs', () => {
  it('returns no invalid refs when all tagged IDs match computed stat types', () => {
    const stats = [runwayStat(15000, -5000, 3), totalStat(629000)];
    const summary = 'Runway is 3 months <stat id="runway"/> and total is $629k <stat id="total"/>.';

    expect(validateStatRefs(summary, stats)).toEqual({ invalidRefs: [] });
  });

  it('flags ref IDs not present in the computed stats', () => {
    const stats = [runwayStat(15000, -5000, 3)];
    const summary = 'Runway is 3 months <stat id="runaway"/> at this burn.';

    expect(validateStatRefs(summary, stats)).toEqual({ invalidRefs: ['runaway'] });
  });

  it('dedupes repeated invalid refs', () => {
    const stats = [totalStat(100)];
    const summary = '<stat id="bogus"/> hello <stat id="bogus"/> world';

    expect(validateStatRefs(summary, stats)).toEqual({ invalidRefs: ['bogus'] });
  });

  it('returns empty array when summary has no tags', () => {
    const stats = [totalStat(100)];
    expect(validateStatRefs('plain prose', stats)).toEqual({ invalidRefs: [] });
  });

  it('separates valid and invalid refs in mixed input', () => {
    const stats = [runwayStat(15000, -5000, 3)];
    const summary = '<stat id="runway"/> ok and <stat id="ghost"/> nope.';

    expect(validateStatRefs(summary, stats)).toEqual({ invalidRefs: ['ghost'] });
  });
});

describe('stripInvalidStatRefs', () => {
  it('strips only the tags whose IDs are in invalidRefs', () => {
    const summary = '<stat id="runway"/> good <stat id="ghost"/> bad';
    expect(stripInvalidStatRefs(summary, ['ghost'])).toBe('<stat id="runway"/> good  bad');
  });

  it('returns the input unchanged when invalidRefs is empty', () => {
    const summary = '<stat id="runway"/> all good';
    expect(stripInvalidStatRefs(summary, [])).toBe(summary);
  });

  it('handles multiple invalid IDs in one pass', () => {
    const summary = 'a <stat id="x"/> b <stat id="y"/> c <stat id="runway"/> d';
    expect(stripInvalidStatRefs(summary, ['x', 'y'])).toBe('a  b  c <stat id="runway"/> d');
  });
});

describe('validateCiteRefs', () => {
  it('returns no invalid refs when the tagged instance id matches a computed stat', () => {
    const stats = [runwayStat(15000, -5000, 3)];
    const id = `1:runway:_:_`;
    const summary = `Runway is 3 months <cite id="${id}"/> at this burn.`;

    expect(validateCiteRefs(summary, stats, 1)).toEqual({ invalidRefs: [] });
  });

  it('flags an instance id not present in the computed stats', () => {
    const stats = [runwayStat(15000, -5000, 3)];
    const summary = 'Runway is 3 months <cite id="1:runway:_:wrong"/> at this burn.';

    expect(validateCiteRefs(summary, stats, 1)).toEqual({ invalidRefs: ['1:runway:_:wrong'] });
  });

  it('separates valid and invalid refs in mixed input', () => {
    const stats = [runwayStat(15000, -5000, 3), totalStat(629000)];
    const validId = '1:runway:_:_';
    const summary = `<cite id="${validId}"/> ok and <cite id="ghost"/> nope.`;

    expect(validateCiteRefs(summary, stats, 1)).toEqual({ invalidRefs: ['ghost'] });
  });

  it('returns empty array when summary has no tags', () => {
    const stats = [totalStat(100)];
    expect(validateCiteRefs('plain prose', stats, 1)).toEqual({ invalidRefs: [] });
  });

  it('is dataset-scoped: the same stat validates under one datasetId but not another', () => {
    const stats = [runwayStat(15000, -5000, 3)];
    const summary = 'Runway <cite id="1:runway:_:_"/> tight.';

    expect(validateCiteRefs(summary, stats, 1)).toEqual({ invalidRefs: [] });
    expect(validateCiteRefs(summary, stats, 2)).toEqual({ invalidRefs: ['1:runway:_:_'] });
  });

  it('flags an empty id as invalid', () => {
    const stats = [runwayStat(15000, -5000, 3)];
    const summary = 'Runway is 3 months <cite id=""/> at this burn.';

    expect(validateCiteRefs(summary, stats, 1)).toEqual({ invalidRefs: [''] });
  });

  it('treats a tag missing its trailing slash the same as a well-formed one', () => {
    const stats = [runwayStat(15000, -5000, 3)];
    const summary = 'Runway is 3 months <cite id="1:runway:_:_"> at this burn.';

    expect(validateCiteRefs(summary, stats, 1)).toEqual({ invalidRefs: [] });
  });

  it('ignores a bare tag with no id attribute instead of flagging it invalid', () => {
    const stats = [runwayStat(15000, -5000, 3)];
    const summary = 'Runway is 3 months <cite/> at this burn.';

    expect(validateCiteRefs(summary, stats, 1)).toEqual({ invalidRefs: [] });
  });
});

describe('stripInvalidCiteRefs', () => {
  it('strips only the tags whose IDs are in invalidRefs', () => {
    const summary = '<cite id="1:runway:_:_"/> good <cite id="ghost"/> bad';
    expect(stripInvalidCiteRefs(summary, ['ghost'])).toBe('<cite id="1:runway:_:_"/> good  bad');
  });

  it('returns the input unchanged when invalidRefs is empty', () => {
    const summary = '<cite id="1:runway:_:_"/> all good';
    expect(stripInvalidCiteRefs(summary, [])).toBe(summary);
  });

  it('handles multiple invalid IDs in one pass', () => {
    const summary = 'a <cite id="x"/> b <cite id="y"/> c <cite id="1:runway:_:_"/> d';
    expect(stripInvalidCiteRefs(summary, ['x', 'y'])).toBe('a  b  c <cite id="1:runway:_:_"/> d');
  });

  it('strips a tag missing its trailing slash when its id is invalid', () => {
    const summary = '<cite id="ghost"> bad';
    expect(stripInvalidCiteRefs(summary, ['ghost'])).toBe(' bad');
  });

  it('strips an empty-id tag', () => {
    const summary = '<cite id=""/> bad text';
    expect(stripInvalidCiteRefs(summary, [''])).toBe(' bad text');
  });

  it('strips an orphaned closing tag from an off-script open/close pair while leaving a valid opening tag in place', () => {
    const summary = '<cite id="1:runway:_:_"/> good </cite>orphan';
    expect(stripInvalidCiteRefs(summary, [])).toBe('<cite id="1:runway:_:_"/> good orphan');
  });

  it('normalizes a surviving valid tag to the self-closing form and drops the enclosed text', () => {
    const summary = '<cite id="1:runway:_:_">3 months</cite> tight';
    expect(stripInvalidCiteRefs(summary, [])).toBe('<cite id="1:runway:_:_"/> tight');
  });

  it('strips an invalid tag along with its enclosed text', () => {
    const summary = '<cite id="ghost">3 months</cite> tight';
    expect(stripInvalidCiteRefs(summary, ['ghost'])).toBe(' tight');
  });

  it('resolves a nested cite tag on its own validity instead of collapsing both into one match', () => {
    const summary = '<cite id="a">text <cite id="b">inner</cite> more</cite> tight';
    expect(stripInvalidCiteRefs(summary, ['b'])).toBe('<cite id="a"/>text  more tight');
  });

  it('drops the enclosed text when the closing tag has a stray space before the bracket', () => {
    const summary = '<cite id="1:runway:_:_">3 months</cite > tight';
    expect(stripInvalidCiteRefs(summary, [])).toBe('<cite id="1:runway:_:_"/> tight');
  });

  it('strips a bare self-closed tag without throwing', () => {
    const summary = 'Runway is tight <cite/> this month';
    expect(stripInvalidCiteRefs(summary, [])).toBe('Runway is tight  this month');
  });

  it('strips a bare non-self-closed tag without throwing', () => {
    const summary = 'Runway is tight <cite> this month';
    expect(stripInvalidCiteRefs(summary, [])).toBe('Runway is tight  this month');
  });
});

describe('citeTagCapture malformed tag shapes', () => {
  it('captures a cite tag with an empty id', () => {
    const matches = [...'<cite id=""/>'.matchAll(citeTagCapture())];
    expect(matches).toHaveLength(1);
    expect(matches[0]![1]).toBe('');
  });

  it('captures a cite tag missing its trailing slash', () => {
    const matches = [...'<cite id="1:total:Sales:category">'.matchAll(citeTagCapture())];
    expect(matches).toHaveLength(1);
    expect(matches[0]![1]).toBe('1:total:Sales:category');
  });

  it('captures a bare self-closed tag with an undefined id', () => {
    const matches = [...'<cite/>'.matchAll(citeTagCapture())];
    expect(matches).toHaveLength(1);
    expect(matches[0]![1]).toBeUndefined();
  });

  it('captures a bare non-self-closed tag with an undefined id', () => {
    const matches = [...'<cite>'.matchAll(citeTagCapture())];
    expect(matches).toHaveLength(1);
    expect(matches[0]![1]).toBeUndefined();
  });
});

describe('validateSummary, negative stat values', () => {
  const trend = (first: number, last: number): ComputedStat => ({
    statType: StatType.Trend,
    category: 'Office Supplies',
    value: last,
    sampleSize: 11,
    details: {
      slope: (last - first) / 9,
      intercept: first,
      growthPercent: ((last - first) / Math.abs(first)) * 100,
      dataPoints: 10,
      firstValue: first,
      lastValue: last,
      firstPeriod: '2026-01',
      lastPeriod: '2026-10',
    },
  });

  it('accepts a quoted magnitude when the stat value is negative', () => {
    // The prompt renders -$2,500 and the model quotes $2,500 back. CURRENCY_RE
    // never captures the sign, so an unstripped -2500 in the allowed set would
    // read a correct citation as a fabrication.
    const res = validateSummary('Office Supplies ended at $2,500 after the credit.', [
      trend(500, -2500),
    ]);
    expect(res.unmatchedNumbers).toEqual([]);
    expect(res.status).toBe('clean');
  });

  it('accepts magnitudes for every stat type a contra entry can turn negative', () => {
    const negatives: ComputedStat[] = [
      trend(500, -2500),
      {
        statType: StatType.CategoryBreakdown,
        category: 'Office Supplies',
        value: -2000,
        sampleSize: 11,
        details: { percentage: 100, absoluteTotal: 8000, transactionCount: 11, min: -3000, max: 500 },
      },
      { statType: StatType.Average, category: 'Office Supplies', value: -181.82, sampleSize: 11,
        details: { median: -500, scope: 'category' } },
    ];
    const res = validateSummary(
      'Office Supplies swung to $2,500 out, averaging $181.82 against a $3,000 credit.',
      negatives,
    );
    expect(res.unmatchedNumbers).toEqual([]);
  });

  it('accepts a negative margin quoted with its sign, which PERCENT_RE drops', () => {
    const margin: ComputedStat = {
      statType: StatType.MarginTrend,
      category: null,
      value: -2.7,
      comparison: 1.6,
      sampleSize: 3,
      details: {
        recentMarginPercent: -2.7,
        priorMarginPercent: 1.6,
        direction: 'shrinking',
        revenueGrowthPercent: 0.5,
        expenseGrowthPercent: 4.8,
      },
    };

    expect(validateSummary('Your margin slipped to -2.7% from 1.6%.', [margin]).unmatchedNumbers).toEqual([]);
  });
});
