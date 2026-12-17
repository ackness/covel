import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import path, { basename } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const playwrightCli = path.join(root, "node_modules/@playwright/test/cli.js");

export function verifyShardCoverage(full, shards) {
  const expected = new Set(full);
  const combined = shards.flat();
  assert.ok(expected.size > 0, "The full browser collection is empty");
  assert.equal(expected.size, full.length, "Duplicate IDs in full collection");
  assert.equal(
    new Set(combined).size,
    combined.length,
    "Overlapping browser shards",
  );
  assert.deepEqual(
    new Set(combined),
    expected,
    "Shards must cover exactly the full collection",
  );
}

function collect(args = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        playwrightCli,
        "test",
        ...args,
        "--list",
        "--reporter=./scripts/e2e-sharding.mjs,json",
      ],
      { cwd: root, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (status) => {
      if (status !== 0) {
        reject(new Error(`Browser collection failed: ${stderr}\n${stdout}`));
        return;
      }
      try {
        const report = JSON.parse(stdout);
        const specs = [];
        function visit(suite) {
          specs.push(...(suite.specs ?? []));
          for (const childSuite of suite.suites ?? []) visit(childSuite);
        }
        visit(report);
        resolve({
          ids: specs.flatMap((spec) =>
            spec.tests.map((test) => `${test.projectName}:${spec.id}`),
          ),
          files: new Set(specs.map((spec) => basename(spec.file))),
        });
      } catch (error) {
        reject(error);
      }
    });
  });
}

async function runPool(tasks, limit) {
  const results = Array.from({ length: tasks.length });
  let next = 0;
  async function worker() {
    while (next < tasks.length) {
      const current = next++;
      results[current] = await tasks[current]();
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(limit, tasks.length) }, () => worker()),
  );
  return results;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const tasks = [
    () => collect(),
    ...Array.from(
      { length: 8 },
      (_, index) => () => collect([`--shard=${index + 1}/8`]),
    ),
    () => collect(["--config=tests/e2e/third-party-stage.config.ts"]),
  ];
  const [full, ...rest] = await runPool(tasks, 4);
  const shardResults = rest.slice(0, 8);
  const extensions = rest[8];
  const shards = shardResults.map((shard, index) => {
    console.log(`Browser shard ${index + 1}/8: ${shard.ids.length} tests`);
    return shard.ids;
  });
  verifyShardCoverage(full.ids, shards);
  const files = readdirSync(new URL("../tests/e2e/", import.meta.url)).filter(
    (file) => file.endsWith(".acceptance.ts"),
  );
  assert.ok(files.length > 0, "No extension acceptance files found");
  assert.deepEqual(
    extensions.files,
    new Set(files),
    "Every extension acceptance file must be collected",
  );
  console.log(
    `Exact disjoint union: ${full.ids.length} test/project IDs; ${files.length} extension files collected.`,
  );
}
