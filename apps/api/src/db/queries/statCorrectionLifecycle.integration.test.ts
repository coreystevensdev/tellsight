import { eq, inArray } from 'drizzle-orm';
import { describe, it, expect, afterAll } from 'vitest';

import { dbAdmin } from '../../lib/db.js';
import { orgs, users, datasets, statCorrections } from '../schema.js';
import {
  createCorrection,
  expireCorrections,
  findById,
  getPendingCorrections,
  resolveCorrection,
} from './statCorrections.js';

// schema.ts says it outright above this table: "idx_stat_corrections_org_stat_active
// (partial unique, status in pending/approved) is what actually enforces the
// one-active-Tier-2-request-per-stat rule; the 409 in the route is UX, the index
// is the real guarantee under concurrent requests."
//
// Nothing asked the index to exist. The unit tests hand createCorrection a
// hand-built error object and assert it becomes a ConflictError, so the
// translation is covered and the constraint producing it is not. The partial
// half is the part worth proving: `status in ('pending','approved')` means a
// rejected request has to free the stat up again, and a correction that does not
// apply going forward is stored with a NULL status and never occupies the slot
// at all.

const suffix = `sc-life-${process.pid}`;
const createdOrgs: number[] = [];
const createdUsers: number[] = [];

afterAll(async () => {
  if (createdOrgs.length) await dbAdmin.delete(orgs).where(inArray(orgs.id, createdOrgs));
  if (createdUsers.length) await dbAdmin.delete(users).where(inArray(users.id, createdUsers));
});

async function seedOrg(label: string) {
  const tag = `${suffix}-${label}-${Math.random().toString(36).slice(2)}`;
  const [org] = await dbAdmin
    .insert(orgs)
    .values({ name: label, slug: tag })
    .returning({ id: orgs.id });
  createdOrgs.push(org!.id);

  const [user] = await dbAdmin
    .insert(users)
    .values({ email: `${tag}@example.com`, name: label })
    .returning({ id: users.id });
  createdUsers.push(user!.id);

  const [dataset] = await dbAdmin
    .insert(datasets)
    .values({ orgId: org!.id, name: `${label} data` })
    .returning({ id: datasets.id });

  return { orgId: org!.id, userId: user!.id, datasetId: dataset!.id };
}

function input(
  seed: { orgId: number; userId: number; datasetId: number },
  statInstanceId: string,
  appliesGoingForward = true,
) {
  return {
    orgId: seed.orgId,
    datasetId: seed.datasetId,
    statInstanceId,
    userId: seed.userId,
    note: `note for ${statInstanceId}`,
    appliesGoingForward,
  };
}

describe('one active correction per stat', () => {
  it('refuses a second request for a stat that already has a pending one', async () => {
    const seed = await seedOrg('dup');
    await createCorrection(input(seed, 'stat:dup'), dbAdmin);

    await expect(createCorrection(input(seed, 'stat:dup'), dbAdmin)).rejects.toThrow(
      /already exists/,
    );
  });

  // The partial half. A rejected request leaves the index, so the owner can file
  // again. A table-wide unique index would pass the case above and lock the stat
  // out of ever being corrected.
  it('frees the stat up once the request is rejected', async () => {
    const seed = await seedOrg('refile');
    const first = await createCorrection(input(seed, 'stat:refile'), dbAdmin);

    await resolveCorrection(first.id, seed.orgId, seed.userId, { status: 'rejected' }, dbAdmin);

    const second = await createCorrection(input(seed, 'stat:refile'), dbAdmin);
    expect(second.id).not.toBe(first.id);
  });

  // appliesGoingForward false stores a NULL status, and NULL is outside
  // `status in ('pending','approved')`, so these never claim the slot.
  it('does not count a correction that does not apply going forward', async () => {
    const seed = await seedOrg('oneoff');

    await createCorrection(input(seed, 'stat:oneoff', false), dbAdmin);
    await createCorrection(input(seed, 'stat:oneoff', false), dbAdmin);
    const stillFree = await createCorrection(input(seed, 'stat:oneoff', true), dbAdmin);

    expect(stillFree.status).toBe('pending');
    const rows = await dbAdmin
      .select({ id: statCorrections.id })
      .from(statCorrections)
      .where(eq(statCorrections.orgId, seed.orgId));
    expect(rows).toHaveLength(3);
  });
});

