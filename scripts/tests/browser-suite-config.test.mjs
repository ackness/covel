import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  findSourceSpecs,
  selectWebServerModes,
} from "../lib/e2e-webserver-selection.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));

// Native TypeScript imports only evaluate the configuration; no runner or
// web server is started. Each CI/local import owns a fresh temporary profile.
async function config(file, ci, t) {
  const previous = {
    CI: process.env.CI,
    E2E_BASE_URL: process.env.E2E_BASE_URL,
  };
  let value;
  try {
    process.env.CI = ci ? "true" : "";
    delete process.env.E2E_BASE_URL;
    const url = new URL(`../../${file}`, import.meta.url);
    url.searchParams.set("ci", String(ci));
    value = (await import(url.href)).default;
  } finally {
    for (const [key, setting] of Object.entries(previous)) {
      if (setting === undefined) delete process.env[key];
      else process.env[key] = setting;
    }
  }
  const home = value.webServer.find((server) => server.env?.COVEL_HOME).env
    .COVEL_HOME;
  assert.equal(dirname(home), resolve(tmpdir()));
  t.after(() => {
    rmSync(home, { recursive: true, force: true });
    assert.equal(existsSync(home), false);
  });
  return value;
}

function ownedServers(value, ci, timeouts) {
  assert.deepEqual(
    value.webServer.map((server) => server.timeout),
    timeouts,
  );
  for (const server of value.webServer) {
    assert.equal(server.reuseExistingServer, false);
    assert.deepEqual(server.gracefulShutdown, {
      signal: "SIGTERM",
      timeout: 5_000,
    });
  }
  const api = value.webServer.find((server) => server.env?.COVEL_HOME);
  assert.equal(api.env.STORE_BACKEND, "memory");
  assert.equal(dirname(api.env.COVEL_HOME), resolve(tmpdir()));
  assert.equal(existsSync(api.env.COVEL_HOME), true);
  assert.equal(value.forbidOnly, ci);
  assert.equal(value.timeout, ci ? 60_000 : 30_000);
  assert.equal(value.expect.timeout, ci ? 10_000 : 5_000);
  assert.equal(value.use.trace, "retain-on-failure");
  assert.equal(value.use.screenshot, "only-on-failure");
}

test("full browser config preserves both automatic routes with bounded CI timings", async (t) => {
  const specsRoot = new URL("../../tests/e2e/", import.meta.url);
  const specs = readdirSync(specsRoot).filter((file) =>
    file.endsWith(".spec.ts"),
  );
  const sourceSpecs = [...findSourceSpecs(specsRoot, specs)];
  assert.ok(sourceSpecs.length > 0 && sourceSpecs.length < specs.length);
  const homes = new Set();
  for (const ci of [false, true]) {
    const value = await config("playwright.config.ts", ci, t);
    ownedServers(
      value,
      ci,
      ci ? [120_000, 120_000, 180_000] : [60_000, 60_000, 120_000],
    );
    assert.equal(value.fullyParallel, true);
    assert.equal(value.workers, ci ? 1 : undefined);
    assert.equal(value.retries, ci ? 2 : 0);
    assert.deepEqual(
      value.projects.map((project) => project.name),
      ["chromium", "chromium-dev"],
    );
    const [production, dev] = value.projects;
    assert.deepEqual(
      production.testIgnore,
      sourceSpecs.map((file) => `**/${file}`),
    );
    assert.deepEqual(
      dev.testIgnore,
      specs
        .filter((file) => !sourceSpecs.includes(file))
        .map((file) => `**/${file}`),
    );
    assert.equal(production.use.baseURL, "http://127.0.0.1:5183");
    assert.equal(dev.use.baseURL, "http://127.0.0.1:5181");
    assert.equal(dev.expect.timeout, 20_000);
    assert.equal(value.use.video, "on-first-retry");
    assert.ok(value.reporter.some(([reporter]) => reporter === "list"));
    assert.deepEqual(
      value.reporter.find(([reporter]) => reporter === "html")[1],
      { outputFolder: "tests/e2e/report", open: "never" },
    );
    assert.equal(value.outputDir, "./tests/e2e/artifacts");
    homes.add(value.webServer[0].env.COVEL_HOME);
  }
  assert.equal(homes.size, 2, "each invocation owns a fresh profile");
});

test("extension config covers all acceptance files serially with first-failure evidence", async (t) => {
  for (const ci of [false, true]) {
    const value = await config("tests/e2e/third-party-stage.config.ts", ci, t);
    ownedServers(value, ci, ci ? [120_000, 180_000] : [60_000, 120_000]);
    assert.equal(value.testMatch, "**/*.acceptance.ts");
    assert.equal(value.workers, 1);
    assert.equal(value.retries, 0);
    assert.notEqual(value.fullyParallel, true);
    assert.deepEqual(
      value.projects.map((project) => project.name),
      ["chromium"],
    );
    assert.equal(
      value.outputDir,
      resolve(root, "tests/e2e/artifacts/extensions"),
    );
    assert.deepEqual(
      value.reporter.find(([reporter]) => reporter === "html")[1],
      {
        outputFolder: resolve(root, "tests/e2e/report/extensions"),
        open: "never",
      },
    );
    assert.ok(value.reporter.some(([reporter]) => reporter === "list"));
    assert.equal(value.grep, undefined);
    assert.equal(value.testIgnore, undefined);
    assert.equal(value.webServer[0].env.SERVER_PORT, "3102");
    assert.match(value.webServer[1].command, /--port 5182$/);
  }
});

