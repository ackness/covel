import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, devices } from "@playwright/test";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const e2eBuildOrigin = "http://127.0.0.1:5183";
const e2eServerOrigin = "http://127.0.0.1:3101";

const ALLOWED_VARIANTS = new Set([
  "plain",
  "native",
  "dialog-radix",
  "dialog-base",
]);

const readingCase = process.env.VITE_READING_CASE ?? "";
if (!ALLOWED_VARIANTS.has(readingCase)) {
  throw new Error(
    `VITE_READING_CASE must be one of plain|native|dialog-radix|dialog-base when running apps/web/e2e-exp/playwright.config.ts, got ${JSON.stringify(readingCase)}`,
  );
}

const serverReadingCase = readingCase === "plain" ? "" : readingCase;
const cleanTag = process.env.VITE_READING_CLEAN_MEASURE === "1" ? "-clean" : "";
const runTag = process.env.EXP_RUN_TAG || `${readingCase}${cleanTag}`;

const testHome = mkdtempSync(join(tmpdir(), "covel-e2e-exp-"));
mkdirSync(join(testHome, "worlds"));
mkdirSync(join(testHome, "plugins"));
for (const name of ["test-data-receiver-one", "test-data-receiver-two"]) {
  cpSync(
    join(repoRoot, "tests/fixtures/world-data-receivers", name),
    join(testHome, "plugins", name),
    { recursive: true },
  );
}
process.once("exit", () => rmSync(testHome, { recursive: true, force: true }));

export default defineConfig({
  testDir: ".",
  testMatch: "*.spec.ts",
  outputDir: `../../../tests/e2e/artifacts/exp/${runTag}`,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 45_000,
  expect: { timeout: 10_000 },
  reporter: [
    ["list"],
    [
      "json",
      { outputFile: `../../../tests/e2e/artifacts/exp/${runTag}/results.json` },
    ],
  ],
  use: {
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        baseURL: e2eBuildOrigin,
      },
    },
  ],
  webServer: [
    {
      command:
        "pnpm --filter @covel/server exec tsx --import=../../scripts/ensure-plugin-sdk.mjs src/index.ts",
      cwd: repoRoot,
      env: {
        NODE_ENV: "development",
        STORE_BACKEND: "memory",
        SERVER_PORT: "3101",
        CORS_ORIGIN: e2eBuildOrigin,
        COVEL_HOME: testHome,
        COVEL_USER_WORLDS_DIR: join(testHome, "worlds"),
        COVEL_USER_PLUGINS_DIR: join(testHome, "plugins"),
        COVEL_SERVER_LOG_FILE: "",
        RATE_LIMIT_RPM: "100000",
      },
      url: `${e2eServerOrigin}/api/health`,
      reuseExistingServer: false,
      gracefulShutdown: { signal: "SIGTERM", timeout: 5_000 },
      timeout: 60_000,
    },
    {
      command:
        "pnpm --filter @covel/web e2e:serve --host 127.0.0.1 --port 5183",
      cwd: repoRoot,
      env: {
        RUNTIME_PORT: "3101",
        VITE_READING_CASE: serverReadingCase,
        VITE_READING_CLEAN_MEASURE:
          process.env.VITE_READING_CLEAN_MEASURE ?? "",
      },
      url: e2eBuildOrigin,
      reuseExistingServer: false,
      gracefulShutdown: { signal: "SIGTERM", timeout: 5_000 },
      timeout: 120_000,
    },
  ],
});
