import { inArray } from 'drizzle-orm';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';

import { dbAdmin } from '../../lib/db.js';
import { orgs, datasets } from '../schema.js';
import { insertBatch } from './dataRows.js';
import { getChartData } from './charts.js';

// The date range is pushed into SQL, and charts.test.ts stubs the query builder's
// .where() to a no-op, so both predicates could be deleted with 2,509 unit and
// 124 integration tests green. Filtering a dashboard by date would then quietly
// return every row the org has ever uploaded.
//
// Ranges are asserted from both ends. A predicate that filters nothing and one
// that filters everything both look like "the date filter works" if the only
// check is that something came back.

const suffix = `chart-filters-${process.pid}`;
const createdOrgs: number[] = [];
let orgId: number;
let datasetId: number;

beforeAll(async () => {
  const [org] = await dbAdmin
    .insert(orgs)
    .values({ name: 'chart filters', slug: suffix })
    .returning({ id: orgs.id });
  orgId = org!.id;
  createdOrgs.push(orgId);

  const [dataset] = await dbAdmin
    .insert(datasets)
    .values({ orgId, name: 'Filters' })
    .returning({ id: datasets.id });
  datasetId = dataset!.id;

  // One row per month across three months, each a distinct amount so a bucket
  // can be identified by its total.
  await insertBatch(
    orgId,
    datasetId,
    [
      { category: 'Revenue', parentCategory: 'Income', date: new Date('2026-01-15'), amount: '100.00' },
      { category: 'Revenue', parentCategory: 'Income', date: new Date('2026-02-15'), amount: '200.00' },
      { category: 'Revenue', parentCategory: 'Income', date: new Date('2026-03-15'), amount: '400.00' },
    ],
    dbAdmin,
  );
});

afterAll(async () => {
  if (createdOrgs.length) await dbAdmin.delete(orgs).where(inArray(orgs.id, createdOrgs));
});

async function revenueTotal(filters?: Parameters<typeof getChartData>[1]): Promise<number> {
  const data = await getChartData(orgId, filters, undefined, dbAdmin, datasetId);
  return data.revenueTrend.reduce((sum, point) => sum + point.revenue, 0);
}

// The category list behind the dashboard's filter dropdown is built two
// different ways in getChartData: a SELECT DISTINCT ... ORDER BY category when a
// date filter is active, and a JS Set plus .sort() when one is not. Those are two
// different sort implementations over the same values, and charts.test.ts covers
// each path with the fixture ['Payroll','Rent','Utilities'], which is uniformly
// capitalised and therefore cannot tell them apart.
let catOrgId: number;
let catDatasetId: number;

beforeAll(async () => {
  const [org] = await dbAdmin
    .insert(orgs)
    .values({ name: 'chart categories', slug: `${suffix}-cats` })
    .returning({ id: orgs.id });
  catOrgId = org!.id;
  createdOrgs.push(catOrgId);

  const [dataset] = await dbAdmin
    .insert(datasets)
    .values({ orgId: catOrgId, name: 'Categories' })
    .returning({ id: datasets.id });
  catDatasetId = dataset!.id;

  // Mixed case on purpose. A CSV upload only trims the category column and the
  // Shopify adapter uses the product title, so a real dataset mixes case freely.
  // 'advertising' is the only category with no row inside the March window, which
  // is the case the extra DISTINCT query exists to handle.
  await insertBatch(
    catOrgId,
    catDatasetId,
    [
      { category: 'advertising', parentCategory: 'Expenses', date: new Date('2026-01-10'), amount: '10.00' },
      { category: 'Rent', parentCategory: 'Expenses', date: new Date('2026-01-11'), amount: '20.00' },
      { category: 'bank fees', parentCategory: 'Expenses', date: new Date('2026-03-12'), amount: '30.00' },
      { category: 'Utilities', parentCategory: 'Expenses', date: new Date('2026-03-13'), amount: '40.00' },
    ],
    dbAdmin,
  );
});

async function categories(filters?: Parameters<typeof getChartData>[1]): Promise<string[]> {
  const data = await getChartData(catOrgId, filters, undefined, dbAdmin, catDatasetId);
  return data.availableCategories;
}

describe('getChartData category list', () => {
  // FilterBar maps this array straight to its dropdown options with no re-sort,
  // so whatever order comes back here is the order the owner sees. Applying a
  // date range must not reshuffle it.
  it('comes back in the same order whether or not a date filter is active', async () => {
    const unfiltered = await categories();
    const filtered = await categories({ dateFrom: new Date('2026-01-01') });

    expect(filtered).toEqual(unfiltered);
  });

  // The stated reason the DISTINCT query exists: a filter that hides every row of
  // a category must not remove the category from the dropdown, or the owner
  // cannot filter their way back to it.
  it('keeps a category whose only rows fall outside the filter window', async () => {
    expect(await categories({ dateFrom: new Date('2026-03-01') })).toContain('advertising');
  });
});

describe('getChartData date filtering against real Postgres', () => {
  it('sums every month when no range is given', async () => {
    expect(await revenueTotal()).toBe(700);
  });

  // dateFrom alone: the January row has to drop out, which is the half a missing
  // gte() would leave in.
  it('excludes rows before dateFrom', async () => {
    const total = await revenueTotal({ dateFrom: new Date('2026-02-01') });

    expect(total).toBe(600);
  });

  // And the mirror for lte().
  it('excludes rows after dateTo', async () => {
    const total = await revenueTotal({ dateTo: new Date('2026-02-28') });

    expect(total).toBe(300);
  });

  it('keeps only the months inside a closed range', async () => {
    const total = await revenueTotal({
      dateFrom: new Date('2026-02-01'),
      dateTo: new Date('2026-02-28'),
    });

    expect(total).toBe(200);
  });

  // A range with nothing in it must come back empty rather than falling through
  // to everything, which is what dropping the predicates looks like.
  it('returns nothing for a range the data does not reach', async () => {
    const total = await revenueTotal({
      dateFrom: new Date('2027-01-01'),
      dateTo: new Date('2027-12-31'),
    });

    expect(total).toBe(0);
  });

  // The metadata query is deliberately unfiltered: the date pickers need the full
  // span of the dataset, not the span of the current selection, or narrowing once
  // would make it impossible to widen again.
  it('reports the full date range regardless of the filter applied', async () => {
    const narrowed = await getChartData(
      orgId,
      { dateFrom: new Date('2026-02-01'), dateTo: new Date('2026-02-28') },
      undefined,
      dbAdmin,
      datasetId,
    );

    expect(narrowed.dateRange?.min).toContain('2026-01');
    expect(narrowed.dateRange?.max).toContain('2026-03');
  });
});