test("selectWebServerModes narrows frontend web servers safely and fails open", () => {
  const specs = [
    "onboarding.spec.ts",
    "notice-bell.spec.ts",
    "settings-panels.spec.ts",
  ];
  const sourceSpecs = new Set(["notice-bell.spec.ts"]);
  const pw = (args) =>
    selectWebServerModes(
      ["node", "/repo/node_modules/.bin/playwright", "test", ...args],
      specs,
      sourceSpecs,
    );

  // Outside playwright CLI -> both servers
  assert.deepEqual(
    selectWebServerModes(
      ["node", "--eval", "import('./playwright.config.ts')"],
      specs,
      sourceSpecs,
    ),
    { needProd: true, needDev: true },
  );
  // Sharded or unfiltered runs -> both servers
  assert.deepEqual(pw(["--shard=1/8", "--workers=1"]), {
    needProd: true,
    needDev: true,
  });
  // Single project selection
  assert.deepEqual(pw(["--project=chromium"]), {
    needProd: true,
    needDev: false,
  });
  assert.deepEqual(pw(["--project", "chromium-dev"]), {
    needProd: false,
    needDev: true,
  });
  // Production-only vs dev-only spec filters (including leading ./, line numbers, and mixed filters)
  assert.deepEqual(pw(["tests/e2e/onboarding.spec.ts:31"]), {
    needProd: true,
    needDev: false,
  });
  assert.deepEqual(pw(["./tests/e2e/onboarding.spec.ts:31"]), {
    needProd: true,
    needDev: false,
  });
  assert.deepEqual(pw(["tests/e2e/notice-bell.spec.ts"]), {
    needProd: false,
    needDev: true,
  });
  assert.deepEqual(pw(["onboarding.spec.ts", "notice-bell.spec.ts"]), {
    needProd: true,
    needDev: true,
  });
  // Unknown project, unknown flag, or unmatched filter -> fail open
  assert.deepEqual(pw(["--project=chromium*"]), {
    needProd: true,
    needDev: true,
  });
  assert.deepEqual(pw(["--future-flag", "tests/e2e/onboarding.spec.ts"]), {
    needProd: true,
    needDev: true,
  });
  assert.deepEqual(pw(["tests/e2e/does-not-exist.spec.ts"]), {
    needProd: true,
    needDev: true,
  });
  // Regex-like filters fail open without building dynamic regular expressions
  assert.deepEqual(pw(["onboarding|notice-bell"]), {
    needProd: true,
    needDev: true,
  });
  assert.deepEqual(pw(["(a+)+$"]), {
    needProd: true,
    needDev: true,
  });
});

test("findSourceSpecs detects /src/ dev imports transitively through local E2E helpers", (t) => {
  const root = mkdtempSync(join(tmpdir(), "covel-e2e-source-specs-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "e2e");
  mkdirSync(join(dir, "helpers", "barrel"), { recursive: true });
  writeFileSync(
    join(root, "outside.ts"),
    'export const leak = () => import("/src/should-be-ignored.ts");\n',
  );
  writeFileSync(
    join(dir, "helpers", "dev-only.ts"),
    'export async function load() { return import("/src/settings/store.ts"); }\n',
  );
  writeFileSync(
    join(dir, "helpers", "barrel", "index.ts"),
    'export { load } from "../dev-only.js";\n',
  );
  writeFileSync(
    join(dir, "helpers", "cycle-a.ts"),
    'import { helperB } from "./cycle-b.js";\nimport { load } from "./dev-only.js";\nexport const helperA = () => [helperB, load];\n',
  );
  writeFileSync(
    join(dir, "helpers", "cycle-b.ts"),
    'import { helperA } from "./cycle-a.js";\nexport const helperB = () => helperA;\n',
  );
  writeFileSync(
    join(dir, "helpers", "plain.ts"),
    'import { leak } from "../../outside.js";\nexport const value = leak;\n',
  );
  writeFileSync(
    join(dir, "via-multiline-comment.spec.ts"),
    'import {\n  // helper\'s loader\n  load,\n} from "./helpers/barrel";\nvoid load;\n',
  );
  writeFileSync(
    join(dir, "via-cycle-a.spec.ts"),
    'import { helperA } from "./helpers/cycle-a.js";\nvoid helperA;\n',
  );
  writeFileSync(
    join(dir, "via-cycle-b.spec.ts"),
    "const mod = () => import(`./helpers/cycle-b.js`);\nvoid mod;\n",
  );
  writeFileSync(
    join(dir, "prod.spec.ts"),
    'import { value } from "./helpers/plain.js";\nvoid value;\n',
  );
  const found = findSourceSpecs(dir, [
    "via-multiline-comment.spec.ts",
    "via-cycle-a.spec.ts",
    "via-cycle-b.spec.ts",
    "prod.spec.ts",
  ]);
  assert.deepEqual(
    [...found],
    [
      "via-multiline-comment.spec.ts",
      "via-cycle-a.spec.ts",
      "via-cycle-b.spec.ts",
    ],
  );
});
