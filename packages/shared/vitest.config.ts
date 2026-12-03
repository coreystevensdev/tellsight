import { defineConfig } from 'vitest/config';

import { vitestCachePath } from './src/test/vitestCachePath.js';

export default defineConfig({
  test: {
    fsModuleCachePath: vitestCachePath('shared'),
    globals: true,
    environment: 'node',
    setupFiles: ['./src/test/blockExternalNetwork.ts'],
    include: ['src/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text-summary', 'lcov'],
      // 100 on all four as of 2026-12-02, across 238 tests. Everything in this
      // package is a pure helper, a schema or a constant, so nothing here needs a
      // test double to be reachable and a floor under 100 only hides the next
      // gap.
      //
      // Worth recording why it sat at 90/88/74/92 for so long: twelve of the
      // thirteen uncovered functions were the regex factories in
      // constants/index.ts, whose only callers live in apps/web and apps/api. A
      // per-package run cannot see those, so this package was reporting its own
      // public API as dead code.
      thresholds: {
        statements: 100,
        branches: 100,
        functions: 100,
        lines: 100,
      },
    },
  },
});
