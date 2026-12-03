import {
  statTagCapture,
  statTagGlobal,
  statTagOpenFragment,
  citeTagCapture,
  citeTagGlobal,
  citeClosingTagGlobal,
  citeTagEnclosedGlobal,
  citeTagOpenFragment,
  citeClosingTagOpenFragment,
  stripAllDisplayTags,
} from 'shared/constants';
import { statInstanceId } from './computation.js';
import type { ComputedStat } from './types.js';
import { StatType } from './types.js';

export interface UnmatchedNumber {
  raw: string;
  value: number;
  kind: 'currency' | 'percent';
  context: string;
}

export interface ValidationReport {
  status: 'clean' | 'warnings' | 'suspicious';
  unmatchedNumbers: UnmatchedNumber[];
  numbersChecked: number;
  allowedValueCount: number;
}

export interface ValidateOptions {
  tolerancePercent?: number;
  warningThreshold?: number;
  suspiciousThreshold?: number;
  // The business context and industry benchmarks exactly as the prompt carried
  // them. The model is told to compare against the benchmarks, so their figures
  // are quotable.
  referenceText?: string;
}

// suffix negative-lookahead prevents "b" in "but" being read as a billion-suffix
const CURRENCY_RE = /\$\s*([\d,]+(?:\.\d+)?)(?:\s*([kKmMbB])(?![a-zA-Z]))?/g;
const PERCENT_RE = /(\d+(?:\.\d+)?)\s*%/g;
// The low end of "3-9%", which PERCENT_RE misses because only the high end has the sign.
const RANGE_LOW_RE = /(\d+(?:\.\d+)?)\s*-\s*(?=\d+(?:\.\d+)?\s*%)/g;
const SUFFIX_MULT: Record<string, number> = { k: 1e3, K: 1e3, m: 1e6, M: 1e6, b: 1e9, B: 1e9 };

// The prompt prints most figures to the whole dollar or the tenth of a percent,
// and below $25 or 2.5% that rounding alone is more than the 2% tolerance.
const HALF_PRINTED_UNIT = { currency: 0.5, percent: 0.05 } as const;

interface AllowedSets {
  currency: number[];
  percent: number[];
}

function parseCurrency(match: RegExpMatchArray): number {
  const base = parseFloat(match[1]!.replace(/,/g, ''));
  const suffix = match[2];
  return suffix ? base * SUFFIX_MULT[suffix]! : base;
}

// What the dashboard's stripDisplayTags leaves on screen. A cite id carries the category,
// figures and all, and text the model wraps in a cite pair stays visible.
function visibleText(summary: string): string {
  return stripAllDisplayTags(summary)
    .replace(statTagOpenFragment(), '')
    .replace(citeTagOpenFragment(), '')
    .replace(citeClosingTagOpenFragment(), '');
}

function contextSnippet(text: string, index: number, radius = 40): string {
  const start = Math.max(0, index - radius);
  const end = Math.min(text.length, index + radius);
  return text.slice(start, end).replace(/\s+/g, ' ').trim();
}

