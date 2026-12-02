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
      // CI ratchet re-measured 2026-12-01: 89.22% statements, 83.27% branches,
      // 85.69% functions and 89.91% lines, across 3,728 tests. All four climbed
      // from the 2026-10-27 reading, so three floors move up and lines stays at
      // 89 because 89.91 does not clear 90.
      //
      // Vitest compares the exact figure with >=, verified: 90.34% fails a
      // 90.4% threshold and an exact tie passes. So there is no rounding slack
      // to leave room for, unlike coverage.py, which needs precision = 2 to
      // stop a floor of N passing at N minus 0.4.
      //
      // This suite repeats byte-identical across runs, so the thin-looking
      // margins are real margin. Coverage is quantized anyway: one lost branch
      // here is 1 of 4,825 and moves the figure further than any of these
      // floors sit from the measurement.
      thresholds: {
        statements: 89,
        branches: 83,
        functions: 85,
        lines: 89,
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
