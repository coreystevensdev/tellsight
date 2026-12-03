import { eq, inArray } from 'drizzle-orm';
import { describe, it, expect, afterAll } from 'vitest';
import { ANALYTICS_EVENTS } from 'shared/constants';

import { dbAdmin } from '../../lib/db.js';
import { orgs, analyticsEvents } from '../schema.js';
import { deleteOlderThan, getEventsByOrg, recordEvent } from './analyticsEvents.js';

// Two things here that only a real database can answer.
//
// recordEvent's dedupe rests on idx_analytics_events_dedupe_key, a unique index
// with a `where dedupe_key is not null` clause, and the matching `where` on the
// ON CONFLICT target is what lets Postgres pick that partial index as the
// arbiter. The mocked tests hand back an empty `returning()` to simulate the
// collision, so the index itself was never asked to produce one, and a
// mismatch between the two predicates is an error at query time rather than a
// wrong answer.
//
// deleteOlderThan had no test at all. It takes no client, runs on dbAdmin
// across every org, and a retention sweep that deletes nothing or deletes
// everything is a problem in both directions.

const createdOrgs: number[] = [];
const DAY = 24 * 60 * 60 * 1000;

afterAll(async () => {
  if (createdOrgs.length) await dbAdmin.delete(orgs).where(inArray(orgs.id, createdOrgs));
});

async function seedOrg(label: string): Promise<number> {
  const suffix = `${label}-${process.pid}-${Math.random().toString(36).slice(2)}`;
  const [org] = await dbAdmin
    .insert(orgs)
    .values({ name: `analytics ${suffix}`, slug: `analytics-${suffix}` })
    .returning({ id: orgs.id });
  createdOrgs.push(org!.id);
  return org!.id;
}

const countFor = async (orgId: number) =>
  (await dbAdmin.select({ id: analyticsEvents.id }).from(analyticsEvents).where(eq(analyticsEvents.orgId, orgId)))
    .length;

describe('recordEvent dedupe against the partial unique index', () => {
  it('records the first event with a key and refuses the replay', async () => {
    const orgId = await seedOrg('dedupe');
    const key = `digest-send-${orgId}`;

    const first = await recordEvent(orgId, null, ANALYTICS_EVENTS.DASHBOARD_VIEWED, {}, dbAdmin, key);
    const replay = await recordEvent(orgId, null, ANALYTICS_EVENTS.DASHBOARD_VIEWED, {}, dbAdmin, key);

    expect(first).not.toBeNull();
    expect(replay).toBeNull();
    expect(await countFor(orgId)).toBe(1);
  });

  it('keeps two events apart when their keys differ', async () => {
    const orgId = await seedOrg('two-keys');

    await recordEvent(orgId, null, ANALYTICS_EVENTS.DASHBOARD_VIEWED, {}, dbAdmin, `a-${orgId}`);
    await recordEvent(orgId, null, ANALYTICS_EVENTS.DASHBOARD_VIEWED, {}, dbAdmin, `b-${orgId}`);

    expect(await countFor(orgId)).toBe(2);
  });

  // The ordinary case, and the one that would break loudest: most events carry
  // no key at all and every one of them has to record.
  it('records every unkeyed event', async () => {
    const orgId = await seedOrg('unkeyed');

    await recordEvent(orgId, null, ANALYTICS_EVENTS.DASHBOARD_VIEWED, {}, dbAdmin);
    await recordEvent(orgId, null, ANALYTICS_EVENTS.DASHBOARD_VIEWED, {}, dbAdmin);
    await recordEvent(orgId, null, ANALYTICS_EVENTS.DASHBOARD_VIEWED, {}, dbAdmin);

    expect(await countFor(orgId)).toBe(3);
  });

  // Boolean(dedupeKey) rather than a null check, so an empty string is "no key"
  // on both the write and the conflict branch. Stored as NULL, which is what
  // keeps it out of the unique index instead of claiming the one empty slot.
  it('treats an empty key as no key rather than one shared slot', async () => {
    const orgId = await seedOrg('empty-key');

    await recordEvent(orgId, null, ANALYTICS_EVENTS.DASHBOARD_VIEWED, {}, dbAdmin, '');
    await recordEvent(orgId, null, ANALYTICS_EVENTS.DASHBOARD_VIEWED, {}, dbAdmin, '');

    const rows = await getEventsByOrg(orgId, {}, dbAdmin);
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.dedupeKey)).toEqual([null, null]);
  });
});

describe('deleteOlderThan', () => {
  // A 30-day cutoff against a 60-day-old row. Deliberately not a cutoff of 0:
  // this helper is unscoped by org and runs on dbAdmin, so anything else in the
  // database is in range, and every other row the suite writes is created with
  // defaultNow() and therefore safe from this one.
  it('removes rows past the cutoff and leaves the recent ones', async () => {
    const orgId = await seedOrg('retention');

    const [old] = await dbAdmin
      .insert(analyticsEvents)
      .values({
        orgId,
        eventName: ANALYTICS_EVENTS.DASHBOARD_VIEWED,
        createdAt: new Date(Date.now() - 60 * DAY),
      })
      .returning({ id: analyticsEvents.id });

    const fresh = await recordEvent(orgId, null, ANALYTICS_EVENTS.DASHBOARD_VIEWED, {}, dbAdmin);

    const removed = await deleteOlderThan(30);
    expect(removed).toBeGreaterThanOrEqual(1);

    const left = await dbAdmin
      .select({ id: analyticsEvents.id })
      .from(analyticsEvents)
      .where(eq(analyticsEvents.orgId, orgId));
    const ids = left.map((r) => r.id);

    expect(ids).not.toContain(old!.id);
    expect(ids).toContain(fresh!.id);
  });
});
