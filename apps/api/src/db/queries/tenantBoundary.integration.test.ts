import { inArray } from 'drizzle-orm';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { ANALYTICS_EVENTS } from 'shared/constants';

import { orgs, users } from '../schema.js';
import { createDataset, getDatasetById, getDatasetsByOrg } from './datasets.js';
import { insertBatch, getRowsByDataset, getRowCount } from './dataRows.js';
import { upsert, getByOrgAndProvider } from './integrationConnections.js';
import { recordEvent, getEventsByOrg } from './analyticsEvents.js';
import { record as recordAudit, query as queryAudit } from './auditLogs.js';
import * as alertRulesQueries from './alertRules.js';
import { createInvite, deleteInvite, findByTokenHash, getActiveInvites, markUsed } from './orgInvites.js';
import { dbAdmin } from '../../lib/db.js';

// Every helper here takes an orgId and filters on it. That predicate is the
// tenant boundary, and the unit tests mock at db.query.<table>.findFirst or
// .findMany and assert only that a query ran, so deleting it leaves them green
// while one org reads another's datasets, rows, OAuth connections, analytics and
// audit trail.
//
// Two orgs are seeded with the same shapes of data, and every case asks org A's
// question and requires that none of org B's rows come back. Seeding both is the
// point: with the predicate gone the query returns whatever is there, so there
// has to be something wrong for it to return.
//
// Runs with dbAdmin, which bypasses RLS. That is deliberate. RLS is a second
// layer tested in rls.integration.test.ts; this asks whether the query itself
// filters, which is what the mocked tests claimed to check.

const suffix = `tenant-${process.pid}`;
const createdOrgs: number[] = [];
const createdUsers: number[] = [];

let orgA: number;
let orgB: number;
let datasetA: number;
let datasetB: number;
let ruleA: number;
let inviteA: number;
let userA: number;

async function seedOrg(label: string) {
  const [org] = await dbAdmin
    .insert(orgs)
    .values({ name: `${label} ${suffix}`, slug: `${label}-${suffix}` })
    .returning();
  createdOrgs.push(org!.id);

  const [user] = await dbAdmin
    .insert(users)
    .values({ email: `${label}-${suffix}@example.com`, name: label })
    .returning();
  createdUsers.push(user!.id);

  const dataset = await createDataset(org!.id, { name: `${label}.csv` }, dbAdmin);

  await insertBatch(
    org!.id,
    dataset!.id,
    [{ category: `${label}-category`, date: new Date('2026-01-15'), amount: '100.00' }],
    dbAdmin,
  );

  await upsert(
    {
      orgId: org!.id,
      provider: 'quickbooks',
      providerTenantId: `realm-${label}`,
      encryptedRefreshToken: `refresh-${label}`,
      encryptedAccessToken: `access-${label}`,
      accessTokenExpiresAt: new Date(Date.now() + 3_600_000),
    },
    dbAdmin,
  );

  await recordEvent(org!.id, user!.id, ANALYTICS_EVENTS.DASHBOARD_VIEWED, { label }, dbAdmin);
  await recordAudit({ orgId: org!.id, userId: user!.id, action: `audit.${label}` });

  const rule = await alertRulesQueries.create(
    org!.id,
    user!.id,
    { kind: 'margin_drops', threshold: { percent: 5 } },
    dbAdmin,
  );

  const invite = await createInvite(
    org!.id,
    `hash-${label}-${suffix}`,
    user!.id,
    new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    dbAdmin,
  );

  return {
    orgId: org!.id,
    userId: user!.id,
    datasetId: dataset!.id,
    ruleId: rule.id,
    inviteId: invite.id,
  };
}

beforeAll(async () => {
  const a = await seedOrg('org-a');
  const b = await seedOrg('org-b');
  orgA = a.orgId;
  datasetA = a.datasetId;
  userA = a.userId;
  ruleA = a.ruleId;
  inviteA = a.inviteId;
  orgB = b.orgId;
  datasetB = b.datasetId;
});

