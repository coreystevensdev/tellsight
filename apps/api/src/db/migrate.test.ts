import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

// DW-240: both scripts used to fall back from DATABASE_ADMIN_URL to
// DATABASE_URL. That connects as app_user, which cannot bypass RLS, so a data
// migration's UPDATE matched zero rows, raised nothing, and got recorded as
// applied. These spawn the real scripts because the check runs at module load
// and calls process.exit, which is not reachable from an import.
//
// DATABASE_URL is deliberately present and pointed at a port nothing listens
// on. If the fallback ever comes back, the script gets past the env check and
// fails trying to connect, so asserting the exact message is what separates
// "refused up front" from "failed later for an unrelated reason".
const API_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
// tsc skips a script whose text hasn't changed, so its own mtime can predate a
// good build. The build copies this file last thing, every time.
const LAST_BUILD = join(API_ROOT, 'dist/services/curation/config/scoring-weights.json');
const UNREACHABLE = 'postgresql://app_user:app@127.0.0.1:1/analytics';

// Two budgets, and the order between them is the point. The spawnSync kill has
// to fire first so the signal check below can say "killed, not a wrong exit
// code"; if vitest's own budget were the smaller one it would kill the test and
// that message would never run. Nominal cost is 0.5s per case now that nothing
// is compiled, so 20s is already a hang rather than a slow host.
const SPAWN_TIMEOUT_MS = 20_000;
const SPAWN_BUDGET_MS = 30_000;

// Spawns the built script rather than `npx tsx src/...`. tsx compiles the whole
// import graph before the script can refuse to run, measured at 27.9s on this
// machine, and on 2026-12-03 a CI runner took it past the 60s spawnSync kill.
// A kill leaves `status` null, so the failure read as "expected null to be 1",
// which looks like the script exited wrong and is really a timeout. Built, the
// same refusal costs 0.5s with no compile to be slow about.
//
// The tradeoff is staleness: a dist older than its source would pass against
// code that is no longer there. `pnpm test` builds first, and the mtime check
// covers anyone running this file on its own.
function builtScript(name: 'migrate' | 'seed'): string {
  const built = join(API_ROOT, 'dist', 'db', `${name}.js`);
  const source = join(API_ROOT, 'src', 'db', `${name}.ts`);

  if (!existsSync(built)) {
    throw new Error(`${built} is missing. These cases spawn the built scripts: run pnpm build in apps/api.`);
  }
  if (statSync(LAST_BUILD).mtimeMs < statSync(source).mtimeMs) {
    throw new Error(`${source} has changed since the last build. Run pnpm build in apps/api.`);
  }
  return built;
}

function runWithoutAdminUrl(name: 'migrate' | 'seed') {
  // Typed as ProcessEnv so the spread keeps its index signature and the delete
  // below type-checks.
  const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: UNREACHABLE };
  delete env.DATABASE_ADMIN_URL;

  const result = spawnSync(process.execPath, [builtScript(name)], {
    cwd: API_ROOT,
    env,
    encoding: 'utf8',
    timeout: SPAWN_TIMEOUT_MS,
  });

  // Say what happened. Without this a kill surfaces as a failed assertion on
  // `status`, which sent the last investigation looking for a wrong exit code.
  if (result.signal) {
    throw new Error(
      `${name} was killed by ${result.signal} after ${SPAWN_TIMEOUT_MS}ms instead of exiting. ` +
        `stdout: ${result.stdout?.slice(0, 300)} stderr: ${result.stderr?.slice(0, 300)}`,
    );
  }
  return result;
}


describe('migration and seed scripts require the admin database URL', () => {
  it('migrate.ts refuses to run on DATABASE_URL alone', { timeout: SPAWN_BUDGET_MS }, () => {
    const result = runWithoutAdminUrl('migrate');

    expect(result.stderr).toContain('DATABASE_ADMIN_URL is required for migrations');
    expect(result.status).toBe(1);
    // Nothing should have been attempted against the database.
    expect(result.stdout).not.toContain('Running database migrations');
  });

  it('seed.ts refuses to run on DATABASE_URL alone', { timeout: SPAWN_BUDGET_MS }, () => {
    const result = runWithoutAdminUrl('seed');

    expect(result.stderr).toContain('DATABASE_ADMIN_URL is required for seeding');
    expect(result.status).toBe(1);
  });
});

// DW-287. Drizzle applies a migration only when its journal `when` is strictly
// greater than the last applied one, so two entries sharing a timestamp make the
// second unapplicable: it is skipped with no error, the deploy goes green, and
// the column is simply absent. 0049 shipped that way on 2026-11-16 because it
// was hand-authored with the same `when` as 0048. Nothing caught it until a
// query failed in production.
describe('the migration journal', () => {
  const journal = JSON.parse(
    readFileSync(join(API_ROOT, 'drizzle/migrations/meta/_journal.json'), 'utf8'),
  ) as { entries: { idx: number; when: number; tag: string }[] };

  it('has entries to check, so this cannot pass vacuously', () => {
    expect(journal.entries.length).toBeGreaterThan(40);
  });

  it('gives every migration a timestamp strictly later than the one before it', () => {
    const offenders = journal.entries
      .slice(1)
      .filter((e, i) => e.when <= journal.entries[i]!.when)
      .map((e) => `${e.tag} (when ${e.when})`);

    expect(offenders).toEqual([]);
  });

  it('numbers entries consecutively, so none is missing from the sequence', () => {
    expect(journal.entries.map((e) => e.idx)).toEqual(journal.entries.map((_, i) => i));
  });
});
