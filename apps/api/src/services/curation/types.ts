import { z } from 'zod';

export const StatType = {
  Total: 'total',
  Average: 'average',
  Trend: 'trend',
  Anomaly: 'anomaly',
  CategoryBreakdown: 'category_breakdown',
  YearOverYear: 'year_over_year',
  MarginTrend: 'margin_trend',
  SeasonalProjection: 'seasonal_projection',
  CashFlow: 'cash_flow',
  Runway: 'runway',
  BreakEven: 'break_even',
  CashForecast: 'cash_forecast',
  CategoryVariance: 'category_variance',
  TaxSetAside: 'tax_set_aside',
  CustomerConcentration: 'customer_concentration',
} as const;

export type StatType = (typeof StatType)[keyof typeof StatType];

// typed detail shapes per stat, the contract between computation and scoring layers

export interface TotalDetails {
  scope: string;
  count: number;
}

export interface AverageDetails {
  scope: string;
  median: number;
}

export interface TrendDetails {
  slope: number;
  intercept: number;
  growthPercent: number;
  dataPoints: number;
  firstValue: number;
  lastValue: number;
  // Required, not optional. Every other dated stat renders its period and this
  // one did not, so the model could not tell whether a trend overlapped a dated
  // anomaly, and the faithfulness judge correctly rejected every sentence that
  // assumed it did. An optional field with a formatter fallback would let any
  // new construction site silently reproduce that. YYYY-MM, matching
  // AnomalyDetails.period.
  firstPeriod: string;
  lastPeriod: string;
}

export interface AnomalyDetails {
  direction: 'above' | 'below';
  zScore: number;
  iqrBounds: { lower: number; upper: number };
  deviation: number;
  // Nothing else in an anomaly is temporal, so without this the model reads two
  // categories' outliers as concurrent when they are months apart. Format is
  // monthKey's, YYYY-MM.
  period: string;
}

export interface CategoryBreakdownDetails {
  percentage: number;
  absoluteTotal: number;
  transactionCount: number;
  min: number;
  max: number;
}

// Plan versus actual for one category, for the month named by monthLabel.
// actualMonthly is one month's spend rather than the dataset total, because the
// plan the owner set is a monthly figure and comparing it to a range total would
// be arithmetic nobody asked for.
//
// `direction` carries its own vocabulary rather than a shared up/down, matching
// the three detail shapes that already declare one. See ADR 0003.
export interface CategoryVarianceDetails {
  plannedMonthly: number;
  actualMonthly: number;
  variance: number;
  variancePercent: number;
  monthLabel: string;
  direction: 'over' | 'under' | 'on_plan';
}

export interface YearOverYearDetails {
  // Revenue dollars for the month, not years. The years are the two Label
  // fields. These were called currentYear/priorYear until 2026-10-24, which
  // made statInstanceId's year-over-year discriminator read as a dollar
  // amount while looking like a year.
  currentRevenue: number;
  priorRevenue: number;
  currentYearLabel: string;
  priorYearLabel: string;
  changePercent: number;
  month: string;
}

export interface MarginTrendDetails {
  recentMarginPercent: number;
  priorMarginPercent: number;
  direction: 'expanding' | 'shrinking' | 'stable';
  revenueGrowthPercent: number;
  expenseGrowthPercent: number;
}

export interface SeasonalProjectionDetails {
  projectedMonth: string;
  projectedAmount: number;
  basisMonths: string[];
  basisValues: number[];
  confidence: 'high' | 'moderate' | 'low';
}

// Net cash flow over a trailing window. Negative = burning, positive = surplus.
// MonthlyNet is signed, the prompt layer interprets direction for the owner.
// `break_even` isn't emitted, computation.ts applies a 5%-of-avg-revenue
// suppression band (see `0.05 * avgMonthlyRevenue` in computeCashFlow) that
// returns [] instead of labeling the stat break-even, so the literal is
// intentionally absent from the union.
export interface CashFlowDetails {
  monthlyNet: number;
  trailingMonths: number;
  direction: 'burning' | 'surplus';
  monthsBurning: number;
  recentMonths: { month: string; revenue: number; expenses: number; net: number }[];
}

