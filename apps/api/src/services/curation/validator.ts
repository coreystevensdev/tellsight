import {
  statTagCapture,
  statTagGlobal,
  citeTagCapture,
  citeTagGlobal,
  citeClosingTagGlobal,
  citeTagEnclosedGlobal,
  stripAllDisplayTags,
} from 'shared/constants';
import { statInstanceId } from './computation.js';
import type { ComputedStat } from './types.js';
import { StatType } from './types.js';

// Logs and the admin events table print this in full, so it carries no summary text.
export interface UnmatchedNumber {
  raw: string;
  value: number;
  // A range's top, with its bottom in value.
  high?: number;
  kind: 'currency' | 'percent';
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
  // The business context and benchmarks exactly as injected. Figures in them count as printed.
  referenceText?: string;
}

// "$1,2345" reads as 12,345 rather than $1,234, and "rose...5%" holds no 0.5%.
const AMOUNT = String.raw`\d+(?:,\d+)*(?:\.\d+)?|(?<![.\d])\.\d+`;
// The prompt itself writes "$X/mo" and "$11k/month", so a slash rules out only a spaced letter ("$4,000 m/m").
const MAGNITUDE = String.raw`[ \t]*(?:thousand|million|billion|bn|mm|mn)|-(?:thousand|million|billion)|[kmb]|[ \t]+[kmb](?!\/)`;
// A magnitude counts only where its word ends, so "$5 but", "$40 B2B" and "$5 M&A" stay as written.
const SCALED = String.raw`(${AMOUNT})(?:(${MAGNITUDE})(?![a-z\d&]))?`;
// Typeset ranges close the dash up, so a spaced one is punctuation: "$2,400 - $28,800" is two figures.
const DASH = String.raw`[-\u2013]`;
const CURRENCY_RE = new RegExp(String.raw`\$\s*${SCALED}`, 'gi');
const PERCENT_RE = new RegExp(String.raw`(${AMOUNT})\s*%`, 'g');
// "X to Y" stays two figures, since "from $26k to $20k" is a trajectory rather than a range.
const CURRENCY_RANGES = [
  new RegExp(String.raw`\$\s*${SCALED}${DASH}(?:\$[ \t]*)?${SCALED}`, 'gi'),
  new RegExp(String.raw`between[ \t]+\$\s*${SCALED}[ \t]+and[ \t]+\$\s*${SCALED}`, 'gi'),
];
const PERCENT_RANGES = [
  // A low end can't start right after a letter or digit, so "Q3-15%" is 15% alone.
  new RegExp(String.raw`(?<![A-Za-z\d]|\d[.,])(${AMOUNT})(?:\s*%)?${DASH}(${AMOUNT})\s*%`, 'g'),
  new RegExp(String.raw`between[ \t]+(${AMOUNT})(?:\s*%)?[ \t]+and[ \t]+(${AMOUNT})\s*%`, 'gi'),
];
const TO_SCALED = new RegExp(String.raw`^[ \t]+to[ \t]+\$\s*${SCALED}`, 'i');
const SUFFIX_MULT: Record<string, number> = {
  k: 1e3,
  thousand: 1e3,
  m: 1e6,
  mm: 1e6,
  mn: 1e6,
  million: 1e6,
  b: 1e9,
  bn: 1e9,
  billion: 1e9,
};

// Half the prompt's dollar and tenth-of-a-percent rounding, though Average and Anomaly print cents.
const HALF_PRINTED_UNIT = { currency: 0.5, percent: 0.05 } as const;

interface AllowedSets {
  currency: number[];
  percent: number[];
}

// place is what the last written digit is worth: 1,000 in "$20k", 0.1 in "14.6%".
interface Written {
  value: number;
  place: number;
  sigFigs: number;
  trailingZeros: number;
}

interface Claim {
  raw: string;
  kind: 'currency' | 'percent';
  low: Written;
  high?: Written;
}

function written(amount: string, magnitude?: string): Written {
  const digits = amount.replace(/,/g, '');
  const scale = magnitude ? SUFFIX_MULT[magnitude.replace(/[^a-z]/gi, '').toLowerCase()]! : 1;
  const point = digits.indexOf('.');
  const significant = digits.replace('.', '').replace(/^0+/, '');
  return {
    value: parseFloat(digits) * scale,
    place: point === -1 ? scale : scale / 10 ** (digits.length - point - 1),
    sigFigs: significant.length,
    // "15.0%" claims a tenth, while "$120,000" may claim only two figures.
    trailingZeros: point === -1 ? significant.length - significant.replace(/0+$/, '').length : 0,
  };
}

