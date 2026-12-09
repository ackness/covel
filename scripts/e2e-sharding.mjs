// Playwright's default count-based partition puts the slower development
// project on the final shard. Keep each file (and its serial suites/hooks)
// together and spread both projects across the shards.
import { appendFileSync, readFileSync } from "node:fs";
import { basename, relative } from "node:path";

const durations = JSON.parse(
  readFileSync(
    new URL("../tests/e2e/shard-durations.json", import.meta.url),
    "utf8",
  ),
);

export function fileWeight(key, count) {
  const measured = durations[key];
  // Scale when cases are added to an existing file. Unknown files still run;
  // their default is based on the measured project-level cost per test.
  return (
    count *
    (measured
      ? measured.seconds / measured.tests
      : key.startsWith("chromium-dev/")
        ? 9
        : 3)
  );
}

export function shardFiles(files, total) {
  const shards = Array.from({ length: total }, () => ({
    weight: 0,
    files: [],
  }));
  const ordered = [...files].sort(
    (a, b) => b.weight - a.weight || a.key.localeCompare(b.key, "en"),
  );
  for (const file of ordered) {
    const lightest = shards.reduce((a, b) => (a.weight <= b.weight ? a : b));
    lightest.files.push(file);
    lightest.weight += file.weight;
  }
  return shards;
}

function formatTestLabel(test) {
  if (typeof test.titlePath === "function") {
    const parts = test.titlePath().filter(Boolean);
    if (parts.length > 0) return parts.join(" > ");
  }
  return test.title ?? "unknown test";
}

function formatTestFile(test) {
  const raw = test.location?.file;
  if (!raw) return undefined;
  const rel = relative(process.cwd(), raw).replaceAll("\\", "/");
  return rel.startsWith("..") ? raw : rel;
}

export function summarizeFlakyResults(tests, label = "playwright") {
  let expected = 0;
  let flaky = 0;
  let unexpected = 0;
  let skipped = 0;
  const flakyTests = [];

  for (const test of tests) {
    if (!Array.isArray(test.results) || test.results.length === 0) continue;
    const outcome = test.outcome?.();
    if (outcome === "flaky") {
      flaky += 1;
      flakyTests.push({
        title: formatTestLabel(test),
        attempts: test.results.length,
        file: formatTestFile(test),
        line: test.location?.line,
      });
    } else if (outcome === "unexpected") {
      unexpected += 1;
    } else if (outcome === "skipped") {
      skipped += 1;
    } else if (outcome === "expected") {
      expected += 1;
    }
  }

  return {
    label,
    executed: expected + flaky + unexpected + skipped,
    expected,
    flaky,
    unexpected,
    skipped,
    flakyTests,
  };
}

export function formatFlakySummaryMarkdown(summary) {
  const lines = [
    `### Playwright Flaky Radar (${summary.label})`,
    "",
    `- Passed: ${summary.expected} | Flaky (retry-passed): ${summary.flaky} | Failed: ${summary.unexpected} | Skipped: ${summary.skipped} | Executed: ${summary.executed}`,
  ];
  for (const item of summary.flakyTests) {
    const location = item.file
      ? ` (\`${item.file}${item.line ? `:${item.line}` : ""}\`)`
      : "";
    lines.push(
      `- Flaky after ${item.attempts} attempts: ${item.title}${location}`,
    );
  }
  lines.push("");
  return `${lines.join("\n")}\n`;
}

export default class BalancedSharding {
  #config;
  #suite;

  printsToStdio() {
    return false;
  }

  onBegin(config, suite) {
    this.#config = config;
    this.#suite = suite;
  }

  onEnd() {
    if (!this.#suite || typeof this.#suite.allTests !== "function") return;
    const label = this.#config?.shard
      ? `shard ${this.#config.shard.current}/${this.#config.shard.total}`
      : basename(this.#config?.configFile ?? "playwright", ".config.ts");
    const summary = summarizeFlakyResults(this.#suite.allTests(), label);
    if (summary.executed === 0) return;

    const summaryPath = process.env.GITHUB_STEP_SUMMARY;
    if (summaryPath) {
      try {
        appendFileSync(
          summaryPath,
          formatFlakySummaryMarkdown(summary),
          "utf8",
        );
      } catch {
        // Ignore step-summary write failures so reporting never fails a test run.
      }
    }

    if (process.env.GITHUB_ACTIONS === "true" && summary.flaky > 0) {
      for (const item of summary.flakyTests) {
        const cleanTitle = item.title.replace(/[\r\n]+/g, " ");
        const fileAttr = item.file ? ` file=${item.file}` : "";
        const lineAttr = item.file && item.line ? `,line=${item.line}` : "";
        const meta = fileAttr
          ? `title=Playwright flaky test,${fileAttr.trim()}${lineAttr}`
          : "title=Playwright flaky test";
        process.stderr.write(
          `::warning ${meta}::${cleanTitle} passed only after retry (${item.attempts} attempts in ${summary.label}).\n`,
        );
      }
    }
  }

  preprocess({ config, suite, testRun }) {
    if (!config.shard) return;
    const files = suite.suites.flatMap((project) =>
      project.suites.map((file) => ({
        key: `${project.title}/${file.title}`,
        weight: fileWeight(
          `${project.title}/${file.title}`,
          file.allTests().length,
        ),
        suite: file,
      })),
    );
    const shards = shardFiles(files, config.shard.total);
    const selected = new Set(shards[config.shard.current - 1].files);
    testRun.skipSharding();
    for (const file of files) {
      if (!selected.has(file)) testRun.exclude(file.suite);
    }
  }
}
