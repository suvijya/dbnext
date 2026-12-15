import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/unit/**/*.test.ts'],
    environment: 'node',
    // One process per test file: robustness-edge.test.ts measures its time limits in process CPU time.
    pool: 'forks',
    testTimeout: 20000,
  },
});