function currencyRange(m: RegExpMatchArray): Claim {
  const high = written(m[3]!, m[4]);
  const scaled = written(m[1]!, m[2] ?? m[4]);
  // "$18-20k" runs from 18k, but "$500-1k" starts at 500.
  const low = scaled.value <= high.value ? scaled : written(m[1]!, m[2]);
  return { raw: m[0], kind: 'currency', low, high };
}

// "$22 to $23k" stays two figures, but the first takes the k when that keeps it at or below the second.
function currencyFigure(text: string, m: RegExpMatchArray): Written {
  const own = written(m[1]!, m[2]);
  if (m[2]) return own;
  const next = text.slice(m.index! + m[0].length).match(TO_SCALED);
  if (!next?.[2]) return own;
  const scaled = written(m[1]!, next[2]);
  return scaled.value <= written(next[1]!, next[2]).value ? scaled : own;
}

// Ranges first, so neither end of "$18-20k" or "50-60%" is read again as a figure of its own.
function readClaims(text: string): Claim[] {
  const found: { at: number; end: number; claim: Claim }[] = [];
  const add = (m: RegExpMatchArray, claim: Claim) => {
    const at = m.index!;
    const end = at + m[0].length;
    if (found.every((f) => end <= f.at || at >= f.end)) found.push({ at, end, claim });
  };
  // A range runs upward, so "$7,200-$1,200" is two figures and "In 2024-25%" is 25% alone.
  const addRange = (m: RegExpMatchArray, claim: Claim) => {
    if (claim.low.value <= claim.high!.value) add(m, claim);
  };
  for (const re of CURRENCY_RANGES) {
    for (const m of text.matchAll(re)) {
      // Otherwise "$5-10%" would run from $5 to $10.
      if (/^\s*%/.test(text.slice(m.index! + m[0].length))) continue;
      addRange(m, currencyRange(m));
    }
  }
  for (const re of PERCENT_RANGES) {
    for (const m of text.matchAll(re)) {
      // "$5-10%" is $5 and 10%.
      if (/\$\s*$/.test(text.slice(0, m.index))) continue;
      addRange(m, { raw: m[0], kind: 'percent', low: written(m[1]!), high: written(m[2]!) });
    }
  }
  for (const m of text.matchAll(CURRENCY_RE)) {
    add(m, { raw: m[0], kind: 'currency', low: currencyFigure(text, m) });
  }
  for (const m of text.matchAll(PERCENT_RE)) {
    add(m, { raw: m[0], kind: 'percent', low: written(m[1]!) });
  }
  return found.sort((a, b) => a.at - b.at).map((f) => f.claim);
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
  // The rest of a share, as in "the other 65.8%".
  const addRest = (share: number) => addP(100 - share);
  // The gap as a percent of either end, where $500 to $0 is a 100% fall and $500 to -$500 has none.
  const addChange = (a: number, b: number) => {
    if (a * b < 0) return;
    if (a) addP(((a - b) / a) * 100);
    if (b) addP(((a - b) / b) * 100);
  };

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
      addChange(stat.details.firstValue, stat.details.lastValue);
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
      addRest(stat.details.percentage);
      return;
    case StatType.YearOverYear:
      addC(stat.details.currentRevenue);
      addC(stat.details.priorRevenue);
      addP(stat.details.changePercent);
      addChange(stat.details.currentRevenue, stat.details.priorRevenue);
      return;
    case StatType.MarginTrend:
      addP(stat.details.recentMarginPercent);
      addP(stat.details.priorMarginPercent);
      addP(stat.details.revenueGrowthPercent);
      addP(stat.details.expenseGrowthPercent);
      addRest(stat.details.recentMarginPercent);
      addRest(stat.details.priorMarginPercent);
      addChange(stat.details.recentMarginPercent, stat.details.priorMarginPercent);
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
      // check.
      addC(stat.details.breakEvenRevenue);
      addC(stat.details.monthlyFixedCosts);
      addC(stat.details.currentMonthlyRevenue);
      // Printed on the break-even line, and MarginTrend can lose its prompt slot to topN.
      addP(stat.details.marginPercent);
      addRest(stat.details.marginPercent);
      addChange(stat.details.currentMonthlyRevenue, stat.details.breakEvenRevenue);
      return;
    case StatType.CashForecast: {
      // startingBalance and each projected balance anchor the chart's prose
      // rendering. projectedNet covers prose like "burning about $10k/mo".'
      addC(stat.details.startingBalance);
      for (const pm of stat.details.projectedMonths) {
        addC(pm.projectedBalance);
        addC(pm.projectedNet);
      }
      const end = stat.details.projectedMonths.at(-1);
      if (end) addChange(stat.details.startingBalance, end.projectedBalance);
      // Deliberately NOT pushed: slope, intercept (regression coefficients the
      // LLM should not quote, a fabricated slope is a real hallucination).
      return;
    }
    case StatType.CategoryVariance:
      // |actual - planned| comes from the pairwise loop below.
      addC(stat.details.plannedMonthly);
      addC(stat.details.actualMonthly);
      addP(stat.details.variancePercent);
      addChange(stat.details.actualMonthly, stat.details.plannedMonthly);
      return;
    case StatType.CustomerConcentration:
      // Not stat.value, which holds the share rather than a dollar figure.
      addP(stat.details.sharePercent);
      addRest(stat.details.sharePercent);
      addC(stat.details.topCustomerRevenue);
      addC(stat.details.totalRevenue);
      if (stat.details.unattributedRevenue > 0) addC(stat.details.unattributedRevenue);
      return;
    case StatType.TaxSetAside:
      addP(stat.details.ratePercent);
      addRest(stat.details.ratePercent);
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

// These stay out of the pairwise sums, since a benchmark plus a stat total was never printed.
function addPrintedFigures(text: string, sets: AllowedSets): void {
  for (const { kind, low, high } of readClaims(text)) {
    sets[kind].push(low.value);
    if (high) sets[kind].push(high.value);
  }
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

  // The run-rate is per month: over a year, or over whichever "over N months" a stat line printed.
  const spans = new Set([12]);
  for (const s of stats) {
    if (s.statType === StatType.Trend) spans.add(s.details.dataPoints);
    if (s.statType === StatType.CashFlow) spans.add(s.details.trailingMonths);
    if (s.statType === StatType.TaxSetAside || s.statType === StatType.CustomerConcentration) {
      spans.add(s.details.monthsCovered);
    }
  }

  // v1.2 counterfactual. absoluteTotal is the category's own total, so the rest is (100 - p) / p of it.
  for (const s of stats) {
    if (s.statType === StatType.CategoryBreakdown) {
      const { percentage, absoluteTotal } = s.details;
      if (percentage > 0 && percentage < 100) {
        const nonDominant = (absoluteTotal * (100 - percentage)) / percentage;
        derived.add(nonDominant);
        for (const n of spans) {
          derived.add(nonDominant / n);
          derived.add(absoluteTotal / n);
        }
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

  // The prompt prints a percent to a tenth, so "14.5%" from 14.46 may go on to round to "15%".
  const tenths = sets.percent.map((p) => Number(p.toFixed(1)));
  return {
    currency: [...new Set([...derived, ...printed.currency])],
    percent: [...new Set([...sets.percent, ...tenths, ...printed.percent])],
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

// To as many significant figures as were written, or fewer by its trailing zeros, so "$1k" takes 971.54.
function roundsTo(a: number, w: Written): boolean {
  const lead = 10 ** Math.floor(Math.log10(a));
  for (let s = w.sigFigs; s >= Math.max(1, w.sigFigs - w.trailingZeros); s--) {
    const p = lead * 10 ** (1 - s);
    const x = a / p;
    // Either neighbour of an exact tie, so 14.5 takes "14%" as well as "15%".
    for (const r of [Math.floor(x + 0.5 + 1e-9), Math.ceil(x - 0.5 - 1e-9)]) {
      if (Math.abs(r * p - w.value) <= p * 1e-6) return true;
    }
  }
  return false;
}

function isClaimAllowed(claim: Claim, allowed: number[], tolerancePercent: number): boolean {
  const { low, high } = claim;
  if (!high) {
    return (
      isAllowed(low.value, allowed, tolerancePercent, HALF_PRINTED_UNIT[claim.kind]) ||
      allowed.some((a) => roundsTo(a, low))
    );
  }
  // Widened by half the finer end's last digit, so "$18-20k" takes 20,300.
  const pad = Math.min(low.place, high.place) / 2;
  const bottom = Math.min(low.value, high.value) - pad;
  const top = Math.max(low.value, high.value) + pad;
  return allowed.some((a) => a >= bottom && a <= top);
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
  // The share page's own strip. The dashboard also hides a cut-off final tag, so it shows a prefix.
  const text = stripAllDisplayTags(summary);
  const unmatched: UnmatchedNumber[] = [];
  let numbersChecked = 0;

  for (const claim of readClaims(text)) {
    numbersChecked++;
    if (!isClaimAllowed(claim, allowed[claim.kind], tolerancePercent)) {
      unmatched.push({
        raw: claim.raw,
        value: claim.low.value,
        ...(claim.high && { high: claim.high.value }),
        kind: claim.kind,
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
