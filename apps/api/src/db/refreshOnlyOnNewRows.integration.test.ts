import { eq } from 'drizzle-orm';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';

import { dbAdmin } from '../lib/db.js';
import { dataRows, datasets, orgs } from './schema.js';
import { touchDataRefreshedIfRowsArrived } from './queries/datasets.js';

// data_refreshed_at is what the digest gate, the stale nudge and the no-new-data
// skip all read, and the column's own comment says it means "when the rows last
// changed". It did not. Every connector called an unconditional touch, so a sync
// that refetched the same transactions still advanced it and the 30-day gate
// could never fire.
//
// Org 2's QuickBooks dataset is the worked example: 38 days of daily syncs, last
// row ingested 2026-10-22, data_refreshed_at reading today, and every digest it
// sent narrating June.
//
// Real Postgres, because the fix is an EXISTS against data_rows.created_at. A
// mocked client returns whatever it was told to and would agree either way.

let orgId: number;
let datasetId: number;
const SLUG = 'refresh-only-on-new-rows-probe';

async function refreshedAt(): Promise<Date> {
  const [row] = await dbAdmin
    .select({ at: datasets.dataRefreshedAt })
    .from(datasets)
    .where(eq(datasets.id, datasetId));
  return row!.at;
}

async function addRow(date: string) {
  await dbAdmin.insert(dataRows).values({
    orgId, datasetId, date: new Date(date), amount: '100.00',
    category: 'Sales', label: 'probe', sourceType: 'csv',
  });
}

beforeAll(async () => {
  await dbAdmin.delete(orgs).where(eq(orgs.slug, SLUG));
  const [org] = await dbAdmin
    .insert(orgs).values({ name: 'refresh probe', slug: SLUG })
    .returning({ id: orgs.id });
  orgId = org!.id;
  const [ds] = await dbAdmin
    .insert(datasets).values({ orgId, name: 'probe', sourceType: 'csv' })
    .returning({ id: datasets.id });
  datasetId = ds!.id;
});

afterAll(async () => {
  await dbAdmin.delete(orgs).where(eq(orgs.slug, SLUG));
});

describe('touchDataRefreshedIfRowsArrived', () => {
  it('does not advance when the sync brought nothing', async () => {
    // Push the column into the past so an unconditional update would be obvious.
    const past = new Date('2026-01-01T00:00:00Z');
    await dbAdmin.update(datasets).set({ dataRefreshedAt: past }).where(eq(datasets.id, datasetId));

    const moved = await touchDataRefreshedIfRowsArrived(orgId, datasetId, dbAdmin);

    expect(moved).toBe(false);
    expect((await refreshedAt()).getTime()).toBe(past.getTime());
  });

  it('advances when a row has arrived since the last refresh', async () => {
    const past = new Date('2026-01-01T00:00:00Z');
    await dbAdmin.update(datasets).set({ dataRefreshedAt: past }).where(eq(datasets.id, datasetId));
    await addRow('2026-02-01');

    const moved = await touchDataRefreshedIfRowsArrived(orgId, datasetId, dbAdmin);

    expect(moved).toBe(true);
    expect((await refreshedAt()).getTime()).toBeGreaterThan(past.getTime());
  });

  // The case the bug actually is: rows exist, but all of them predate the last
  // refresh, which is what a connector refetching the same transactions leaves
  // behind. The row count is healthy and nothing new arrived.
  it('does not advance a second time when no further rows arrive', async () => {
    const before = await refreshedAt();

    const moved = await touchDataRefreshedIfRowsArrived(orgId, datasetId, dbAdmin);

    expect(moved).toBe(false);
    expect((await refreshedAt()).getTime()).toBe(before.getTime());
  });

  // The transaction date is backdated well before the last refresh. Freshness is
  // about when data arrived, not what period it describes, so a late-recorded
  // invoice still counts.
  it('counts a backdated row, since arrival is not the same as transaction date', async () => {
    const before = await refreshedAt();
    await addRow('2025-03-15');

    const moved = await touchDataRefreshedIfRowsArrived(orgId, datasetId, dbAdmin);

    expect(moved).toBe(true);
    expect((await refreshedAt()).getTime()).toBeGreaterThan(before.getTime());
  });

  // The invariant the whole clause rests on, asserted directly rather than via
  // the sequence above, which only fails when the two clocks happen to disagree.
  // data_rows.created_at comes from Postgres defaultNow() and the stamp used to
  // come from the node process, so a node clock behind the database left rows
  // reading as newer than the refresh that had just accounted for them. The
  // next sync advanced again on those same rows. CI caught it intermittently on
  // an unrelated PR after this file passed on its own.
  it('leaves no row looking newer than the refresh it just wrote', async () => {
    await addRow('2026-04-01');
    expect(await touchDataRefreshedIfRowsArrived(orgId, datasetId, dbAdmin)).toBe(true);

    const [{ stragglers }] = await dbAdmin.execute(
      `SELECT count(*)::int AS stragglers FROM data_rows r
         JOIN datasets d ON d.id = r.dataset_id
        WHERE d.id = ${datasetId} AND r.created_at > d.data_refreshed_at`,
    ) as unknown as [{ stragglers: number }];
    expect(stragglers).toBe(0);

    // And therefore the immediate next call declines, every time rather than
    // most of the time.
    expect(await touchDataRefreshedIfRowsArrived(orgId, datasetId, dbAdmin)).toBe(false);
  });

  it('leaves another org dataset alone', async () => {
    const before = await refreshedAt();

    const moved = await touchDataRefreshedIfRowsArrived(orgId + 100_000, datasetId, dbAdmin);

    expect(moved).toBe(false);
    expect((await refreshedAt()).getTime()).toBe(before.getTime());
  });
});
