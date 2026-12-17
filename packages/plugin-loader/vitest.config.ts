import { defineConfig } from "vitest/config";
import { useRunTempDir } from "../../vitest.base.js";

useRunTempDir();

// Module-level `vi.mock` suites stay isolated while the remaining pure loader
// suites share one module graph. Enforced by scripts/tests/vitest-isolation.test.mjs.
const isolatedFiles = ["tests/ui-assets.test.ts"];

const commonTest = {
  environment: "node" as const,
  fileParallelism: false,
  testTimeout: 30_000,
  hookTimeout: 60_000,
  teardownTimeout: 5_000,
  restoreMocks: true,
  unstubEnvs: true,
  unstubGlobals: true,
};

export default defineConfig({
  test: {
    reporters: ["default", "hanging-process"],
    fileParallelism: false,
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov"],
      include: ["src/**/*.ts"],
    },
    projects: [
      {
        test: {
          ...commonTest,
          name: "shared",
          isolate: false,
          include: ["tests/**/*.test.ts"],
          exclude: isolatedFiles,
        },
      },
      {
        test: {
          ...commonTest,
          name: "isolated",
          isolate: true,
          include: isolatedFiles,
        },
      },
    ],
  },
});
