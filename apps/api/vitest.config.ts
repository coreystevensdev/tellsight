import { configDefaults, defineConfig } from 'vitest/config';

import { vitestCachePath } from '../../packages/shared/src/test/vitestCachePath.js';

export default defineConfig({
  test: {
    fsModuleCachePath: vitestCachePath('api'),
    globals: true,
    environment: 'node',
    setupFiles: ['../../packages/shared/src/test/blockExternalNetwork.ts'],
    fileParallelism: false,
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    // rls.integration.test.ts hits a real Postgres role and runs under its
    // own project (vitest.integration.config.ts) with a CI job that provides
    // the service container; the default run has no DB to connect to.
    exclude: [...configDefaults.exclude, 'src/**/*.integration.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text-summary', 'lcov'],
      // CI ratchet re-measured 2026-12-03: 90.08% statements, 83.75% branches,
      // 86.79% functions and 90.86% lines. Branches stays at 83 because 83.75
      // does not reach 84. The branch figure moved down 0.02 from the 12-02
      // reading without losing a covered branch: the denominator shrank by six
      // when two duplicated error predicates and a redundant SQL ORDER BY came
      // out of db/queries.
      //
      // Two execution contexts are absent from these figures, which is worth
      // knowing before anyone reads a 0% file here as dead code. The
      // real-Postgres project is excluded just above, so a query module covered
      // only by an .integration.test.ts reads as untouched, which is the true
      // state of orgFinancials.ts and categoryPlans.ts. And renderChart.ts runs
      // the email charts in a worker thread it loads from dist/, which v8 does
      // not instrument, so CashFlowEmailChart and MarginEmailChart report 0%
      // while rendering real PNGs in this suite on every run.
      //
      // Vitest compares the exact figure with >=, verified: 90.34% fails a
      // 90.4% threshold and an exact tie passes. So there is no rounding slack
      // to leave room for, unlike coverage.py, which needs precision = 2 to
      // stop a floor of N passing at N minus 0.4.
      //
      // Correcting an earlier claim here that this suite repeats byte-identical
      // across runs. It does not. Two consecutive runs on identical code
      // measured 7967/8844 and 7968/8844 statements, and the drift is one
      // statement, one branch and one line, always the same place:
      // renderChart.ts:152, the defensive settle() inside the worker's exit
      // handler. It is reached, as a no-op, only when a worker exits non-zero
      // after already posting its message, so whether it runs depends on
      // teardown timing rather than on anything a test asserts.
      //
      // So the floors are set against the lower reading, the same discipline
      // apps/web's config already uses for its jsdom noise. At 90.08% the
      // statements floor has 7 of slack, against 36 branches, 13 functions and
      // 69 lines, and it is the one that will fire first.
      thresholds: {
        statements: 90,
        branches: 83,
        functions: 86,
        lines: 90,
      },
    },
    // vitest's 5000ms default is too tight for this suite under load.
    // integrations.test.ts costs 1211ms in a quiet run and failed twice on
    // 2026-11-20 at 9343ms and 5013ms, a spread that never reproduced. Three
    // files had already hit the same thing and bought room per-file (20s, 30s,
    // 45s); this covers the ones that have not. Nothing without an override
    // runs past 1.3s here, so 15s masks no slow test.
    testTimeout: 15_000,
    pool: 'forks',
    // vitest 4 removed poolOptions; the pool settings are top-level now.
    execArgv: ['--max-old-space-size=4096'],
  },
  resolve: {
    alias: {
      '@': new URL('./src', import.meta.url).pathname,
      'shared/constants': new URL('../../packages/shared/src/constants/index.ts', import.meta.url).pathname,
      'shared/types': new URL('../../packages/shared/src/types/index.ts', import.meta.url).pathname,
      'shared/schemas': new URL('../../packages/shared/src/schemas/index.ts', import.meta.url).pathname,
      // apps/web aliases all five; these two were missing here, so anything
      // importing shared/agent or shared/formatting resolved through the package
      // exports to packages/shared/dist and the suite tested the last build.
      // Verified: gutting routeProposal in src and not rebuilding left
      // evaluateOrg.test.ts at 16/16 green while shared's own suite failed 7.
      // CI builds shared first so it was never wrong there, but the documented
      // dev loop, pnpm -C apps/api test, was.
      'shared/agent': new URL('../../packages/shared/src/agent/index.ts', import.meta.url).pathname,
      'shared/formatting': new URL('../../packages/shared/src/formatting/index.ts', import.meta.url).pathname,
      'shared/benchmarks': new URL('../../packages/shared/src/benchmarks/index.ts', import.meta.url).pathname,
    },
  },
});