afterAll(async () => {
  if (createdOrgs.length) await dbAdmin.delete(orgs).where(inArray(orgs.id, createdOrgs));
  if (createdUsers.length) await dbAdmin.delete(users).where(inArray(users.id, createdUsers));
});

describe('datasets stay inside their org', () => {
  it('finds its own dataset by id', async () => {
    const found = await getDatasetById(orgA, datasetA, dbAdmin);
    expect(found).toBeDefined();
    expect(found!.orgId).toBe(orgA);
  });

  // Drop eq(datasets.orgId) and this returns org B's dataset to org A.
  it('does not find another org dataset by id', async () => {
    expect(await getDatasetById(orgA, datasetB, dbAdmin)).toBeUndefined();
  });

  it('lists only its own datasets', async () => {
    const list = await getDatasetsByOrg(orgA, dbAdmin);
    expect(list.length).toBeGreaterThan(0);
    expect(list.every((d) => d.orgId === orgA)).toBe(true);
  });
});

describe('data rows stay inside their org', () => {
  it('reads only its own rows', async () => {
    const rows = await getRowsByDataset(orgA, datasetA, dbAdmin);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.orgId === orgA)).toBe(true);
  });

  // orgA paired with orgB's dataset. Drop either predicate and rows come back.
  it('reads nothing for another org dataset', async () => {
    expect(await getRowsByDataset(orgA, datasetB, dbAdmin)).toHaveLength(0);
    expect(await getRowCount(orgA, datasetB, dbAdmin)).toBe(0);
  });
});

describe('integration connections stay inside their org', () => {
  it('finds its own connection', async () => {
    const conn = await getByOrgAndProvider(orgA, 'quickbooks', dbAdmin);
    expect(conn).not.toBeNull();
    expect(conn!.orgId).toBe(orgA);
    expect(conn!.providerTenantId).toBe('realm-org-a');
  });

  // Both orgs have a quickbooks connection, so dropping eq(orgId) hands org A
  // whichever row comes first, and these rows hold OAuth tokens.
  it('never returns another org connection for the same provider', async () => {
    const conn = await getByOrgAndProvider(orgB, 'quickbooks', dbAdmin);
    expect(conn!.orgId).toBe(orgB);
    expect(conn!.providerTenantId).toBe('realm-org-b');
  });
});

describe('analytics and audit stay inside their org', () => {
  it('returns only its own analytics events', async () => {
    const events = await getEventsByOrg(orgA, { limit: 100 }, dbAdmin);
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((e) => e.orgId === orgA)).toBe(true);
  });

  it('returns only its own audit entries when filtered by org', async () => {
    const rows = await queryAudit({ orgId: orgA, limit: 100 });
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.action === 'audit.org-a')).toBe(true);
  });
});

