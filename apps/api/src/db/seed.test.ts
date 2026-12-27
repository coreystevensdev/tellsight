import { getTableName, type Table } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildSeedRows, SEED_DATASET_NAME } from './seedData.js';

const ORG_ID = 7;
const DATASET_ID = 42;

const findOrg = vi.fn();
const findDataset = vi.fn();
const askClaude = vi.fn();
const closeConnection = vi.fn();

let inserted: Record<string, unknown>;
let newRows: Record<string, Array<{ id: number }>>;

// No execute on purpose. The seed's role bypasses row-level security, so a
// SET LOCAL creeping back in should fail every test here.
const tx = {
  query: {
    orgs: { findFirst: findOrg },
    datasets: { findFirst: findDataset },
  },
  insert: (table: Table) => ({
    values(values: unknown) {
      const name = getTableName(table);
      inserted[name] = values;
      const returning = async () => newRows[name] ?? [];
      return { returning, onConflictDoNothing: () => ({ returning }) };
    },
  }),
};

vi.mock('drizzle-orm/postgres-js', () => ({
  drizzle: () => ({ transaction: (fill: (t: typeof tx) => Promise<void>) => fill(tx) }),
}));

vi.mock('postgres', () => ({ default: () => ({ end: closeConnection }) }));

vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    messages = { create: askClaude };
  },
}));

// The prompt code logs, and the real logger wants the whole app's environment.
vi.mock('../lib/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// seed.ts runs when it's imported and closes its connection once it's done.
async function runSeed(claudeKey = '') {
  vi.stubEnv('DATABASE_ADMIN_URL', 'postgres://seed-test');
  vi.stubEnv('CLAUDE_API_KEY', claudeKey);
  vi.resetModules();
  await import('./seed.js');
  await vi.waitFor(() => expect(closeConnection).toHaveBeenCalled(), { timeout: 5_000 });
}

describe('seed', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(console, 'info').mockReturnValue();
    vi.spyOn(console, 'warn').mockReturnValue();
    inserted = {};
    newRows = { orgs: [{ id: ORG_ID }], users: [{ id: 3 }], datasets: [{ id: DATASET_ID }] };
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('adds only the owner when the demo already has its data', async () => {
    findOrg.mockResolvedValue({ id: ORG_ID });
    findDataset.mockResolvedValue({ id: DATASET_ID });

    await runSeed();

    expect(Object.keys(inserted)).toEqual(['users', 'user_orgs']);
  });

  it.each([
    ['a new database', undefined, [{ id: ORG_ID }]],
    ['a demo org that has no data', { id: ORG_ID }, []],
  ])('fills %s', async (_where, existingOrg, insertedOrg) => {
    findOrg.mockResolvedValue(existingOrg);
    newRows.orgs = insertedOrg;

    await runSeed();

    const ids = { orgId: ORG_ID, datasetId: DATASET_ID };
    const rows = inserted.data_rows as Array<{ category: string; parentCategory: string }>;
    const plans = inserted.category_plans as Array<{ category: string }>;
    const spending = rows.filter((r) => r.parentCategory === 'Expenses').map((r) => r.category);

    expect(inserted.datasets).toMatchObject({
      orgId: ORG_ID,
      name: SEED_DATASET_NAME,
      isSeedData: true,
    });
    expect(rows).toHaveLength(buildSeedRows().length);
    for (const row of rows) expect(row).toMatchObject(ids);
    expect(new Set(plans.map((p) => p.category))).toEqual(new Set(spending));
    expect(inserted.ai_summaries).toMatchObject({ ...ids, isSeed: true });
  });

  it.each([
    ['there is no key', ''],
    ['the call to Claude fails', 'a-key-that-fails'],
  ])('stores the sample text when %s', async (_why, claudeKey) => {
    askClaude.mockRejectedValue(new Error('invalid x-api-key'));

    await runSeed(claudeKey);

    expect(askClaude).toHaveBeenCalledTimes(claudeKey ? 1 : 0);
    expect(inserted.ai_summaries).toMatchObject({
      content: expect.stringContaining('This is sample text'),
      promptVersion: 'sample',
    });
  });

  it("stores Claude's text when it answers", async () => {
    askClaude.mockResolvedValue({
      content: [
        { type: 'thinking', thinking: 'Payroll stands out.' },
        { type: 'text', text: 'Payroll jumped in October.' },
      ],
      usage: { output_tokens: 9 },
    });

    await runSeed('a-key-that-works');

    expect(inserted.ai_summaries).toMatchObject({
      content: 'Payroll jumped in October.',
      promptVersion: expect.stringMatching(/^v/),
    });
  });
});
