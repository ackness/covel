import base, { sharedModuleConfig } from "../../vitest.base.js";

// Module-level `vi.mock` suites stay isolated while the remaining storage
// suites share one module graph. Enforced by scripts/tests/vitest-isolation.test.mjs.
const isolatedFiles = [
  "tests/entrypoints.test.ts",
  "tests/pg-test-db.test.ts",
  "tests/sqlite-media-file-deletion.test.ts",
];

// The shared time limits apply here too: the PostgreSQL files create and drop
// a real database, and a drop that waits for a checkpoint or retries takes
// longer than Vitest's default of 10 s for a hook on a loaded machine.
export default {
  ...base,
  test: {
    fileParallelism: false,
    coverage: base.test.coverage,
    projects: [
      {
        ...sharedModuleConfig,
        test: {
          ...sharedModuleConfig.test,
          name: "shared",
          fileParallelism: false,
          exclude: isolatedFiles,
        },
      },
      {
        ...base,
        test: {
          ...base.test,
          name: "isolated",
          isolate: true,
          fileParallelism: false,
          include: isolatedFiles,
        },
      },
    ],
  },
};
