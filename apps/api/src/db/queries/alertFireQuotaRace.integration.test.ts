import { eq, inArray } from 'drizzle-orm';
import { describe, it, expect, afterAll } from 'vitest';

import { dbAdmin } from '../../lib/db.js';
import { orgs, alertRules, alertRuleFires } from '../schema.js';
import { countRecentByOrgId, createIfUnderQuota } from './alertRuleFires.js';

// createIfUnderQuota is the only thing between an org and more alert emails than
// its quota allows. Two evaluate-org jobs for the same org can both read a count
// under quota before either commits, which is why the insert sits behind
// pg_advisory_xact_lock and re-reads the count inside the transaction.
//
// No unit test can see that. The lock is a SQL statement and the re-read is a
// second query in the same transaction, so a mocked client hands back whatever
// the test told it to and the serialization is never exercised. Same reason
// connectionTokenRotationRace and refreshTokenRotationRace exist.

const createdOrgs: number[] = [];

afterAll(async () => {
  if (createdOrgs.length) await dbAdmin.delete(orgs).where(inArray(orgs.id, createdOrgs));
});

async function seedRule(label: string) {
  const suffix = `${label}-${process.pid}-${Math.random().toString(36).slice(2)}`;
  const [org] = await dbAdmin
    .insert(orgs)
    .values({ name: `Quota ${suffix}`, slug: `quota-${suffix}` })
    .returning({ id: orgs.id });
  createdOrgs.push(org!.id);

  const [rule] = await dbAdmin
    .insert(alertRules)
    .values({ orgId: org!.id, kind: 'margin_drops', threshold: { dropPercent: 5 } })
    .returning({ id: alertRules.id });

  return { orgId: org!.id, ruleId: rule!.id };
}

const fire = (orgId: number, ruleId: number) => ({
  orgId,
  ruleId,
  ruleKind: 'margin_drops' as const,
  trigger: 'margin fell',
  thresholdValue: { dropPercent: 5 },
  currentValue: 9,
  band: 1,
});

describe('alert fire quota', () => {
  // Two concurrent calls through Promise.all do not reproduce this: the work is
  // a handful of microseconds of SQL, so the first transaction usually commits
  // before the second reaches its count, and removing the lock left that version
  // of the test green. The interleave has to be forced.
  it('blocks a second caller until the first commits, then refuses it', async () => {
    const { orgId, ruleId } = await seedRule('lock');

    let second: unknown = 'not settled';
    await dbAdmin.transaction(async (tx) => {
      // Holds the advisory lock for the life of this transaction, and inserts
      // without committing.
      expect(await createIfUnderQuota(fire(orgId, ruleId), 1, tx)).not.toBeNull();

      // A separate connection. Under READ COMMITTED it cannot see the row above,
      // so the lock is the only thing that can stop it inserting a second one.
      const pending = createIfUnderQuota(fire(orgId, ruleId), 1, dbAdmin);
      void pending.then(
        (row) => { second = row; },
        (err) => { second = err; },
      );

      await new Promise((resolve) => setTimeout(resolve, 300));
      // The assertion that actually tests the lock: still waiting.
      expect(second).toBe('not settled');
    });

    await new Promise((resolve) => setTimeout(resolve, 300));
    // Unblocked by the commit, it re-reads the count and finds the quota met.
    expect(second).toBeNull();

    const rows = await dbAdmin
      .select({ id: alertRuleFires.id })
      .from(alertRuleFires)
      .where(eq(alertRuleFires.orgId, orgId));
    expect(rows).toHaveLength(1);
  });

  it('refuses once the quota is already met', async () => {
    const { orgId, ruleId } = await seedRule('met');

    expect(await createIfUnderQuota(fire(orgId, ruleId), 1, dbAdmin)).not.toBeNull();
    expect(await createIfUnderQuota(fire(orgId, ruleId), 1, dbAdmin)).toBeNull();
    expect(await countRecentByOrgId(orgId, dbAdmin)).toBe(1);
  });

  // The quota is per org, so another org's fires must not consume a slot. The
  // count runs on dbAdmin with RLS bypassed, which is what the evaluator does,
  // so the org predicate in the query is the only thing separating them.
  it('counts only the calling org', async () => {
    const mine = await seedRule('mine');
    const theirs = await seedRule('theirs');

    await createIfUnderQuota(fire(theirs.orgId, theirs.ruleId), 5, dbAdmin);

    expect(await countRecentByOrgId(mine.orgId, dbAdmin)).toBe(0);
    expect(await countRecentByOrgId(theirs.orgId, dbAdmin)).toBe(1);
  });

  // The window is `now() - interval '7 days'`, which Postgres evaluates per
  // query. A Date computed when the module loaded would freeze the window in a
  // long-lived worker and an eight-day-old fire would hold a slot forever.
  it('counts only the last seven days', async () => {
    const { orgId, ruleId } = await seedRule('window');
    await dbAdmin.insert(alertRuleFires).values({
      ...fire(orgId, ruleId),
      firedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000),
    });

    expect(await countRecentByOrgId(orgId, dbAdmin)).toBe(0);
    expect(await createIfUnderQuota(fire(orgId, ruleId), 1, dbAdmin)).not.toBeNull();
  });
});
