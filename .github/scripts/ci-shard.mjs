// Deterministic LPT-balanced sharding for `node --test` in CI.
// Mirrors Node's default test discovery (unit) and `tests/browser/**/*.spec.ts` (browser)
// so newly added test files are always included without manual lists.
import { spawnSync } from "node:child_process";
import { globSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const NODE_DEFAULT_TEST_PATTERN = "**/{test,test/**/*,test-*,*[._-]test}.{js,mjs,cjs,ts,mts,cts}";
const DEFAULT_EXCLUDES = ["node_modules/**", "**/node_modules/**", ".git/**", "**/.git/**"];

const SUITES = {
  unit: {
    pattern: NODE_DEFAULT_TEST_PATTERN,
    weights: {
      "tests/sandbox.test.ts": 19,
      "tests/world.test.ts": 13,
      "tests/worlds.test.ts": 12,
      "tests/install.test.ts": 10,
      "tests/models.test.ts": 8,
      "tests/public.test.ts": 7,
      "tests/crash.test.ts": 7,
      "tests/play.test.ts": 7,
      "tests/health.test.ts": 7,
      "tests/world-author.test.ts": 7,
      "tests/world-editor.test.ts": 7,
      "tests/narrators.test.ts": 6,
      "tests/fork.test.ts": 6,
      "tests/desktop.test.ts": 5,
      "tests/memory-compaction.test.ts": 5,
      "tests/agent-watch.test.ts": 4,
      "tests/gameplay.test.ts": 4,
      "tests/v1-save-notice.test.ts": 3,
      "tests/permissions.test.ts": 3,
      "tests/web.test.ts": 3,
      "tests/proxy.test.ts": 3,
      "tests/media.test.ts": 3,
      "tests/models-ui.test.ts": 2,
    },
    fallbackWeight: (file) => Math.max(1, Math.min(8, Math.round(statSync(file).size / 20_000))),
  },
  browser: {
    pattern: "tests/browser/**/*.spec.ts",
    weights: {
      "tests/browser/browser-saves.spec.ts": 41,
      "tests/browser/public-models.spec.ts": 38,
      "tests/browser/react-settings.spec.ts": 22,
      "tests/browser/react-game.spec.ts": 22,
      "tests/browser/media-audio-assets.spec.ts": 20,
      "tests/browser/react-themes-rescue.spec.ts": 18,
      "tests/browser/reading.spec.ts": 18,
      "tests/browser/official-worlds.spec.ts": 17,
      "tests/browser/packs-permissions.spec.ts": 16,
      "tests/browser/react-home.spec.ts": 16,
      "tests/browser/react-shell-ux.spec.ts": 12,
      "tests/browser/react-media-stage.spec.ts": 12,
      "tests/browser/react-forms-float.spec.ts": 12,
    },
    fallbackWeight: (file) => Math.max(12, Math.min(40, Math.round(statSync(file).size / 2_000))),
  },
};

export function discoverFiles(suiteName) {
  if (typeof suiteName !== "string" || !Object.hasOwn(SUITES, suiteName)) {
    throw new Error(`Unknown suite ${JSON.stringify(suiteName)}; expected one of: ${Object.keys(SUITES).join(", ")}`);
  }
  const suite = SUITES[suiteName];
  return globSync(suite.pattern, { exclude: DEFAULT_EXCLUDES })
    .filter((file) => statSync(file).isFile())
    .map((file) => file.replaceAll("\\", "/"))
    .sort();
}

export function parseArgs(argv) {
  let dryRun = false;
  const positional = [];
  for (const arg of argv) {
    if (arg === "--dry-run") {
      if (dryRun) throw new Error("Duplicate --dry-run flag");
      dryRun = true;
    } else {
      positional.push(arg);
    }
  }
  if (positional.length !== 2) {
    throw new Error(`Expected <suite> <index>/<total> [--dry-run]; got ${positional.length} positional argument(s)`);
  }
  const [suiteName, spec] = positional;
  if (!Object.hasOwn(SUITES, suiteName)) {
    throw new Error(`Unknown suite ${JSON.stringify(suiteName)}; expected one of: ${Object.keys(SUITES).join(", ")}`);
  }
  const suite = SUITES[suiteName];
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(spec);
  if (!match) throw new Error(`Invalid shard spec ${JSON.stringify(spec)}; expected <index>/<total>`);
  const index = Number(match[1]);
  const total = Number(match[2]);
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(total) || index > total) {
    throw new Error(`Invalid shard bounds ${spec}`);
  }
  return { suiteName, suite, index, total, dryRun };
}

export function selectShard(suiteName, index, total) {
  const suite = SUITES[suiteName];
  const discovered = discoverFiles(suiteName);
  if (discovered.length === 0) throw new Error(`No test files matched ${suite.pattern}`);
  if (total > discovered.length) {
    throw new Error(`Shard total ${total} exceeds discovered ${suiteName} test file count (${discovered.length})`);
  }

  const weighted = discovered.map((file) => ({
    file,
    weight: suite.weights[file] ?? suite.fallbackWeight(file),
  }));
  // Greedy LPT balances total estimated weight across shards (Node's test runner re-sorts files internally).
  weighted.sort((a, b) => b.weight - a.weight || a.file.localeCompare(b.file));

  const buckets = Array.from({ length: total }, () => ({ weight: 0, files: [] }));
  for (const item of weighted) {
    let best = buckets[0];
    for (let i = 1; i < buckets.length; i++) {
      const candidate = buckets[i];
      if (candidate.weight < best.weight || (candidate.weight === best.weight && candidate.files.length < best.files.length)) {
        best = candidate;
      }
    }
    best.weight += item.weight;
    best.files.push(item.file);
  }
  return { bucket: buckets[index - 1], totalFiles: discovered.length };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { suiteName, index, total, dryRun } = parseArgs(process.argv.slice(2));
  const { bucket, totalFiles } = selectShard(suiteName, index, total);
  console.log(
    `[ci-shard] ${suiteName} ${index}/${total}: ${bucket.files.length}/${totalFiles} files (weight=${bucket.weight}): ${bucket.files.join(", ")}`,
  );
  if (dryRun) process.exit(0);

  const args = ["--test", "--test-reporter=dot", "--test-timeout=60000"];
  const env = { ...process.env };
  if (suiteName === "browser") {
    // Match 4-vCPU GitHub-hosted runners: 1 spec -> 4 contexts; 2+ specs -> 2 files x 2 contexts.
    if (!env.COVEL_BROWSER_CONCURRENCY) env.COVEL_BROWSER_CONCURRENCY = bucket.files.length === 1 ? "4" : "2";
    if (bucket.files.length > 1) args.push("--test-concurrency=2");
  }
  args.push(...bucket.files);

  const result = spawnSync(process.execPath, args, { stdio: "inherit", env });
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
}