describe('resolveCorrection', () => {
  it('approves a pending request and refuses to resolve it twice', async () => {
    const seed = await seedOrg('resolve');
    const created = await createCorrection(input(seed, 'stat:resolve'), dbAdmin);
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    const approved = await resolveCorrection(
      created.id,
      seed.orgId,
      seed.userId,
      { status: 'approved', expiresAt },
      dbAdmin,
    );
    expect(approved?.status).toBe('approved');
    expect(approved?.expiresAt?.getTime()).toBe(expiresAt.getTime());

    // The `status = 'pending'` half of the predicate. A redelivered review click
    // must not re-stamp resolvedAt or move an approved row to rejected.
    const again = await resolveCorrection(
      created.id,
      seed.orgId,
      seed.userId,
      { status: 'rejected' },
      dbAdmin,
    );
    expect(again).toBeNull();
    expect((await findById(created.id, seed.orgId, dbAdmin))?.status).toBe('approved');
  });

  it('refuses to resolve another org request, and leaves it pending', async () => {
    const mine = await seedOrg('mine');
    const theirs = await seedOrg('theirs');
    const created = await createCorrection(input(mine, 'stat:cross'), dbAdmin);

    const stolen = await resolveCorrection(
      created.id,
      theirs.orgId,
      theirs.userId,
      { status: 'approved', expiresAt: new Date(Date.now() + 1000) },
      dbAdmin,
    );

    expect(stolen).toBeNull();
    expect(await findById(created.id, theirs.orgId, dbAdmin)).toBeNull();
    expect((await findById(created.id, mine.orgId, dbAdmin))?.status).toBe('pending');
  });
});

describe('expireCorrections', () => {
  // Ancient dates on purpose. This helper is unscoped by org and runs on
  // dbAdmin, so a cutoff anywhere near now would flip approved rows belonging to
  // other files in the suite. Nothing real carries a 1990 expiry.
  const ANCIENT = new Date('1990-01-01');
  const CUTOFF = new Date('1991-01-01');

  it('flips an approved row past its expiry and reports where it was', async () => {
    const seed = await seedOrg('expire');
    const created = await createCorrection(input(seed, 'stat:expire'), dbAdmin);
    await resolveCorrection(
      created.id,
      seed.orgId,
      seed.userId,
      { status: 'approved', expiresAt: ANCIENT },
      dbAdmin,
    );

    const expired = await expireCorrections(CUTOFF, dbAdmin);
    const mine = expired.filter((e) => e.id === created.id);

    expect(mine).toHaveLength(1);
    // orgId and datasetId come back so the caller can invalidate the right
    // ai_summaries entries without a second query.
    expect(mine[0]).toEqual({ id: created.id, orgId: seed.orgId, datasetId: seed.datasetId });
    expect((await findById(created.id, seed.orgId, dbAdmin))?.status).toBe('expired');
  });

  it('leaves a pending row alone however old its expiry looks', async () => {
    const seed = await seedOrg('pending-old');
    const created = await createCorrection(input(seed, 'stat:pending-old'), dbAdmin);
    await dbAdmin
      .update(statCorrections)
      .set({ expiresAt: ANCIENT })
      .where(eq(statCorrections.id, created.id));

    const expired = await expireCorrections(CUTOFF, dbAdmin);

    expect(expired.map((e) => e.id)).not.toContain(created.id);
    expect((await findById(created.id, seed.orgId, dbAdmin))?.status).toBe('pending');
  });

  it('leaves an approved row whose expiry has not arrived', async () => {
    const seed = await seedOrg('not-yet');
    const created = await createCorrection(input(seed, 'stat:not-yet'), dbAdmin);
    await resolveCorrection(
      created.id,
      seed.orgId,
      seed.userId,
      { status: 'approved', expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) },
      dbAdmin,
    );

    const expired = await expireCorrections(CUTOFF, dbAdmin);

    expect(expired.map((e) => e.id)).not.toContain(created.id);
    expect((await findById(created.id, seed.orgId, dbAdmin))?.status).toBe('approved');
  });
});


