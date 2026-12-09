import {
  mkdirSync,
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, devices } from "@playwright/test";
import { selectWebServerModes } from "./scripts/lib/e2e-webserver-selection.mjs";

// Keep the default E2E stack isolated from `pnpm dev`: reusing a long-running
// Vite process can retain a stale dependency-optimization failure, and the
// deterministic browser-checkpoint specs require the browser-private
// MemoryStore profile rather than the normal SQLite development default.
const e2eWebOrigin = "http://127.0.0.1:5181";
const e2eBuildOrigin = "http://127.0.0.1:5183";
const e2eServerOrigin = "http://127.0.0.1:3101";

// Specs run against a production build of the app (apps/web/scripts/
// e2e-serve.mjs): a page loads it far faster than the Vite dev server's
// separate modules, which one Vite process serves to every worker. A spec
// that imports the app's own modules in the page (`import("/src/...")`)
// needs the dev server and runs in the `chromium-dev` project.
const specsDir = new URL("./tests/e2e/", import.meta.url);
const specs = readdirSync(specsDir).filter((name) => name.endsWith(".spec.ts"));
const sourceSpecs = new Set(
  specs.filter((name) =>
    /["'`]\/src\//.test(readFileSync(new URL(name, specsDir), "utf8")),
  ),
);
const { needProd, needDev } = selectWebServerModes(
  process.argv,
  specs,
  sourceSpecs,
);
const ignore = (names: string[]) => names.map((name) => `**/${name}`);
const testHome = process.env.E2E_BASE_URL
  ? undefined
  : mkdtempSync(join(tmpdir(), "covel-e2e-"));
if (testHome) {
  mkdirSync(join(testHome, "worlds"));
  mkdirSync(join(testHome, "plugins"));
  // Real static receivers keep browser and host selection on one catalogue.
  for (const name of ["test-data-receiver-one", "test-data-receiver-two"])
    cpSync(
      new URL(`./tests/fixtures/world-data-receivers/${name}`, import.meta.url),
      join(testHome, "plugins", name),
      { recursive: true },
    );
  // Only remove the temporary profile created by this test process.
  process.once("exit", () =>
    rmSync(testHome, { recursive: true, force: true }),
  );
}

export default defineConfig({
  testDir: "./tests/e2e",
  outputDir: "./tests/e2e/artifacts",
  fullyParallel: true,
  timeout: process.env.CI ? 60_000 : 30_000,
  expect: { timeout: process.env.CI ? 10_000 : 5_000 },
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 1 : undefined,
  reporter: [
    [fileURLToPath(new URL("./scripts/e2e-sharding.mjs", import.meta.url))],
    ["html", { outputFolder: "tests/e2e/report", open: "never" }],
    ["list"],
  ],
  use: {
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "on-first-retry",
  },
  projects: [
    {
      name: "chromium",
      testIgnore: ignore([...sourceSpecs]),
      use: {
        ...devices["Desktop Chrome"],
        baseURL: process.env.E2E_BASE_URL ?? e2eBuildOrigin,
      },
    },
    {
      name: "chromium-dev",
      testIgnore: ignore(specs.filter((name) => !sourceSpecs.has(name))),
      // The dev server transforms each module on its first request, so a
      // page's first paint takes as long as the machine is slow.
      expect: { timeout: 20_000 },
      use: {
        ...devices["Desktop Chrome"],
        baseURL: process.env.E2E_BASE_URL ?? e2eWebOrigin,
      },
    },
  ],
  // An explicit base URL means the caller owns the target environment. The
  // default path starts fresh, dedicated processes and always tears them down.
  webServer: process.env.E2E_BASE_URL
    ? undefined
    : [
        {
          command:
            "pnpm --filter @covel/server exec tsx --import=../../scripts/ensure-plugin-sdk.mjs src/index.ts",
          env: {
            NODE_ENV: "development",
            STORE_BACKEND: "memory",
            SERVER_PORT: "3101",
            CORS_ORIGIN: `${e2eWebOrigin},${e2eBuildOrigin}`,
            COVEL_HOME: testHome!,
            COVEL_USER_WORLDS_DIR: join(testHome!, "worlds"),
            COVEL_USER_PLUGINS_DIR: join(testHome!, "plugins"),
            COVEL_SERVER_LOG_FILE: "",
            // Every worker reaches the server from 127.0.0.1, so the per-IP
            // limit on event streams (60 a minute) would be one budget for
            // the whole suite; `--repeat-each` runs go past it.
            RATE_LIMIT_RPM: "100000",
          },
          url: `${e2eServerOrigin}/api/health`,
          reuseExistingServer: false,
          gracefulShutdown: { signal: "SIGTERM", timeout: 5_000 },
          timeout: process.env.CI ? 120_000 : 60_000,
        },
        ...(needDev
          ? [
              {
                command:
                  "pnpm --filter @covel/web dev --host 127.0.0.1 --port 5181 --strictPort",
                env: { RUNTIME_PORT: "3101" },
                url: e2eWebOrigin,
                reuseExistingServer: false,
                gracefulShutdown: { signal: "SIGTERM", timeout: 5_000 },
                timeout: process.env.CI ? 120_000 : 60_000,
              },
            ]
          : []),
        ...(needProd
          ? [
              {
                command:
                  "pnpm --filter @covel/web e2e:serve --host 127.0.0.1 --port 5183",
                env: { RUNTIME_PORT: "3101" },
                url: e2eBuildOrigin,
                reuseExistingServer: false,
                gracefulShutdown: { signal: "SIGTERM", timeout: 5_000 },
                timeout: process.env.CI ? 180_000 : 120_000,
              },
            ]
          : []),
      ],
});
