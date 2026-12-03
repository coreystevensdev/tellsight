import { eq, inArray } from 'drizzle-orm';
import { describe, it, expect, afterAll } from 'vitest';

import { dbAdmin } from '../../lib/db.js';
import { orgs, subscriptions } from '../schema.js';
import { updateSubscriptionStatus, getActiveTier, upsertSubscription } from './subscriptions.js';

// Stripe redelivers webhooks. updateSubscriptionStatus is what makes a replay a
// no-op: it returns the number of rows it changed, and the webhook handler reads
// that to decide whether the transition is new work or something it has already
// done. The unit tests hand that number back directly -- mockResolvedValueOnce(1)
// then (0) -- so the predicate producing it was never run. Removing
// ne(subscriptions.status, status) left 882 unit and 102 integration tests green,
// with every replay reporting as new work and firing its side effects again.

const createdOrgs: number[] = [];

afterAll(async () => {
  if (createdOrgs.length) {
    await dbAdmin.delete(orgs).where(inArray(orgs.id, createdOrgs));
  }
});

async function seedSubscription(label: string, status: string): Promise<string> {
  const [org] = await dbAdmin
    .insert(orgs)
    .values({ name: label, slug: `sub-idem-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}` })
    .returning({ id: orgs.id });
  createdOrgs.push(org!.id);

  const stripeSubscriptionId = `sub_${label}_${Date.now()}`;
  await dbAdmin.insert(subscriptions).values({
    orgId: org!.id,
    status,
    plan: 'pro',
    stripeSubscriptionId,
    stripeCustomerId: `cus_${label}`,
  });

  return stripeSubscriptionId;
}

async function seedOrgOnly(label: string): Promise<number> {
  const [org] = await dbAdmin
    .insert(orgs)
    .values({
      name: label,
      slug: `sub-upsert-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    })
    .returning({ id: orgs.id });
  createdOrgs.push(org!.id);
  return org!.id;
}

function upsertParams(orgId: number, over: { status?: string; currentPeriodEnd?: Date | null } = {}) {
  return {
    orgId,
    stripeCustomerId: `cus_upsert_${orgId}`,
    stripeSubscriptionId: `sub_upsert_${orgId}`,
    status: 'active',
    plan: 'pro',
    currentPeriodEnd: null as Date | null,
    ...over,
  };
}

// upsertSubscription's setWhere is the other half of the replay story. It skips
// the write when the row already says exactly this, so returning() comes back
// empty and the caller can tell a real upgrade from a redelivered webhook. The
// five clauses are IS DISTINCT FROM rather than <>, and that is the part no
// mocked test reaches: `<>` against a NULL evaluates NULL rather than true, the
// write would be skipped, and a checkout that completed before Stripe sent a
// period end would never get one.
describe('upsertSubscription against real Postgres', () => {
  it('writes on the first delivery and nothing on an identical redelivery', async () => {
    const orgId = await seedOrgOnly('replay');

    expect(await upsertSubscription(upsertParams(orgId), dbAdmin)).not.toBeNull();
    expect(await upsertSubscription(upsertParams(orgId), dbAdmin)).toBeNull();
  });

  it('writes again when the status actually moves', async () => {
    const orgId = await seedOrgOnly('moves');
    await upsertSubscription(upsertParams(orgId), dbAdmin);

    const changed = await upsertSubscription(upsertParams(orgId, { status: 'past_due' }), dbAdmin);
    expect(changed?.status).toBe('past_due');
  });

  it('treats a period end arriving after a null one as a change', async () => {
    const orgId = await seedOrgOnly('period');
    await upsertSubscription(upsertParams(orgId, { currentPeriodEnd: null }), dbAdmin);

    const end = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    const populated = await upsertSubscription(upsertParams(orgId, { currentPeriodEnd: end }), dbAdmin);

    expect(populated).not.toBeNull();
    expect(populated!.currentPeriodEnd?.getTime()).toBe(end.getTime());
  });

  it('treats a period end being cleared as a change too', async () => {
    const orgId = await seedOrgOnly('cleared');
    const end = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    await upsertSubscription(upsertParams(orgId, { currentPeriodEnd: end }), dbAdmin);

    const cleared = await upsertSubscription(upsertParams(orgId, { currentPeriodEnd: null }), dbAdmin);

    expect(cleared).not.toBeNull();
    expect(cleared!.currentPeriodEnd).toBeNull();
  });
});

describe('updateSubscriptionStatus against real Postgres', () => {
  it('reports one row changed, then zero when the same event is redelivered', async () => {
    const subId = await seedSubscription('replay', 'active');

    expect(await updateSubscriptionStatus(subId, 'past_due', undefined, dbAdmin)).toBe(1);
    expect(await updateSubscriptionStatus(subId, 'past_due', undefined, dbAdmin)).toBe(0);
  });

  it('still reports a change when the status actually moves on', async () => {
    const subId = await seedSubscription('progress', 'active');

    await updateSubscriptionStatus(subId, 'past_due', undefined, dbAdmin);

    expect(await updateSubscriptionStatus(subId, 'canceled', undefined, dbAdmin)).toBe(1);
  });

  it('touches nothing when the subscription id is unknown', async () => {
    expect(await updateSubscriptionStatus('sub_does_not_exist', 'canceled', undefined, dbAdmin)).toBe(0);
  });

  // The other half of the same row: a status the entitlement query does not
  // count as paid has to actually read back as free from a live database, not
  // just from a where clause that was built correctly.
  it('drops the org to free once the subscription goes past_due', async () => {
    const subId = await seedSubscription('revoke', 'active');
    const orgId = createdOrgs[createdOrgs.length - 1]!;

    expect(await getActiveTier(orgId, dbAdmin)).toBe('pro');

    await updateSubscriptionStatus(subId, 'past_due', undefined, dbAdmin);

    expect(await getActiveTier(orgId, dbAdmin)).toBe('free');
  });

  it('writes the status the caller asked for', async () => {
    const subId = await seedSubscription('written', 'active');

    await updateSubscriptionStatus(subId, 'unpaid', undefined, dbAdmin);

    const [row] = await dbAdmin
      .select({ status: subscriptions.status })
      .from(subscriptions)
      .where(eq(subscriptions.stripeSubscriptionId, subId));

    expect(row!.status).toBe('unpaid');
  });
});
