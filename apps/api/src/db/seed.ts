// Standalone seed script, runs after migrations, before the Express app boots.
// Same exceptions as migrate.ts:
//   - process.env: config.ts validates ALL env vars. Seed runs before app context exists.
//     Only the Claude summary needs them all, and without them it uses the sample text.
//   - console.log: Pino is app-level. Seed output uses console.
//   - Raw Drizzle calls: query functions import lib/db.ts → config.ts → crash.
//     Seed script uses its own drizzle instance directly inside a transaction.
import { drizzle } from 'drizzle-orm/postgres-js';
import { and, eq } from 'drizzle-orm';
import postgres from 'postgres';
import { SEED_ORG } from 'shared/constants';

const SEED_USER_EMAIL = 'demo@tellsight.local';

import { computeStats } from '../services/curation/computation.js';
import * as schema from './schema.js';
import { buildSeedRows, SEED_DATASET_NAME } from './seedData.js';
import { buildSeedSummary } from './seedSummary.js';

// DW-240, same removal as migrate.ts. This one did fail honestly: seeding as
// app_user is refused by the RLS policy on datasets and the surrounding
// transaction takes the org insert back with it. A fallback whose only outcome
// is a confusing error is not worth keeping either.
const dbUrl = process.env.DATABASE_ADMIN_URL;
if (!dbUrl) {
  console.error('DATABASE_ADMIN_URL is required for seeding');
  process.exit(1);
}

const client = postgres(dbUrl, { max: 1 });
const db = drizzle(client, { schema });

/** The demo org shipped with no members at all, which is the orphaned state the
 *  account deletion path now refuses to create, and it meant the k6 load test was
 *  signing tokens for a user that was not in the database. That only passed
 *  because nothing looked. No password hash and no google id, so no auth path can
 *  sign in as it. */
type SeedTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function ensureSeedOwner(tx: SeedTx, orgId: number) {
  const [inserted] = await tx
    .insert(schema.users)
    .values({ email: SEED_USER_EMAIL, name: 'Sunrise Cafe Demo' })
    .onConflictDoNothing({ target: schema.users.email })
    .returning();

  const owner =
    inserted ??
    (await tx.query.users.findFirst({
      where: eq(schema.users.email, SEED_USER_EMAIL),
    }));
  if (!owner) throw new Error('Seed owner vanished between upsert and lookup');

  await tx
    .insert(schema.userOrgs)
    .values({ orgId, userId: owner.id, role: 'owner' })
    .onConflictDoNothing();

  console.info(`Seed org owner is user ${owner.id} (org ${orgId})`);
}

