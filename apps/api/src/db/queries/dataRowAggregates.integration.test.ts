import { inArray } from 'drizzle-orm';
import { describe, it, expect, afterAll } from 'vitest';

import { dbAdmin } from '../../lib/db.js';
import { orgs, datasets, dataRows } from '../schema.js';
import {
  countDistinctDates,
  getDateRange,
  getMonthlyBucketsByDataset,
  getRowCount,
  hasCostVisibleExpenses,
  insertBatch,
} from './dataRows.js';

// Four helpers here do their work in SQL and none had an integration test:
// to_char(date_trunc('month', ...)) bucketing, count(distinct date), min/max
// over a possibly empty table, and a selectDistinct feeding a predicate. The
// unit tests stub select().from().where() and hand back a literal, so the SQL
// is never run and the row shapes are whatever the test author imagined.
//
// One of those imagined shapes is already wrong: countDistinctDates' "no rows"
// case feeds `[]`, and an aggregate over zero rows returns one row holding 0,
// never zero rows. Both paths answer 0, so nothing broke, but the branch the
// test exercises is not the one production takes.

const createdOrgs: number[] = [];

afterAll(async () => {
  if (createdOrgs.length) await dbAdmin.delete(orgs).where(inArray(orgs.id, createdOrgs));
});

async function seedDataset(label: string) {
  const tag = `rows-${label}-${process.pid}-${Math.random().toString(36).slice(2)}`;
  const [org] = await dbAdmin
    .insert(orgs)
    .values({ name: label, slug: tag })
    .returning({ id: orgs.id });
  createdOrgs.push(org!.id);

  const [dataset] = await dbAdmin
    .insert(datasets)
    .values({ orgId: org!.id, name: `${label} data` })
    .returning({ id: datasets.id });

  return { orgId: org!.id, datasetId: dataset!.id };
}

describe('getMonthlyBucketsByDataset', () => {
  it('collapses a month into one bucket keyed YYYY-MM', async () => {
    const { orgId, datasetId } = await seedDataset('buckets');
    await insertBatch(
      orgId,
      datasetId,
      [
        { category: 'Sales', parentCategory: 'Income', date: new Date('2026-03-04'), amount: '100.00' },
        { category: 'Sales', parentCategory: 'Income', date: new Date('2026-03-27'), amount: '50.00' },
        { category: 'Rent', parentCategory: 'Expenses', date: new Date('2026-04-01'), amount: '30.00' },
      ],
      dbAdmin,
    );

    const buckets = await getMonthlyBucketsByDataset(orgId, datasetId, dbAdmin);

    expect([...buckets.keys()].sort()).toEqual(['2026-03', '2026-04']);
    expect(buckets.get('2026-03')).toEqual({ revenue: 150, expenses: 0 });
    expect(buckets.get('2026-04')).toEqual({ revenue: 0, expenses: 30 });
  });

  // financialEffect gives a contra row sign -1, so a refund reduces the side it
  // belongs to rather than adding to the other one. Summed in SQL per
  // (month, parentCategory), so the signs are applied after the grouping.
  it('lets a contra row reduce its own side', async () => {
    const { orgId, datasetId } = await seedDataset('contra');
    await insertBatch(
      orgId,
      datasetId,
      [
        { category: 'Rent', parentCategory: 'Expenses', date: new Date('2026-05-02'), amount: '100.00' },
        { category: 'Refund', parentCategory: 'ExpensesContra', date: new Date('2026-05-09'), amount: '40.00' },
      ],
      dbAdmin,
    );

    const buckets = await getMonthlyBucketsByDataset(orgId, datasetId, dbAdmin);
    expect(buckets.get('2026-05')).toEqual({ revenue: 0, expenses: 60 });
  });

  // A row nobody could classify still creates its month, at zero. Worth pinning
  // because the loop sets the bucket after the side check rather than inside it,
  // so a reader counting months gets the month and no money.
  it('creates an empty bucket for a month of unclassified rows', async () => {
    const { orgId, datasetId } = await seedDataset('unclassified');
    await insertBatch(
      orgId,
      datasetId,
      [{ category: 'Mystery', parentCategory: null, date: new Date('2026-06-15'), amount: '77.00' }],
      dbAdmin,
    );

    const buckets = await getMonthlyBucketsByDataset(orgId, datasetId, dbAdmin);
    expect(buckets.get('2026-06')).toEqual({ revenue: 0, expenses: 0 });
  });
});

