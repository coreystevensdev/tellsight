import { afterEach, describe, expect, it, vi } from 'vitest';
import { findDirectiveLanguage } from 'shared/agent';
import { stripAllDisplayTags } from 'shared/constants';

import { assignIds, computeStats } from '../services/curation/computation.js';
import { transparencyMetadataSchema } from '../services/curation/types.js';
import { validateSummary } from '../services/curation/validator.js';
import { buildSeedRows } from './seedData.js';
import { buildSeedSummary } from './seedSummary.js';

const DATASET_ID = 7;
const OCTOBER = 9;
const DECEMBER = 11;

const dollars = (n: number) => `$${Math.round(n).toLocaleString('en-US')}`;

// The rows are jittered with Math.random, so a fixed sequence keeps a failure repeatable.
function seedIn(month: number, draw = 1) {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, month, 16) });
  let state = draw;
  vi.spyOn(Math, 'random').mockImplementation(() => (state = (state * 16807) % 2147483647) / 2147483647);

  const rows = buildSeedRows();
  const stats = computeStats(rows, { trendMinPoints: 3 });
  return { rows, stats, ...buildSeedSummary(stats, DATASET_ID) };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('buildSeedSummary', () => {
  // The window moves every month and the amounts are drawn fresh, so text that was
  // right for one seeding says nothing about the next.
  it.each(Array.from({ length: 12 }, (_, month) => month))(
    'describes the rows it was seeded with, in month %i',
    (month) => {
      for (let draw = 1; draw <= 20; draw++) {
        const { rows, content } = seedIn(month, draw);
        const amounts = (category: string, during = (_month: number) => true) =>
          rows
            .filter((r) => r.category === category && during(r.date.getUTCMonth()))
            .map((r) => Number(r.amount));
        const total = (category: string) => amounts(category).reduce((sum, n) => sum + n, 0);
        const average = (category: string) => total(category) / amounts(category).length;
        const inOctober = amounts('Payroll', (m) => m === OCTOBER);

        const quoted = stripAllDisplayTags(content).match(/\$\d+(?:,\d{3})*/g) ?? [];
        const actual = [
          Math.max(...amounts('Revenue', (m) => m === DECEMBER)),
          average('Revenue'),
          Math.max(...inOctober),
          average('Payroll'),
          total('Revenue'),
          total('Payroll'),
          total('Rent'),
        ];
        expect(quoted).toHaveLength(actual.length);
        // Half a dollar and a hair: a total ending in exactly 50 cents rounds either
        // way, depending on the order the decimals were added in.
        quoted.forEach((figure, i) => {
          expect(Math.abs(Number(figure.replace(/[$,]/g, '')) - actual[i]!)).toBeLessThan(0.501);
        });

        // The words around the figures: the strongest month, the payroll month, the order of costs.
        const peakMonth = (category: string) =>
          rows
            .filter((r) => r.category === category)
            .reduce((a, b) => (Number(b.amount) > Number(a.amount) ? b : a))
            .date.toLocaleString('en-US', { month: 'long', timeZone: 'UTC' });
        expect(content).toContain(`${peakMonth('Revenue')} was the strongest month.`);
        expect(Math.max(...amounts('Revenue', (m) => m !== DECEMBER))).toBeLessThan(
          Math.min(...amounts('Revenue', (m) => m === DECEMBER)),
        );
        expect(content).toContain(`Payroll jumped in ${peakMonth('Payroll')}.`);
        expect(Math.max(...amounts('Payroll', (m) => m !== OCTOBER))).toBeLessThan(Math.min(...inOctober));

        const [largest, second] = [
          ...new Set(rows.filter((r) => r.parentCategory === 'Expenses').map((r) => r.category)),
        ].sort((a, b) => total(b) - total(a));
        expect(content).toContain(`${largest} was the largest cost at `);
        expect(content).toContain(`, followed by ${second!.toLowerCase()} at `);
      }
    },
  );

  it('puts a source mark on every figure, pointing at the stat with that value', () => {
    const { stats, content } = seedIn(DECEMBER);
    const values = new Map(assignIds(stats, DATASET_ID).map((s) => [s.id, s.value]));

    const quoted = [...content.matchAll(/(\$\d+(?:,\d{3})*)(?:<cite id="([^"]+)"\/>)?/g)];

    expect(quoted).toHaveLength(7);
    for (const [, figure, id] of quoted) {
      expect(figure).toBe(dollars(values.get(id!) ?? NaN));
    }
  });

  it('passes the checks a summary from Claude goes through', () => {
    const { stats, content } = seedIn(DECEMBER);

    expect(validateSummary(content, stats).unmatchedNumbers).toEqual([]);
    expect(findDirectiveLanguage(content)).toEqual([]);
  });

  // The page prints "AI-generated analysis" under whatever text is here.
  it('says Claude did not write it', () => {
    expect(seedIn(DECEMBER).content).toMatch(/sample text .* without calling Claude/i);
  });

  it('gives the methodology panel what it reads', () => {
    expect(transparencyMetadataSchema.parse(seedIn(DECEMBER).transparencyMetadata)).toMatchObject({
      statTypes: ['anomaly', 'average', 'total'],
      categoryCount: 3,
      insightCount: 7,
      promptVersion: 'sample',
    });
  });
});
