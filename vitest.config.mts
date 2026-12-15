import { defineConfig } from 'vitest/config';

/** Holds the wall-clock-sensitive performance limits; it runs alone, after every other unit test file. */
const TIMING = 'test/unit/robustness-edge.test.ts';

export default defineConfig({
  test: {
    environment: 'node',
    // One process per test file: robustness-edge.test.ts measures its time limits in process CPU time.
    pool: 'forks',
    // Hang guards, not speed limits: the CLI and GitHub Action tests start node and git processes, which
    // can take well over 10 s while 100+ test files share the cores. Speed is checked in the 'timing' project.
    testTimeout: 60000,
    hookTimeout: 60000,
    projects: [
      {
        extends: true,
        test: { name: 'unit', include: ['test/unit/**/*.test.ts'], exclude: [TIMING], sequence: { groupOrder: 0 } },
      },
      {
        // Run after the 'unit' group, so the 1 MB parse limits aren't measured while 100+ files share the cores.
        extends: true,
        test: { name: 'timing', include: [TIMING], sequence: { groupOrder: 1 } },
      },
    ],
  },
});