function classifyStatNumbers(stat: ComputedStat, sets: AllowedSets): void {
  // CURRENCY_RE starts matching at `$`, so a parsed candidate is never negative:
  // a signed entry here can never match one, and the correct citation it should
  // have covered reads as a fabrication instead. DW-246 made Total, Average,
  // Trend, Anomaly and CategoryBreakdown values negative-capable for the first
  // time, and 4 of ~20 call sites had remembered to strip the sign themselves.
  const addC = (n: number) => sets.currency.push(Math.abs(n));
  // Same for PERCENT_RE, which starts at the digit, and a margin can be negative.
  const addP = (n: number) => sets.percent.push(Math.abs(n));

  switch (stat.statType) {
    case StatType.Total:
      addC(stat.value);
      if (stat.comparison !== undefined) addC(stat.comparison);
      return;
    case StatType.Average:
      addC(stat.value);
      addC(stat.details.median);
      if (stat.comparison !== undefined) addC(stat.comparison);
      return;
    case StatType.Trend:
      addC(stat.details.firstValue);
      addC(stat.details.lastValue);
      addP(stat.details.growthPercent);
      return;
    case StatType.Anomaly:
      addC(stat.value);
      addC(stat.details.iqrBounds.lower);
      addC(stat.details.iqrBounds.upper);
      addC(stat.details.deviation);
      return;
    case StatType.CategoryBreakdown:
      addC(stat.value);
      addC(stat.details.absoluteTotal);
      addC(stat.details.min);
      addC(stat.details.max);
      addP(stat.details.percentage);
      return;
    case StatType.YearOverYear:
      addC(stat.details.currentRevenue);
      addC(stat.details.priorRevenue);
      addP(stat.details.changePercent);
      return;
    case StatType.MarginTrend:
      addP(stat.details.recentMarginPercent);
      addP(stat.details.priorMarginPercent);
      addP(stat.details.revenueGrowthPercent);
      addP(stat.details.expenseGrowthPercent);
      return;
    case StatType.SeasonalProjection:
      addC(stat.details.projectedAmount);
      for (const v of stat.details.basisValues) addC(v);
      return;
    case StatType.CashFlow:
      // prose strips the sign, "$4k/mo" not "-$4k/mo"
      addC(stat.details.monthlyNet);
      for (const m of stat.details.recentMonths) {
        addC(m.revenue);
        addC(m.expenses);
        addC(m.net);
      }
      return;
    case StatType.Runway:
      // Currency coverage only, runway months are a plain number in prose
      // ("3 months") and the current scanner is currency/percent. A months-unit
      // scanner is out of scope for this story; runway-months fabrications are
      // an acknowledged coverage gap.
      addC(stat.details.cashOnHand);
      addC(stat.details.monthlyNet);
      return;
    case StatType.BreakEven:
      // breakEvenRevenue, monthlyFixedCosts, currentMonthlyRevenue: the three
      // currency tokens the LLM is expected to quote. `gap` is not pushed
      // separately, it's already expressible as |breakEvenRevenue - currentRevenue|
      // via the pairwise-sum loop below. Pushing it would mask the tolerance
      // check. marginPercent is printed on this line, and the MarginTrend it
      // comes from can lose its prompt slot while this stat keeps one.
      addC(stat.details.breakEvenRevenue);
      addC(stat.details.monthlyFixedCosts);
      addC(stat.details.currentMonthlyRevenue);
      addP(stat.details.marginPercent);
      return;
    case StatType.CashForecast:
      // startingBalance and each projected balance anchor the chart's prose
      // rendering. projectedNet covers prose like "burning about $10k/mo".'
      addC(stat.details.startingBalance);
      for (const pm of stat.details.projectedMonths) {
        addC(pm.projectedBalance);
        addC(pm.projectedNet);
      }
      // Deliberately NOT pushed: slope, intercept (regression coefficients the
      // LLM should not quote, a fabricated slope is a real hallucination).
      return;
    case StatType.CategoryVariance:
      // |actual - planned| comes from the pairwise loop below.
      addC(stat.details.plannedMonthly);
      addC(stat.details.actualMonthly);
      addP(stat.details.variancePercent);
      return;
    case StatType.CustomerConcentration:
      // Not stat.value, which holds the share rather than a dollar figure.
      addP(stat.details.sharePercent);
      addC(stat.details.topCustomerRevenue);
      addC(stat.details.totalRevenue);
      if (stat.details.unattributedRevenue > 0) addC(stat.details.unattributedRevenue);
      return;
    case StatType.TaxSetAside:
      addP(stat.details.ratePercent);
      addC(stat.details.setAside);
      addC(stat.details.netProfit);
      addC(stat.details.revenue);
      addC(stat.details.expenses);
      return;
    default: {
      // A new stat type fails to compile here until its printed figures are listed.
      const exhaustive: never = stat;
      return exhaustive;
    }
  }
}

