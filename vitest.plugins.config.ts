import { sharedModuleConfig } from "./vitest.base.ts";

// Runs every bundled plugin's Vitest suite in a single process instead of
// spawning 26 cold Vite/Vitest instances under Turbo. Each plugin keeps its
// own `vitest.config.ts` so `pnpm --filter @covel/plugin-<id> test` still
// works in isolation. Enforced by `scripts/tests/vitest-isolation.test.mjs`.
export default {
  ...sharedModuleConfig,
  test: {
    ...sharedModuleConfig.test,
    include: ["plugins/*/tests/**/*.test.{js,ts}"],
  },
};