async function seed() {
  // app_admin role has BYPASSRLS, no SET LOCAL needed
  await db.transaction(async (tx) => {
    // Idempotency: check if seed org + seed dataset already exist
    const existing = await tx.query.orgs.findFirst({
      where: eq(schema.orgs.slug, SEED_ORG.slug),
    });

    if (existing) {
      const seedDataset = await tx.query.datasets.findFirst({
        where: and(eq(schema.datasets.orgId, existing.id), eq(schema.datasets.isSeedData, true)),
      });
      if (seedDataset) {
        // Per-resource, not all-or-nothing: the owner arrived after the data did,
        // so every environment already past this point would never get one.
        await ensureSeedOwner(tx, existing.id);
        console.info(`Seed data already exists for "${SEED_ORG.name}", skipping`);
        return;
      }
    }

    // Upsert org, ON CONFLICT prevents race condition if two containers start simultaneously
    const [org] = await tx
      .insert(schema.orgs)
      .values({ name: SEED_ORG.name, slug: SEED_ORG.slug })
      .onConflictDoNothing({ target: schema.orgs.slug })
      .returning();

    // If upsert returned nothing, the org already existed, look it up
    const fallbackOrg =
      org ??
      (await tx.query.orgs.findFirst({
        where: eq(schema.orgs.slug, SEED_ORG.slug),
      }));
    if (!fallbackOrg)
      throw new Error(`Seed org "${SEED_ORG.slug}" vanished between upsert and lookup`);
    const orgId = fallbackOrg.id;

    const [dataset] = await tx
      .insert(schema.datasets)
      .values({
        orgId,
        name: SEED_DATASET_NAME,
        sourceType: 'csv',
        isSeedData: true,
      })
      .returning();

    if (!dataset) throw new Error('Failed to create seed dataset');

    await ensureSeedOwner(tx, orgId);

    const rows = buildSeedRows();
    await tx
      .insert(schema.dataRows)
      .values(rows.map((r) => ({ ...r, orgId, datasetId: dataset.id })));

    console.info(`Seeded "${SEED_ORG.name}" org (id=${orgId}) with ${rows.length} data rows`);

    // Without these the budget-vs-actual chart's empty-data branch is the
    // only one the public demo ever exercises, so accessibility.spec.ts and
    // no-failing-requests.spec.ts give it zero real coverage. Matches the
    // five expense categories buildSeedRows actually generates; anything
    // else would plan against a category this org never spends in.
    await tx.insert(schema.categoryPlans).values([
      { orgId, category: 'Payroll', plannedMonthly: '6000.00' },
      { orgId, category: 'Marketing', plannedMonthly: '1000.00' },
      { orgId, category: 'Rent', plannedMonthly: '3000.00' },
      { orgId, category: 'Supplies', plannedMonthly: '2000.00' },
      { orgId, category: 'Utilities', plannedMonthly: '500.00' },
    ]);

    // Bypasses runFullPipeline because seed uses its own Drizzle instance (standalone
    // postgres connection), not lib/db.ts which pulls in config.ts env validation.
    // The live summary still needs that config, because the prompt code logs. Without it
    // the import below throws and the catch stores the sample text.
    const apiKey = process.env.CLAUDE_API_KEY;
    // Only catches the literal "placeholder". CI's key is a plausible-looking
    // dummy, so it reaches the live call and fails there instead, which is why
    // the catch below has to insert the sample rather than shrug.
    const hasRealKey = apiKey && !apiKey.includes('placeholder');

    const stats = computeStats(rows, { trendMinPoints: 3 });

    // The dashboard works out of the box with no API key.
    const insertSampleSummary = () => {
      const { content, transparencyMetadata } = buildSeedSummary(stats, dataset.id);
      return tx.insert(schema.aiSummaries).values({
        orgId,
        datasetId: dataset.id,
        content,
        transparencyMetadata,
        promptVersion: transparencyMetadata.promptVersion,
        isSeed: true,
      });
    };

    if (!hasRealKey) {
      await insertSampleSummary();
      console.info('Seed summary inserted (sample text, no API key)');
    } else {
      try {
        const { rankInsights } = await import('../services/curation/scoring.js');
        const { assemblePrompt } = await import('../services/curation/assembly.js');

        const Anthropic = (await import('@anthropic-ai/sdk')).default;
        const claude = new Anthropic({
          apiKey: process.env.CLAUDE_API_KEY,
          maxRetries: 2,
          timeout: 30_000, // longer timeout for seed, runs once, not on hot path
        });

        // rankInsights, not scoreInsights: assemblePrompt fills its topN slots
        // from the full ranked pool, not an already-capped one.
        const scored = rankInsights(stats);
        const { system, user, metadata } = assemblePrompt(scored, dataset.id);

        const model = process.env.CLAUDE_MODEL ?? 'claude-sonnet-4-6';
        const message = await claude.messages.create({
          model,
          max_tokens: 1024,
          ...(system && {
            system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
          }),
          messages: [{ role: 'user', content: user }],
        });

        // First text block, not the first block: a thinking model puts one first.
        const textBlock = message.content.find((b) => b.type === 'text');
        const content = textBlock && 'text' in textBlock ? textBlock.text : '';

        await tx.insert(schema.aiSummaries).values({
          orgId,
          datasetId: dataset.id,
          content,
          transparencyMetadata: metadata,
          promptVersion: metadata.promptVersion,
          isSeed: true,
        });

        console.info(
          `Seed AI summary generated (${content.length} chars, ${message.usage.output_tokens} tokens)`,
        );
      } catch (err) {
        // Leaving the org with no summary at all contradicts the promise above.
        // A dud key, a network blip or a rate limit should degrade to the sample
        // text, not to an empty dashboard.
        console.warn('Seed summary generation failed, using the sample text:', (err as Error).message);
        await insertSampleSummary();
      }
    }
  });
}

seed()
  .then(() => client.end())
  .catch(async (err) => {
    console.error('Seed failed:', err);
    await client.end();
    process.exit(1);
  });