// Figures inside text the prompt printed rather than computed. These never join
// the pairwise sums, a benchmark plus a stat total is not a figure anyone printed.
function addPrintedFigures(text: string, sets: AllowedSets): void {
  for (const m of text.matchAll(CURRENCY_RE)) sets.currency.push(parseCurrency(m));
  for (const m of text.matchAll(PERCENT_RE)) sets.percent.push(parseFloat(m[1]!));
  for (const m of text.matchAll(RANGE_LOW_RE)) sets.percent.push(parseFloat(m[1]!));
}

function buildAllowedSets(stats: ComputedStat[], referenceText: string): AllowedSets {
  const sets: AllowedSets = { currency: [], percent: [] };
  for (const s of stats) classifyStatNumbers(s, sets);

  // pairwise sums and differences within currency, covers category totals, period gaps.
  // cross-kind pairwise (e.g., percent + count) would create spurious matches like 83+12=95.
  const cur = [...sets.currency];
  const derived = new Set(cur);
  for (let i = 0; i < cur.length; i++) {
    for (let j = i + 1; j < cur.length; j++) {
      derived.add(cur[i]! + cur[j]!);
      derived.add(Math.abs(cur[i]! - cur[j]!));
    }
  }

  // v1.2 counterfactual: non-dominant remainder and monthly run-rates
  for (const s of stats) {
    if (s.statType === StatType.CategoryBreakdown) {
      const { percentage, absoluteTotal } = s.details;
      if (percentage > 0 && percentage < 100) {
        const nonDominant = (absoluteTotal * (100 - percentage)) / 100;
        derived.add(nonDominant);
        derived.add(nonDominant / 12);
        derived.add(absoluteTotal / 12);
      }
    }
  }

  const printed: AllowedSets = { currency: [], percent: [] };
  for (const s of stats) {
    // The stat line prints the owner's own names, and a name can hold a figure ("Tips 15%").
    if (s.category) addPrintedFigures(s.category, printed);
    if (s.statType === StatType.CustomerConcentration) addPrintedFigures(s.details.topCustomer, printed);
  }
  addPrintedFigures(referenceText, printed);

  return {
    currency: [...new Set([...derived, ...printed.currency])],
    percent: [...new Set([...sets.percent, ...printed.percent])],
  };
}

function isAllowed(candidate: number, allowed: number[], tolerancePercent: number, halfUnit: number): boolean {
  for (const a of allowed) {
    const diff = Math.abs(candidate - a);
    // 0.8 - 0.75 is 0.050000000000000044, so a tie the prompt rounded lands just past the half unit.
    if (diff <= halfUnit + 1e-9) return true;
    if (a !== 0 && (diff / Math.abs(a)) * 100 <= tolerancePercent) return true;
  }
  return false;
}

export function validateSummary(
  summary: string,
  stats: ComputedStat[],
  options: ValidateOptions = {},
): ValidationReport {
  const tolerancePercent = options.tolerancePercent ?? 2;
  const warningThreshold = options.warningThreshold ?? 1;
  const suspiciousThreshold = options.suspiciousThreshold ?? 3;

  const allowed = buildAllowedSets(stats, options.referenceText ?? '');
  const text = visibleText(summary);
  const unmatched: UnmatchedNumber[] = [];
  let numbersChecked = 0;

  for (const match of text.matchAll(CURRENCY_RE)) {
    const value = parseCurrency(match);
    numbersChecked++;
    if (!isAllowed(value, allowed.currency, tolerancePercent, HALF_PRINTED_UNIT.currency)) {
      unmatched.push({
        raw: match[0],
        value,
        kind: 'currency',
        context: contextSnippet(text, match.index ?? 0),
      });
    }
  }

  for (const match of text.matchAll(PERCENT_RE)) {
    const value = parseFloat(match[1]!);
    numbersChecked++;
    if (!isAllowed(value, allowed.percent, tolerancePercent, HALF_PRINTED_UNIT.percent)) {
      unmatched.push({
        raw: match[0],
        value,
        kind: 'percent',
        context: contextSnippet(text, match.index ?? 0),
      });
    }
  }

  const status: ValidationReport['status'] =
    unmatched.length === 0
      ? 'clean'
      : unmatched.length >= suspiciousThreshold
        ? 'suspicious'
        : unmatched.length >= warningThreshold
          ? 'warnings'
          : 'clean';

  return {
    status,
    unmatchedNumbers: unmatched,
    numbersChecked,
    allowedValueCount: allowed.currency.length + allowed.percent.length,
  };
}