describe('getDateRange', () => {
  it('reports the earliest and latest date in the dataset', async () => {
    const { orgId, datasetId } = await seedDataset('span');
    await insertBatch(
      orgId,
      datasetId,
      [
        { category: 'Sales', parentCategory: 'Income', date: new Date('2026-02-10'), amount: '1.00' },
        { category: 'Sales', parentCategory: 'Income', date: new Date('2025-11-30'), amount: '1.00' },
        { category: 'Sales', parentCategory: 'Income', date: new Date('2026-07-04'), amount: '1.00' },
      ],
      dbAdmin,
    );

    const range = await getDateRange(orgId, datasetId, dbAdmin);
    expect(range?.earliest.toISOString().slice(0, 10)).toBe('2025-11-30');
    expect(range?.latest.toISOString().slice(0, 10)).toBe('2026-07-04');
  });

  // min() over zero rows returns one row holding NULL, not zero rows, which is
  // why the guard reads `!row?.earliest` rather than checking the array length.
  it('returns null for a dataset with no rows at all', async () => {
    const { orgId, datasetId } = await seedDataset('empty');
    expect(await getDateRange(orgId, datasetId, dbAdmin)).toBeNull();
  });
});

describe('countDistinctDates', () => {
  // The docstring's claim: data_rows holds one row per (date, category), so a
  // raw count overstates how many days actually carry data. This is the only
  // place that difference is visible.
  it('counts calendar days, where getRowCount counts rows', async () => {
    const { orgId, datasetId } = await seedDataset('density');
    await insertBatch(
      orgId,
      datasetId,
      [
        { category: 'Rent', parentCategory: 'Expenses', date: new Date('2026-01-05'), amount: '10.00' },
        { category: 'Payroll', parentCategory: 'Expenses', date: new Date('2026-01-05'), amount: '20.00' },
        { category: 'Utilities', parentCategory: 'Expenses', date: new Date('2026-01-05'), amount: '30.00' },
        { category: 'Rent', parentCategory: 'Expenses', date: new Date('2026-01-06'), amount: '10.00' },
      ],
      dbAdmin,
    );

    expect(await countDistinctDates(orgId, datasetId, dbAdmin)).toBe(2);
    expect(await getRowCount(orgId, datasetId, dbAdmin)).toBe(4);
  });

  it('returns 0 for a dataset with no rows', async () => {
    const { orgId, datasetId } = await seedDataset('nodates');
    expect(await countDistinctDates(orgId, datasetId, dbAdmin)).toBe(0);
  });
});

describe('hasCostVisibleExpenses', () => {
  const expenseRow = (orgId: number, datasetId: number, sourceType: 'csv' | 'shopify') => ({
    orgId,
    datasetId,
    sourceType,
    category: 'Rent',
    parentCategory: 'Expenses',
    date: new Date('2026-01-10'),
    amount: '10.00',
  });

  it('is true for an expense from a source that can see costs', async () => {
    const { orgId, datasetId } = await seedDataset('sees');
    await dbAdmin.insert(dataRows).values(expenseRow(orgId, datasetId, 'csv'));

    expect(await hasCostVisibleExpenses(orgId, datasetId, dbAdmin)).toBe(true);
  });

  // Shopify and Square report sales, not operating costs, so an expense row
  // from one of them is not evidence the dataset can see what the business
  // spends.
  it('is false when every expense came from a sales-only source', async () => {
    const { orgId, datasetId } = await seedDataset('blind');
    await dbAdmin.insert(dataRows).values(expenseRow(orgId, datasetId, 'shopify'));

    expect(await hasCostVisibleExpenses(orgId, datasetId, dbAdmin)).toBe(false);
  });

  it('is true as soon as one cost-visible source appears alongside a blind one', async () => {
    const { orgId, datasetId } = await seedDataset('mixed');
    await dbAdmin.insert(dataRows).values([
      expenseRow(orgId, datasetId, 'shopify'),
      expenseRow(orgId, datasetId, 'csv'),
    ]);

    expect(await hasCostVisibleExpenses(orgId, datasetId, dbAdmin)).toBe(true);
  });

  it('is false for a dataset carrying revenue only', async () => {
    const { orgId, datasetId } = await seedDataset('revenue-only');
    await insertBatch(
      orgId,
      datasetId,
      [{ category: 'Sales', parentCategory: 'Income', date: new Date('2026-01-10'), amount: '99.00' }],
      dbAdmin,
    );

    expect(await hasCostVisibleExpenses(orgId, datasetId, dbAdmin)).toBe(false);
  });
});
