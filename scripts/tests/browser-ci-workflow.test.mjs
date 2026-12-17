import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";
import { selectedJobs } from "../ci-results.mjs";
import { evalWorkflowCondition as selected } from "./helpers/workflow-condition.mjs";

const workflow = (name) =>
  parse(
    readFileSync(
      new URL(`../../.github/workflows/${name}.yml`, import.meta.url),
      "utf8",
    ),
  );
const ci = workflow("ci");
const stepWith = (job, command) =>
  job.steps.find((step) => step.run?.includes(command));

test("browser workflow keeps scheduled/manual triggers and PR-only cancellation", () => {
  assert.deepEqual(ci.on.schedule, [{ cron: "17 3 * * *" }]);
  assert.ok(Object.hasOwn(ci.on, "workflow_dispatch"));
  assert.equal(ci.on.workflow_dispatch?.inputs, undefined);
  assert.deepEqual(ci.on.push.branches, ["main"]);
  assert.deepEqual(ci.permissions, { contents: "read" });
  assert.deepEqual(Object.keys(ci.on.workflow_call.inputs), [
    "commit",
    "release",
  ]);
  assert.equal(
    ci.concurrency["cancel-in-progress"],
    "${{ github.event_name == 'pull_request' }}",
  );
  assert.match(
    ci.concurrency.group,
    /github.event_name == 'push'.*github.run_id/,
  );
  assert.equal(ci.on.pull_request?.paths, undefined);
  assert.equal(ci.on.push.paths, undefined);
  // Site deployment remains limited to main pushes, regardless of scope.
  assert.match(ci.jobs.site.with.deploy, /github.event_name == 'push'/);
  assert.match(ci.jobs.site.with.deploy, /github.ref == 'refs\/heads\/main'/);
});

