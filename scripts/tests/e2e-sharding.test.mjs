import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import BalancedSharding, {
  fileWeight,
  formatFlakySummaryMarkdown,
  shardFiles,
  summarizeFlakyResults,
} from "../e2e-sharding.mjs";

test("new files remain eligible and added cases scale a measured file's weight", () => {
  assert.equal(fileWeight("chromium/new.spec.ts", 2), 6);
  assert.equal(fileWeight("chromium-dev/new.spec.ts", 2), 18);
  const key = "chromium-dev/world-dimension-authoring.spec.ts";
  assert.ok(
    fileWeight(key, 1) > 9,
    "measured slow single-test files carry their actual cost",
  );
  assert.equal(fileWeight(key, 2), 2 * fileWeight(key, 1));
});

test("weighted shards are deterministic, disjoint, complete and keep files intact", () => {
  const files = Array.from({ length: 32 }, (_, index) => ({
    key: `file-${index}`,
    weight: index < 8 ? 3 : 1,
  }));
  const shards = shardFiles(files, 4);
  assert.deepEqual(shardFiles([...files].reverse(), 4), shards);
  assert.equal(
    new Set(shards.flatMap((shard) => shard.files)).size,
    files.length,
  );
  assert.deepEqual(
    shards.map((shard) => shard.weight),
    [12, 12, 12, 12],
  );
});

test("reporter partitions both projects without skipping tests or changing their status", () => {
  const projects = ["chromium", "chromium-dev"].map((title) => ({
    title,
    suites: Array.from({ length: 12 }, (_, index) => ({
      title: `spec-${index}`,
      allTests: () => Array.from({ length: 4 }),
    })),
  }));
  const suite = { suites: projects };
  const all = projects.flatMap((project) => project.suites);
  const selected = [];
  const reporter = new BalancedSharding();
  reporter.preprocess({ config: {}, suite });
  for (let current = 1; current <= 4; current++) {
    const excluded = new Set();
    let nativeShardingDisabled = false;
    reporter.preprocess({
      config: { shard: { current, total: 4 } },
      suite,
      testRun: {
        exclude: (file) => excluded.add(file),
        skipSharding: () => {
          nativeShardingDisabled = true;
        },
      },
    });
    assert.equal(nativeShardingDisabled, true);
    const own = all.filter((file) => !excluded.has(file));
    for (const project of projects)
      assert.ok(own.some((file) => project.suites.includes(file)));
    selected.push(...own);
  }
  assert.equal(selected.length, all.length);
  assert.equal(new Set(selected).size, all.length);
});

test("flaky radar summarizes retry passes cleanly and stays silent during --list", () => {
  const reporter = new BalancedSharding();
  assert.equal(reporter.printsToStdio(), false);

  const dir = mkdtempSync(join(tmpdir(), "covel-flaky-radar-"));
  const summaryPath = join(dir, "summary.md");
  const prevSummary = process.env.GITHUB_STEP_SUMMARY;
  const prevActions = process.env.GITHUB_ACTIONS;
  const stderrWrites = [];
  const origWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk) => {
    stderrWrites.push(String(chunk));
    return true;
  };

  try {
    process.env.GITHUB_STEP_SUMMARY = summaryPath;
    process.env.GITHUB_ACTIONS = "true";

    // --list runs have empty results and must not write summaries or stderr annotations.
    reporter.onBegin(
      { configFile: "playwright.config.ts" },
      { allTests: () => [{ results: [], outcome: () => "skipped" }] },
    );
    reporter.onEnd();
    assert.equal(stderrWrites.length, 0);

    const tests = [
      {
        title: "stable test",
        titlePath: () => ["chromium", "stable.spec.ts", "stable test"],
        results: [{ status: "passed" }],
        outcome: () => "expected",
        location: {
          file: join(process.cwd(), "tests/e2e/stable.spec.ts"),
          line: 10,
        },
      },
      {
        title: "flaky test",
        titlePath: () => ["chromium", "flaky.spec.ts", "flaky test"],
        results: [{ status: "failed" }, { status: "passed" }],
        outcome: () => "flaky",
        location: {
          file: join(process.cwd(), "tests/e2e/flaky.spec.ts"),
          line: 42,
        },
      },
      {
        title: "unexecuted list item",
        results: [],
        outcome: () => "skipped",
      },
    ];
    const summary = summarizeFlakyResults(tests, "shard 3/8");
    assert.equal(summary.executed, 2);
    assert.equal(summary.expected, 1);
    assert.equal(summary.flaky, 1);
    assert.equal(summary.flakyTests.length, 1);
    assert.match(
      formatFlakySummaryMarkdown(summary),
      /Flaky \(retry-passed\): 1/,
    );

    reporter.onBegin(
      { shard: { current: 3, total: 8 } },
      { allTests: () => tests },
    );
    reporter.onEnd();

    const written = readFileSync(summaryPath, "utf8");
    assert.match(written, /### Playwright Flaky Radar \(shard 3\/8\)/);
    assert.match(written, /chromium > flaky\.spec\.ts > flaky test/);
    assert.match(written, /tests\/e2e\/flaky\.spec\.ts:42/);
    assert.equal(stderrWrites.length, 1);
    assert.match(
      stderrWrites[0],
      /^::warning title=Playwright flaky test,file=tests\/e2e\/flaky\.spec\.ts,line=42::/,
    );
  } finally {
    process.stderr.write = origWrite;
    if (prevSummary === undefined) delete process.env.GITHUB_STEP_SUMMARY;
    else process.env.GITHUB_STEP_SUMMARY = prevSummary;
    if (prevActions === undefined) delete process.env.GITHUB_ACTIONS;
    else process.env.GITHUB_ACTIONS = prevActions;
    rmSync(dir, { recursive: true, force: true });
  }
});
