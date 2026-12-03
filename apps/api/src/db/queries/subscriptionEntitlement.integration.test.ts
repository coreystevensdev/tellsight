import { inArray } from 'drizzle-orm';
import { describe, it, expect, afterAll } from 'vitest';

import { dbAdmin } from '../../lib/db.js';
import { orgs, subscriptions } from '../schema.js';
import { getActiveTier, getAgentEnabled } from './subscriptions.js';

// Whether an org is on Pro comes down to one WHERE clause: status 'active' with
// a period end still ahead or not yet populated, or status 'canceled' inside a
// paid period that has not run out. Those are time and NULL comparisons
// evaluated by Postgres, so a mocked client can only hand back the row it was
// told to and the predicate never runs.
//
// Both directions matter more than usual here. A predicate matching nothing
// downgrades every paying org to free; one matching everything hands Pro to
// anyone who ever opened a checkout.

const createdOrgs: number[] = [];
const DAY = 24 * 60 * 60 * 1000;

afterAll(async () => {
  if (createdOrgs.length) await dbAdmin.delete(orgs).where(inArray(orgs.id, createdOrgs));
});

interface SeedSub {
  status: string;
  currentPeriodEnd: Date | null;
  agentEnabled?: boolean;
}

async function seedOrgWith(sub: SeedSub | null): Promise<number> {
  const suffix = `${process.pid}-${Math.random().toString(36).slice(2)}`;
  const [org] = await dbAdmin
    .insert(orgs)
    .values({ name: `entitlement ${suffix}`, slug: `entitlement-${suffix}` })
    .returning({ id: orgs.id });
  createdOrgs.push(org!.id);

  if (sub) {
    await dbAdmin.insert(subscriptions).values({
      orgId: org!.id,
      plan: 'pro',
      stripeCustomerId: `cus_${suffix}`,
      stripeSubscriptionId: `sub_${suffix}`,
      ...sub,
    });
  }
  return org!.id;
}

const future = () => new Date(Date.now() + DAY);
const past = () => new Date(Date.now() - DAY);

describe('getActiveTier', () => {
  it('is pro while an active period is still running', async () => {
    const orgId = await seedOrgWith({ status: 'active', currentPeriodEnd: future() });
    expect(await getActiveTier(orgId, dbAdmin)).toBe('pro');
  });

  // The just-completed-checkout case: Stripe has not sent a period end yet, and
  // refusing Pro here is what put paying orgs behind an upgrade button before.
  it('is pro when an active subscription has no period end yet', async () => {
    const orgId = await seedOrgWith({ status: 'active', currentPeriodEnd: null });
    expect(await getActiveTier(orgId, dbAdmin)).toBe('pro');
  });

  it('is free once an active period has run out', async () => {
    const orgId = await seedOrgWith({ status: 'active', currentPeriodEnd: past() });
    expect(await getActiveTier(orgId, dbAdmin)).toBe('free');
  });

  // Cancelling does not cut access off mid-period. The org paid for the period.
  it('is pro for a canceled subscription still inside its paid period', async () => {
    const orgId = await seedOrgWith({ status: 'canceled', currentPeriodEnd: future() });
    expect(await getActiveTier(orgId, dbAdmin)).toBe('pro');
  });

  it('is free for a canceled subscription past its paid period', async () => {
    const orgId = await seedOrgWith({ status: 'canceled', currentPeriodEnd: past() });
    expect(await getActiveTier(orgId, dbAdmin)).toBe('free');
  });

  // A canceled row with no period end does not get an open-ended grace period.
  // The isNotNull in canceledWithGracePeriod is not what makes that true, which
  // is worth saying because it reads like it is: `NULL > now` evaluates to NULL
  // rather than true, so Postgres drops the row either way and deleting that
  // clause leaves this test green. It states the intent; the comparison enforces
  // it.
  it('is free for a canceled subscription with no period end at all', async () => {
    const orgId = await seedOrgWith({ status: 'canceled', currentPeriodEnd: null });
    expect(await getActiveTier(orgId, dbAdmin)).toBe('free');
  });

  // Only 'active' counts. A failed payment is not a live subscription even while
  // the period it was last paid for is still ahead.
  it('is free for past_due inside its period', async () => {
    const orgId = await seedOrgWith({ status: 'past_due', currentPeriodEnd: future() });
    expect(await getActiveTier(orgId, dbAdmin)).toBe('free');
  });

  it('is free with no subscription row at all', async () => {
    expect(await getActiveTier(await seedOrgWith(null), dbAdmin)).toBe('free');
  });

  it('does not read another org subscription', async () => {
    const paying = await seedOrgWith({ status: 'active', currentPeriodEnd: future() });
    const neighbour = await seedOrgWith(null);

    expect(await getActiveTier(paying, dbAdmin)).toBe('pro');
    expect(await getActiveTier(neighbour, dbAdmin)).toBe('free');
  });
});

describe('getAgentEnabled', () => {
  it('reads the flag off a live subscription', async () => {
    const on = await seedOrgWith({ status: 'active', currentPeriodEnd: future(), agentEnabled: true });
    const off = await seedOrgWith({ status: 'active', currentPeriodEnd: future(), agentEnabled: false });

    expect(await getAgentEnabled(on, dbAdmin)).toBe(true);
    expect(await getAgentEnabled(off, dbAdmin)).toBe(false);
  });

  // Same window as the tier, so the flag cannot outlive what was paid for.
  it('is false once the period has run out, flag set or not', async () => {
    const orgId = await seedOrgWith({ status: 'active', currentPeriodEnd: past(), agentEnabled: true });
    expect(await getAgentEnabled(orgId, dbAdmin)).toBe(false);
  });

  it('is false with no subscription row', async () => {
    expect(await getAgentEnabled(await seedOrgWith(null), dbAdmin)).toBe(false);
  });
});