// Runway in months at current burn. Only emitted when CashFlow.direction === 'burning'
// AND owner has provided a fresh cashOnHand. Confidence softens framing on stale data.
export interface RunwayFinancials {
  cashOnHand?: number;
  cashAsOfDate?: string;
  monthlyFixedCosts?: number;
  taxSetAsidePercent?: number;
}

export interface RunwayDetails {
  cashOnHand: number;
  monthlyNet: number; // signed, will be negative (burning)
  runwayMonths: number;
  cashAsOfDate: string; // ISO
  confidence: 'high' | 'moderate' | 'low';
  trailingMonths: number; // window the underlying CashFlowStat was built on
}

// Monthly revenue needed to cover fixed costs at the current margin. Emitted only
// when MarginTrend is present, fixed costs are set, and margin is at least 2%.
// `gap` is signed, positive means revenue is below break-even (still burning);
// negative means revenue already covers fixed costs.
// Arithmetic on the owner's own two numbers: their stated rate against their
// own net profit. Deliberately not a recommendation and not a jurisdiction
// lookup. The product never says "you should", and a rate it inferred would be
// exactly that, so the rate is always the one the owner typed.
export interface TaxSetAsideDetails {
  netProfit: number;
  ratePercent: number;
  setAside: number;
  monthsCovered: number;
  // Reported so the audit drawer can show the arithmetic rather than a figure
  // the reader has to take on trust.
  revenue: number;
  expenses: number;
}

export interface BreakEvenDetails {
  monthlyFixedCosts: number;
  marginPercent: number;
  breakEvenRevenue: number;
  currentMonthlyRevenue: number;
  gap: number;
  confidence: 'high' | 'moderate' | 'low';
}

// One projected month in the cash-flow forecast. `projectedNet` is the regression's
// prediction for net cash flow in that month; `projectedBalance` is the cumulative
// running balance starting from today's cashOnHand.
export interface ProjectedMonth {
  month: string; // YYYY-MM
  projectedNet: number;
  projectedBalance: number;
}

// Three-month forward cash forecast. Linear regression on recent net change,
// with a rolling-mean fallback when the regression is degenerate (flat input).
// `crossesZeroAtMonth` is 1-indexed, the first projected month where the running
// balance dips below zero, or null when balance holds across the window.
export interface CashForecastDetails {
  startingBalance: number;
  asOfDate: string; // ISO
  method: 'linear_regression' | 'rolling_mean';
  slope: number;
  intercept: number;
  basisMonths: string[];
  basisValues: number[];
  projectedMonths: ProjectedMonth[];
  crossesZeroAtMonth: number | null;
  confidence: 'high' | 'moderate' | 'low';
}

interface BaseComputedStat {
  category: string | null;
  value: number;
  comparison?: number;
  // Observations backing the stat: period count for regression types, row
  // count for totals, transaction count for breakdowns/anomalies. Null only
  // when there's no single meaningful n (year_over_year, a two-total compare).
  sampleSize: number | null;
}

export interface TotalStat extends BaseComputedStat {
  statType: 'total';
  details: TotalDetails;
}

export interface AverageStat extends BaseComputedStat {
  statType: 'average';
  details: AverageDetails;
}

export interface TrendStat extends BaseComputedStat {
  statType: 'trend';
  details: TrendDetails;
}

export interface AnomalyStat extends BaseComputedStat {
  statType: 'anomaly';
  details: AnomalyDetails;
}

export interface CategoryBreakdownStat extends BaseComputedStat {
  statType: 'category_breakdown';
  details: CategoryBreakdownDetails;
}

export interface YearOverYearStat extends BaseComputedStat {
  statType: 'year_over_year';
  details: YearOverYearDetails;
}

export interface MarginTrendStat extends BaseComputedStat {
  statType: 'margin_trend';
  details: MarginTrendDetails;
}

export interface SeasonalProjectionStat extends BaseComputedStat {
  statType: 'seasonal_projection';
  details: SeasonalProjectionDetails;
}

export interface CashFlowStat extends BaseComputedStat {
  statType: 'cash_flow';
  details: CashFlowDetails;
}

export interface RunwayStat extends BaseComputedStat {
  statType: 'runway';
  details: RunwayDetails;
}

