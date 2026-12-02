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
      // Ratchet re-measured 2026-12-01: 90.34% statements, 88.13% branches,
      // 74.00% functions and 92.16% lines, across 216 tests. All four climbed
      // from the 2026-10-29 reading.
      //
      // Functions sits at exactly 37 of 50, so the floor is 73 rather than 74.
      // It makes no behavioural difference, since one more uncovered function is
      // 37/51 and fails either way, but a floor on top of the measured value
      // leaves nothing for a denominator change.
      //
      // Repeats byte-identical across runs. Branches at 88.13% against a floor
      // of 88 looks thin and is not: 52 of 59 is 88.14% and 51 of 59 is 86.44%,
      // so no value exists in between and the floor fails exactly when a branch
      // is lost.
      thresholds: {
        statements: 90,
        branches: 88,
        functions: 73,
        lines: 92,
      },
    },
  },
});