// Neither of the next two modules had an integration test of any kind, and both
// carry a boundary that only a real database can be asked about: every helper
// takes an orgId and pairs it with a row id in the WHERE clause, so dropping the
// org half turns "read my rule" into "read any rule by id".
describe('alert rules stay inside their org', () => {
  it('does not find another org rule by id', async () => {
    expect(await alertRulesQueries.getById(orgA, ruleA, dbAdmin)).not.toBeNull();
    expect(await alertRulesQueries.getById(orgB, ruleA, dbAdmin)).toBeNull();
  });

  it('refuses to update another org rule, and leaves it alone', async () => {
    const updated = await alertRulesQueries.update(
      orgB,
      ruleA,
      { kind: 'margin_drops', threshold: { percent: 99 } },
      dbAdmin,
    );

    expect(updated).toBeNull();
    const mine = await alertRulesQueries.getById(orgA, ruleA, dbAdmin);
    expect(mine!.threshold).toEqual({ percent: 5 });
  });

  it('refuses to delete another org rule, and leaves it live', async () => {
    expect(await alertRulesQueries.softDelete(orgB, ruleA, dbAdmin)).toBeNull();
    expect(await alertRulesQueries.getById(orgA, ruleA, dbAdmin)).not.toBeNull();
  });

  it('lists only its own rules', async () => {
    const rules = await alertRulesQueries.getByOrgId(orgA, dbAdmin);
    expect(rules.map((r) => r.orgId)).toEqual([orgA]);
  });

  // idx_alert_rules_org_kind_active is a unique index with a
  // `where deleted_at is null` clause, and the partial half is the part that
  // matters: an owner who deletes a rule has to be able to make it again. A
  // table-wide unique index would pass the conflict test above and lock them
  // out of their own kind forever.
  it('allows one active rule per kind, and allows it again once deleted', async () => {
    const org = await seedOrg('org-kind');

    await expect(
      alertRulesQueries.create(
        org.orgId,
        org.userId,
        { kind: 'margin_drops', threshold: { percent: 7 } },
        dbAdmin,
      ),
    ).rejects.toThrow(/already exists/);

    await alertRulesQueries.softDelete(org.orgId, org.ruleId, dbAdmin);

    const remade = await alertRulesQueries.create(
      org.orgId,
      org.userId,
      { kind: 'margin_drops', threshold: { percent: 7 } },
      dbAdmin,
    );
    expect(remade.id).not.toBe(org.ruleId);
    expect(await alertRulesQueries.getByOrgId(org.orgId, dbAdmin)).toHaveLength(1);
  });
});

describe('org invites stay inside their org', () => {
  // orgInvites.ts says of deleteInvite: "Scoped to the org so an owner cannot
  // reach an invite belonging to another one." Nothing checked it. An invite is
  // a bearer token, so revoking someone else's by id is a cross-tenant write.
  it('refuses to revoke another org invite, and leaves it usable', async () => {
    expect(await deleteInvite(orgB, inviteA, dbAdmin)).toBeUndefined();

    const mine = await getActiveInvites(orgA, dbAdmin);
    expect(mine.map((i) => i.id)).toContain(inviteA);
  });

  it('revokes its own', async () => {
    const org = await seedOrg('org-revoke');

    expect(await deleteInvite(org.orgId, org.inviteId, dbAdmin)).toBeDefined();
    expect(await getActiveInvites(org.orgId, dbAdmin)).toHaveLength(0);
  });

  it('lists only its own pending invites', async () => {
    const pending = await getActiveInvites(orgA, dbAdmin);
    expect(pending.map((i) => i.orgId)).toEqual([orgA]);
  });

  // The other two predicates on getActiveInvites. A used invite still listed
  // reads as pending to the owner, and an expired one offers a join link that
  // the accept path will refuse.
  it('hides an invite once it has been used', async () => {
    const org = await seedOrg('org-used');

    await markUsed(org.inviteId, userA, dbAdmin);
    expect(await getActiveInvites(org.orgId, dbAdmin)).toHaveLength(0);
  });

  it('hides an invite that has expired', async () => {
    const org = await seedOrg('org-expired');
    const expired = await createInvite(
      org.orgId,
      `hash-expired-${suffix}`,
      org.userId,
      new Date(Date.now() - 60_000),
      dbAdmin,
    );

    const pending = await getActiveInvites(org.orgId, dbAdmin);
    expect(pending.map((i) => i.id)).not.toContain(expired.id);
  });

  // Deliberately not org-scoped: the token hash is the credential, and the
  // caller has no org yet. It has to carry the org back, or the accept path
  // cannot tell which org the holder is joining.
  it('finds an invite by token hash alone, with its org attached', async () => {
    const found = await findByTokenHash(`hash-org-a-${suffix}`, dbAdmin);

    expect(found).toBeDefined();
    expect(found!.orgId).toBe(orgA);
    expect(found!.org.id).toBe(orgA);
  });
});