export interface BreakEvenStat extends BaseComputedStat {
  statType: 'break_even';
  details: BreakEvenDetails;
}

// The share figure is a floor on the customer's real share, not an estimate:
// the denominator is total revenue including rows that carry no counterparty, so
// unattributed revenue can only move the true number up. attributedRevenue and
// unattributedRevenue are both reported because the gap between them is what the
// suppression rule turns on, and a reader asking "how sure is this" is really
// asking about that gap.
export interface CustomerConcentrationDetails {
  topCustomer: string;
  topCustomerRevenue: number;
  sharePercent: number;
  totalRevenue: number;
  attributedRevenue: number;
  unattributedRevenue: number;
  customerCount: number;
  monthsCovered: number;
}

export interface CustomerConcentrationStat extends BaseComputedStat {
  statType: 'customer_concentration';
  details: CustomerConcentrationDetails;
}

export interface TaxSetAsideStat extends BaseComputedStat {
  statType: 'tax_set_aside';
  details: TaxSetAsideDetails;
}

export interface CategoryVarianceStat extends BaseComputedStat {
  statType: 'category_variance';
  details: CategoryVarianceDetails;
}

export interface CashForecastStat extends BaseComputedStat {
  statType: 'cash_forecast';
  details: CashForecastDetails;
}

export type ComputedStat =
  | TotalStat
  | AverageStat
  | TrendStat
  | AnomalyStat
  | CategoryBreakdownStat
  | YearOverYearStat
  | MarginTrendStat
  | SeasonalProjectionStat
  | CashFlowStat
  | RunwayStat
  | BreakEvenStat
  | CashForecastStat
  | CategoryVarianceStat
  | TaxSetAsideStat
  | CustomerConcentrationStat;

// Citation target for the audit drawer and NL Q&A: a ComputedStat with a stable instance id.
// The id is derived (see statInstanceId in computation.ts), never stored on ComputedStat itself.
export type IdentifiedStat = ComputedStat & { id: string };

export interface ScoredInsight {
  stat: ComputedStat;
  score: number;
  breakdown: {
    novelty: number;
    actionability: number;
    specificity: number;
  };
}

export const scoringConfigSchema = z.object({
  version: z.string(),
  topN: z.number().int().positive(),
  weights: z.object({
    novelty: z.number().min(0).max(1),
    actionability: z.number().min(0).max(1),
    specificity: z.number().min(0).max(1),
  }).refine(
    (w) => Math.abs(w.novelty + w.actionability + w.specificity - 1.0) < 0.001,
    { message: 'Weights must sum to 1.0' },
  ),
  thresholds: z.object({
    anomalyZScore: z.number().positive(),
    trendMinDataPoints: z.number().int().min(2),
    significantChangePercent: z.number().positive(),
  }),
});

export type ScoringConfig = z.infer<typeof scoringConfigSchema>;

export const transparencyMetadataSchema = z.object({
  statTypes: z.array(z.string()),
  categoryCount: z.number(),
  insightCount: z.number(),
  scoringWeights: z.object({
    novelty: z.number(),
    actionability: z.number(),
    specificity: z.number(),
  }),
  promptVersion: z.string(),
  generatedAt: z.string(),
  // default(0), not a bare required number: this parses every ai_summaries row
  // written before the thin-stat gate existed, where 0 is also the true
  // answer, nothing could have been suppressed by a gate that did not exist yet.
  suppressedForSampleSize: z.number().default(0),
});

export type TransparencyMetadata = z.infer<typeof transparencyMetadataSchema>;

// Split into system + user so the system half can be sent with prompt-cache
// control on Anthropic. Older single-file templates (v1-v1.5, v1-digest) load
// entirely into `user` with `system: ''`, the LlmProvider treats empty
// system as "no caching, send only user message".
export interface AssembledContext {
  system: string;
  user: string;
  metadata: TransparencyMetadata;
  // The stats actually rendered into statSummaries, post sample-size gate.
  // Tier 2 validators (validateStatRefs/validateCiteRefs/validateSummary)
  // must build their whitelist from this, not from the caller's full
  // candidate pool, or a suppressed stat's id still passes as grounded.
  promptedStats: ComputedStat[];
  // The business context and benchmarks as injected, for validateSummary's referenceText.
  referenceText: string;
}