test("every full scope requires all eight isolated browser shards and the native aggregate", () => {
  const job = ci.jobs.e2e;
  assert.equal(job.needs, "scope");
  assert.deepEqual(job.strategy.matrix.shard, [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(job.strategy["fail-fast"], false);
  assert.equal(job["timeout-minutes"], 40);
  assert.equal(ci.jobs.browser["timeout-minutes"], 25);
  assert.equal(workflow("gate").jobs.gate["timeout-minutes"], 65);
  assert.equal(workflow("gate").jobs.gate.name, "All checks pass");
  assert.ok(ci.jobs.result.needs.includes("e2e"));
  assert.equal(ci.jobs.result.if, "${{ always() }}");
  for (const scope of [
    "docs",
    "web",
    "web-docs",
    "api",
    "api-docs",
    "focused",
    "full",
    "",
    undefined,
  ]) {
    for (const release of [false, true]) {
      const jobs = scope ? JSON.stringify(selectedJobs(scope, release)) : scope;
      for (const cancelled of [false, true]) {
        const context = {
          needs: { scope: { outputs: { scope, jobs } } },
          inputs: { release },
          cancelled: () => cancelled,
          success: () => true,
        };
        assert.equal(
          selected(ci.jobs.browser.if, context),
          !cancelled &&
            Boolean(scope) &&
            (release || ["web", "web-docs", "focused", "full"].includes(scope)),
          `browser ${scope} release=${release} cancelled=${cancelled}`,
        );
        assert.equal(
          selected(job.if, context),
          !cancelled && Boolean(scope) && (release || scope === "full"),
          `e2e ${scope} release=${release} cancelled=${cancelled}`,
        );
      }
    }
  }
  const run = stepWith(job, "--workers=1").run;
  assert.equal(
    run,
    'taskset -c "${{ steps.setup.outputs.cpus }}" pnpm e2e --shard=${{ matrix.shard }}/8 --workers=1',
  );
  assert.doesNotMatch(
    run,
    /--project|--grep|--pass-with-no-tests|E2E_BASE_URL/,
  );
  assert.equal(stepWith(job, "--list"), undefined);
  assert.equal(stepWith(ci.jobs.browser, "--list"), undefined);
  assert.ok(stepWith(ci.jobs.verify, "node scripts/check-e2e-shards.mjs"));
  for (const lane of [job, ci.jobs.browser]) {
    assert.equal(lane["continue-on-error"], undefined);
    assert.ok(
      lane.steps.every((step) => step["continue-on-error"] === undefined),
    );
    const checkout = lane.steps.find((step) =>
      step.uses?.startsWith("actions/checkout@"),
    );
    assert.equal(checkout.with.ref, "${{ inputs.commit || github.sha }}");
    assert.equal(checkout.with["persist-credentials"], false);
    assert.ok(stepWith(lane, "pnpm install --frozen-lockfile"));
    assert.ok(stepWith(lane, "pnpm exec playwright install chromium"));
    assert.ok(stepWith(lane, "node scripts/ensure-chromium-deps.mjs"));
    const setup = stepWith(lane, "node scripts/e2e-cpu-list.mjs");
    assert.equal(setup.id, "setup");
    assert.match(setup.run, /cpus="\$\(node scripts\/e2e-cpu-list.mjs\)"/);
    assert.match(setup.run, /echo "cpus=\$cpus" >> "\$GITHUB_OUTPUT"/);
    assert.doesNotMatch(setup.run, /\|\| true|0,1/);
    assert.ok(
      lane.steps.indexOf(setup) >
        lane.steps.indexOf(stepWith(lane, "ensure-chromium-deps.mjs")),
    );
    assert.ok(
      lane.steps
        .filter((step) => step.run)
        .every((step) => !/LIVE_LLM_ENABLED|E2E_BASE_URL/.test(step.run)),
    );
  }
});

test("smoke and acceptance run independently and stress repeats only nightly or manually", () => {
  const job = ci.jobs.browser;
  const smoke = stepWith(job, "pnpm e2e:smoke");
  const ordinary = job.steps.find(
    (step) =>
      step.run ===
      'taskset -c "${{ steps.setup.outputs.cpus }}" pnpm e2e:extensions',
  );
  const stress = stepWith(job, "--repeat-each=3");
  assert.ok(smoke && ordinary && stress);
  assert.match(smoke.run, /^taskset -c/);
  assert.match(
    job.strategy.matrix.suite,
    /contains\(fromJSON\(needs\.scope\.outputs\.jobs \|\| '\[\]'\), 'e2e'\)/,
  );
  assert.match(job.strategy.matrix.suite, /\["extensions"\]/);
  assert.match(job.strategy.matrix.suite, /\["smoke","extensions"\]/);
  assert.equal(job.strategy["fail-fast"], false);
  assert.ok(job.steps.indexOf(smoke) < job.steps.indexOf(ordinary));
  assert.ok(job.steps.indexOf(ordinary) < job.steps.indexOf(stress));
  assert.equal(
    stress.env.PLAYWRIGHT_HTML_OUTPUT_DIR,
    "tests/e2e/report/extensions-stress",
  );
  assert.match(
    stress.run,
    /^taskset -c "\$\{\{ steps.setup.outputs.cpus \}\}" pnpm e2e:extensions tests\/e2e\/sandbox-surfaces.acceptance.ts /,
  );
  assert.match(
    stress.run,
    /--grep 'a delayed runtime approval\|plugin pages keep the host input'/,
  );
  assert.match(stress.run, /--repeat-each=3 --workers=1 --retries=0/);
  assert.match(stress.run, /--output=tests\/e2e\/artifacts\/extensions-stress/);
  for (const event of [
    "pull_request",
    "push",
    "workflow_call",
    "schedule",
    "workflow_dispatch",
  ]) {
    for (const outcome of ["success", "failure", "skipped"]) {
      for (const failedTest of [false, true]) {
        for (const suite of ["smoke", "extensions"]) {
          for (const cancelled of [false, true]) {
            const context = {
              github: { event_name: event },
              matrix: { suite },
              steps: { setup: { outcome } },
              cancelled: () => cancelled,
              success: () => !failedTest,
            };
            assert.equal(
              selected(smoke.if, context),
              !failedTest && suite === "smoke",
            );
            const ready =
              !cancelled && outcome === "success" && suite === "extensions";
            assert.equal(selected(ordinary.if, context), ready);
            assert.equal(
              selected(stress.if, context),
              ready && ["schedule", "workflow_dispatch"].includes(event),
            );
          }
        }
      }
    }
  }
});

test("server shards and runtime coverage have independent runners and all block Verification", () => {
  assert.deepEqual(ci.jobs.server.strategy.matrix.shard, [1, 2]);
  assert.equal(ci.jobs.server.strategy["fail-fast"], false);
  assert.match(
    stepWith(ci.jobs.server, "--shard=").run,
    /--shard=\$\{\{ matrix.shard \}\}\/2$/,
  );
  assert.equal(
    stepWith(ci.jobs.runtime, "pnpm test:coverage:runtime").run,
    "pnpm test:coverage:runtime",
  );
  for (const id of ["server", "runtime"]) {
    assert.equal(ci.jobs[id].needs, "scope");
    assert.ok(ci.jobs.result.needs.includes(id));
  }
  assert.equal(
    stepWith(ci.jobs.server, "pnpm test:coverage:runtime"),
    undefined,
  );
});

test("failure uploads retain each lane and shard with unique attempt names", () => {
  for (const name of ["e2e", "browser"]) {
    const job = ci.jobs[name];
    const upload = job.steps.find((step) =>
      step.uses?.startsWith("actions/upload-artifact@"),
    );
    assert.equal(upload.if, "${{ failure() }}");
    assert.equal(upload.with["if-no-files-found"], "ignore");
    assert.equal(upload.with["retention-days"], 7);
    assert.match(upload.with.name, /github.run_attempt/);
    assert.match(upload.with.name, /github.run_id/);
    const paths = upload.with.path.trim().split("\n");
    if (name === "e2e") {
      assert.match(upload.with.name, /matrix.shard/);
      assert.deepEqual(paths, ["tests/e2e/artifacts", "tests/e2e/report"]);
    } else {
      assert.match(upload.with.name, /matrix.suite/);
      for (const lane of ["ci-smoke", "extensions", "extensions-stress"])
        for (const root of ["artifacts", "report"])
          assert.ok(paths.includes(`tests/e2e/${root}/${lane}`));
    }
    assert.ok(
      job.steps.indexOf(upload) >
        job.steps.indexOf(
          stepWith(job, name === "e2e" ? "--workers=1" : "--repeat-each=3"),
        ),
    );
    assert.ok(
      job.steps.every((step) => !/rm\s+-rf.*tests\/e2e/.test(step.run ?? "")),
    );
  }
});

test("isolated vitest runners cap workers below vCPU count and probe test shuffle only nightly or manually", () => {
  assert.deepEqual(ci.jobs.web.strategy.matrix.shard, [1, 2]);
  assert.equal(ci.jobs.web.strategy["fail-fast"], false);
  const webTest = stepWith(
    ci.jobs.web,
    "pnpm --filter @covel/web test --shard=",
  );
  const webProbe = stepWith(ci.jobs.web, "--sequence.shuffle");
  const serverTest = stepWith(
    ci.jobs.server,
    "pnpm --filter @covel/server test --shard=",
  );
  const serverProbe = stepWith(ci.jobs.server, "--sequence.shuffle");
  const runtimeTest = stepWith(ci.jobs.runtime, "pnpm test:coverage:runtime");

  assert.equal(webTest.env.VITEST_MAX_WORKERS, "3");
  assert.equal(webProbe.env.VITEST_MAX_WORKERS, "3");
  assert.equal(serverTest.env.VITEST_MAX_WORKERS, "3");
  assert.equal(serverProbe.env.VITEST_MAX_WORKERS, "3");
  assert.equal(runtimeTest.env.VITEST_MAX_WORKERS, "3");

  assert.match(webTest.run, /--shard=\$\{\{ matrix\.shard \}\}\/2$/);
  assert.match(
    webProbe.run,
    /--filter @covel\/web exec vitest run --shard=\$\{\{ matrix\.shard \}\}\/2 --sequence\.shuffle --retry=0$/,
  );
  assert.match(
    serverProbe.run,
    /--filter @covel\/server exec vitest run --shard=\$\{\{ matrix\.shard \}\}\/2 --sequence\.shuffle --retry=0$/,
  );
  assert.ok(
    ci.jobs.web.steps.indexOf(webProbe) > ci.jobs.web.steps.indexOf(webTest),
  );
  assert.ok(
    ci.jobs.server.steps.indexOf(serverProbe) >
      ci.jobs.server.steps.indexOf(serverTest),
  );

  for (const probe of [webProbe, serverProbe]) {
    for (const event of [
      "pull_request",
      "push",
      "workflow_call",
      "schedule",
      "workflow_dispatch",
    ]) {
      assert.equal(
        selected(probe.if, { github: { event_name: event } }),
        event === "schedule" || event === "workflow_dispatch",
      );
    }
  }
});