// The review queue. Two innerJoins, and an inner join drops any row whose join
// target is missing, so the question is whether a correction can outlive its
// dataset and vanish from the queue instead of surfacing for review.
//
// It cannot, and the reason is the schema rather than the query. Checked against
// the live catalogue: org_id and dataset_id are both NOT NULL, so no row can
// carry a key that fails to match, and both foreign keys are ON DELETE CASCADE
// (confdeltype 'c'), so deleting either parent takes the correction with it.
// There is no orphan state for the join to hide.
//
// Worth a test anyway, because that safety is a property of two FK declarations
// and nothing says so. Making either key nullable with ON DELETE SET NULL would
// create exactly the stranded-request case this rules out, and the last case
// below is what would catch it.
describe('getPendingCorrections', () => {
  // Unscoped by org on purpose, since it backs an admin view, so every
  // assertion here filters to its own rows rather than counting the table.
  const mine = async (ids: number[]) =>
    (await getPendingCorrections(dbAdmin)).filter((row) => ids.includes(row.id));

  it('returns a pending request with its org and dataset names joined on', async () => {
    const seed = await seedOrg('queue');
    const created = await createCorrection(input(seed, 'stat:queue'), dbAdmin);

    const [row] = await mine([created.id]);

    expect(row).toBeDefined();
    expect(row!.orgName).toBe('queue');
    expect(row!.datasetName).toBe('queue data');
    expect(row!.statInstanceId).toBe('stat:queue');
    expect(row!.note).toBe('note for stat:queue');
  });

  it('shows nothing that has already been reviewed', async () => {
    const seed = await seedOrg('reviewed');
    const approved = await createCorrection(input(seed, 'stat:a'), dbAdmin);
    const rejected = await createCorrection(input(seed, 'stat:r'), dbAdmin);
    const pending = await createCorrection(input(seed, 'stat:p'), dbAdmin);

    await resolveCorrection(
      approved.id,
      seed.orgId,
      seed.userId,
      { status: 'approved', expiresAt: new Date(Date.now() + 1000) },
      dbAdmin,
    );
    await resolveCorrection(rejected.id, seed.orgId, seed.userId, { status: 'rejected' }, dbAdmin);

    const queued = await mine([approved.id, rejected.id, pending.id]);
    expect(queued.map((r) => r.id)).toEqual([pending.id]);
  });

  // The case that would catch a stranded request. With the cascade, deleting the
  // dataset deletes the correction, so nothing is left for the join to drop.
  // Were dataset_id made nullable with ON DELETE SET NULL, the row would survive
  // with a null key, the innerJoin would skip it, and a request nobody can see
  // would sit unreviewable forever.
  it('cannot strand a request whose dataset was deleted', async () => {
    const seed = await seedOrg('deleted-dataset');
    const created = await createCorrection(input(seed, 'stat:gone'), dbAdmin);
    expect(await mine([created.id])).toHaveLength(1);

    await dbAdmin.delete(datasets).where(eq(datasets.id, seed.datasetId));

    // Gone from the queue because it is gone from the table, not because the
    // join hid it. That difference is the whole point of the case.
    expect(await mine([created.id])).toHaveLength(0);
    expect(await findById(created.id, seed.orgId, dbAdmin)).toBeNull();
  });
});