// Tier 2: chart-reference validation. The LLM emits <stat id="..."/> tokens
// to bind paragraphs to charts; we cross-check each emitted ID against the
// stat types the pipeline actually computed. Hallucinated IDs get stripped
// from the cached summary and tracked as analytics so prompt drift is visible.

export interface StatRefReport {
  invalidRefs: string[];
}

export function validateStatRefs(summary: string, stats: ComputedStat[]): StatRefReport {
  const allowed = new Set<string>(stats.map((s) => s.statType));
  const invalid = new Set<string>();
  for (const match of summary.matchAll(statTagCapture())) {
    const id = match[1]!;
    if (!allowed.has(id)) invalid.add(id);
  }
  return { invalidRefs: [...invalid] };
}

// strips only the tags whose IDs appear in invalidRefs. Valid tags survive
// so paragraph→chart binding still works on cache hits.
export function stripInvalidStatRefs(summary: string, invalidRefs: string[]): string {
  if (invalidRefs.length === 0) return summary;
  const ids = new Set(invalidRefs);
  return summary.replace(statTagGlobal(), (full) => {
    const idMatch = full.match(/id="(\w+)"/);
    return idMatch && ids.has(idMatch[1]!) ? '' : full;
  });
}

// Tier 2b: citation validation, the instance-granularity sibling of Tier 2
// above. The LLM emits <cite id="<statInstanceId>"/> tokens naming the exact
// stat that backs a number, we cross-check each against the instance ids the
// pipeline actually computed for this generation (dataset-scoped, so a stale
// id from a different dataset's cache never validates by accident).
export function validateCiteRefs(summary: string, stats: ComputedStat[], datasetId: number): StatRefReport {
  const allowed = new Set(stats.map((s) => statInstanceId(s, datasetId)));
  const invalid = new Set<string>();
  for (const match of summary.matchAll(citeTagCapture())) {
    const id = match[1];
    // a bare tag has no id to check against allowed; stripInvalidCiteRefs
    // strips it unconditionally regardless of invalidRefs, so nothing to flag here.
    if (id !== undefined && !allowed.has(id)) invalid.add(id);
  }
  return { invalidRefs: [...invalid] };
}

// strips <cite> tags whose IDs appear in invalidRefs, plus any orphaned
// </cite> left by an off-script open/close pair (that half never carries an
// id, so it's stripped unconditionally). A surviving valid tag is normalized
// to the self-closing form so a missing-slash tag doesn't persist permanently
// unpaired once its matching </cite> is gone. A bare tag (no id attribute at
// all) has nothing to validate against invalidRefs, so it strips unconditionally.
// The citeTagEnclosedGlobal pass runs first to drop text the model wrote
// between a non-self-closing open tag and its </cite>, before the tag-only
// passes below ever see it.
export function stripInvalidCiteRefs(summary: string, invalidRefs: string[]): string {
  const ids = new Set(invalidRefs);
  return summary
    .replace(citeTagEnclosedGlobal(), (_full, id: string | undefined) =>
      id !== undefined && !ids.has(id) ? `<cite id="${id}"/>` : '',
    )
    .replace(citeClosingTagGlobal(), '')
    .replace(citeTagGlobal(), (full) => {
      const idMatch = full.match(/id="([^"]*)"/);
      if (!idMatch) return '';
      const id = idMatch[1]!;
      return ids.has(id) ? '' : `<cite id="${id}"/>`;
    });
}
