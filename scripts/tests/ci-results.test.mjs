import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import {
  checkRunsState,
  selectedJobs,
  verificationFailures,
} from "../ci-results.mjs";

const command = fileURLToPath(new URL("../ci-results.mjs", import.meta.url));
const allJobs = [
  "verify",
  "site",
  "tests",
  "web",
  "server",
  "runtime",
  "browser",
  "e2e",
  "postgres",
];
const allScopes = [
  "docs",
  "web",
  "web-docs",
  "api",
  "api-docs",
  "focused",
  "full",
];

function results(scope = "full", release = false, siteDeploy = true) {
  const required = new Set(selectedJobs(scope, release, siteDeploy));
  return {
    scope: {
      result: "success",
      outputs: { scope, site_deploy: String(siteDeploy) },
    },
    ...Object.fromEntries(
      allJobs.map((job) => [
        job,
        { result: required.has(job) ? "success" : "skipped" },
      ]),
    ),
  };
}

function check(name, conclusion = "success", status = "completed") {
  return { name, conclusion, status, app: { slug: "github-actions" } };
}

const pages = (...runs) => [{ check_runs: runs }];

test("result and merge gate check out only their workflow revision's helper", () => {
  for (const [name, jobName] of [
    ["ci", "result"],
    ["gate", "gate"],
  ]) {
    const workflow = parse(
      readFileSync(
        new URL(`../../.github/workflows/${name}.yml`, import.meta.url),
        "utf8",
      ),
    );
    const steps = workflow.jobs[jobName].steps;
    const checkouts = steps.filter((step) =>
      step.uses?.startsWith("actions/checkout@"),
    );
    assert.equal(checkouts.length, 1);
    const [checkout] = checkouts;
    assert.equal(checkout.with.ref, "${{ github.workflow_sha }}");
    assert.equal(checkout.with["persist-credentials"], false);
    assert.equal(checkout.with["fetch-depth"] ?? 1, 1);
    assert.equal(checkout.with.filter, undefined);
    assert.equal(checkout.with["sparse-checkout-cone-mode"], false);
    assert.equal(
      checkout.with["sparse-checkout"].trim(),
      "/scripts/ci-results.mjs",
    );
    assert.ok(
      steps.some((step) => step.run?.includes("node scripts/ci-results.mjs")),
    );
  }
});

test("selectedJobs maps every scope and keeps PostgreSQL release-only", () => {
  assert.deepEqual(selectedJobs("docs"), ["verify", "site"]);
  assert.deepEqual(selectedJobs("web"), ["verify", "web", "browser"]);
  assert.deepEqual(selectedJobs("web-docs"), [
    "verify",
    "web",
    "browser",
    "site",
  ]);
  assert.deepEqual(selectedJobs("api"), ["verify", "server"]);
  assert.deepEqual(selectedJobs("api-docs"), ["verify", "server", "site"]);
  assert.deepEqual(selectedJobs("focused"), [
    "verify",
    "site",
    "tests",
    "web",
    "server",
    "runtime",
    "browser",
  ]);
  assert.deepEqual(selectedJobs("focused", false, false), [
    "verify",
    "tests",
    "web",
    "server",
    "runtime",
    "browser",
  ]);
  assert.deepEqual(selectedJobs("full"), [
    "verify",
    "site",
    "tests",
    "web",
    "server",
    "runtime",
    "browser",
    "e2e",
  ]);
  assert.deepEqual(selectedJobs("full", false, false), [
    "verify",
    "tests",
    "web",
    "server",
    "runtime",
    "browser",
    "e2e",
  ]);
  assert.deepEqual(selectedJobs("docs", false, false), ["verify", "site"]);
  for (const scope of allScopes) {
    assert.equal(selectedJobs(scope, false).includes("postgres"), false, scope);
    assert.deepEqual(selectedJobs(scope, true), [
      "verify",
      "tests",
      "web",
      "server",
      "runtime",
      "browser",
      "e2e",
      "postgres",
    ]);
  }
  for (const release of [false, true]) {
    for (const invalid of [undefined, "", "unknown"]) {
      assert.throws(
        () => selectedJobs(invalid, release),
        /scope is missing or unknown/,
        `release=${release} scope=${String(invalid)}`,
      );
    }
  }
});

test("every scope and release mode requires its actual job results", () => {
  for (const scope of allScopes) {
    assert.deepEqual(verificationFailures(results(scope)), [], scope);
    assert.deepEqual(
      verificationFailures(results(scope, true), true),
      [],
      `release:${scope}`,
    );
  }
  const full = results("full");
  assert.equal(full.postgres.result, "skipped");
  assert.ok(
    verificationFailures(full, true).includes("postgres did not succeed"),
  );
  const focused = results("focused");
  assert.equal(focused.e2e.result, "skipped");
  assert.equal(focused.postgres.result, "skipped");
  assert.ok(
    verificationFailures(focused, true).includes("e2e did not succeed"),
  );
  assert.ok(
    verificationFailures(focused, true).includes("postgres did not succeed"),
  );
  focused.e2e.result = "cancelled";
  assert.notDeepEqual(verificationFailures(focused), []);
  for (const scope of ["web-docs", "api-docs"]) {
    const needs = results(scope);
    needs.site.result = "skipped";
    assert.ok(verificationFailures(needs).includes("site did not succeed"));
  }
  for (const scope of ["web", "api"]) {
    const needs = results(scope);
    assert.equal(needs.site.result, "skipped");
    assert.deepEqual(verificationFailures(needs), []);
  }
  for (const scope of ["focused", "full"]) {
    const noSite = results(scope, false, false);
    assert.equal(noSite.site.result, "skipped");
    assert.deepEqual(verificationFailures(noSite), [], `${scope}:no-site`);
    // Missing site_deploy fails closed and requires Site.
    delete noSite.scope.outputs.site_deploy;
    assert.ok(
      verificationFailures(noSite).includes("site did not succeed"),
      `${scope}:missing-site-deploy`,
    );
    const failedSite = results(scope, false, false);
    failedSite.site.result = "failure";
    assert.notDeepEqual(
      verificationFailures(failedSite),
      [],
      `${scope}:failed-optional-site`,
    );
  }
  assert.notDeepEqual(verificationFailures(results("docs"), true), []);
  const release = results("full", true);
  assert.equal(release.site.result, "skipped");
  assert.deepEqual(verificationFailures(release, true), []);
  assert.notDeepEqual(verificationFailures(release), []);
});

test("failure, cancellation, unknown, skipped and missing required jobs never pass", () => {
  for (const release of [false, true]) {
    const scopes = release ? ["docs", "web", "api", "full"] : allScopes;
    for (const scope of scopes) {
      const required = ["scope", ...selectedJobs(scope, release)];
      for (const job of required) {
        for (const status of [
          "failure",
          "cancelled",
          "skipped",
          "unknown",
          "timed_out",
          undefined,
        ]) {
          const needs = results(scope, release);
          if (status === undefined) delete needs[job];
          else needs[job].result = status;
          assert.notDeepEqual(
            verificationFailures(needs, release),
            [],
            `${release ? "release:" : ""}${scope}: ${job} ${status}`,
          );
        }
      }
    }
  }
  for (const release of [false, true]) {
    for (const scope of [undefined, "", "unknown"]) {
      const needs = results("full", release);
      needs.scope.outputs.scope = scope;
      assert.ok(
        verificationFailures(needs, release).includes(
          "scope is missing or unknown",
        ),
        `release=${release} scope=${String(scope)}`,
      );
    }
    assert.notDeepEqual(verificationFailures(undefined, release), []);
  }
});

test("optional suites may skip for narrowed scopes but cannot hide a failure or missing result", () => {
  for (const scope of allScopes) {
    const required = new Set(selectedJobs(scope, false));
    for (const job of allJobs) {
      if (required.has(job)) continue;
      for (const result of ["failure", "cancelled", "unknown", undefined]) {
        const needs = results(scope);
        if (result === undefined) delete needs[job];
        else needs[job].result = result;
        assert.notDeepEqual(
          verificationFailures(needs),
          [],
          `${scope}: optional ${job} ${result}`,
        );
      }
    }
  }
});

test("release may skip Site but cannot hide its failure, cancellation or missing result", () => {
  for (const result of ["failure", "cancelled", "unknown", undefined]) {
    const needs = results("full", true);
    if (result === undefined) delete needs.site;
    else needs.site.result = result;
    assert.notDeepEqual(verificationFailures(needs, true), [], String(result));
  }
  for (const job of selectedJobs("full", true)) {
    const needs = results("full", true);
    needs[job].result = "skipped";
    assert.notDeepEqual(verificationFailures(needs, true), [], job);
  }
});

test("a quiet Checks API is not proof that verification ran", () => {
  assert.equal(checkRunsState([]), "pending");
  assert.equal(checkRunsState(pages()), "pending");
  assert.equal(checkRunsState(pages(check("Site"))), "pending");
  assert.equal(
    checkRunsState(pages(check("All checks pass", null, "in_progress"))),
    "pending",
  );
  const otherApp = check("Verification");
  otherApp.app.slug = "another-app";
  assert.equal(checkRunsState(pages(otherApp)), "pending");
});

test("the required aggregate must succeed, never skip or become neutral", () => {
  for (const conclusion of [
    "failure",
    "cancelled",
    "skipped",
    "neutral",
    "timed_out",
    "action_required",
    null,
    "unknown",
  ]) {
    assert.equal(
      checkRunsState(pages(check("Verification", conclusion))),
      "failure",
      String(conclusion),
    );
  }
  for (const status of [
    "queued",
    "in_progress",
    "waiting",
    "pending",
    "requested",
  ]) {
    assert.equal(
      checkRunsState(pages(check("Verification", null, status))),
      "pending",
    );
  }
  assert.equal(
    checkRunsState(pages(check("Verification", null, "unknown"))),
    "failure",
  );
  assert.equal(checkRunsState(pages(check("Verification"))), "success");
});

test("Site and unrelated failures still block across API pages", () => {
  const verification = pages(check("Verification"));
  assert.equal(
    checkRunsState([...verification, ...pages(check("Site", "failure"))]),
    "failure",
  );
  assert.equal(
    checkRunsState([...verification, ...pages(check("Other", "cancelled"))]),
    "failure",
  );
  assert.equal(
    checkRunsState([
      ...verification,
      ...pages(check("Site", null, "in_progress")),
    ]),
    "pending",
  );
  assert.equal(
    checkRunsState([
      ...verification,
      ...pages(check("Site", "skipped"), check("Other", "neutral")),
    ]),
    "success",
  );
  assert.equal(
    checkRunsState([
      ...verification,
      ...pages(check("Verification", "failure")),
    ]),
    "failure",
  );
  assert.throws(() => checkRunsState({ check_runs: [] }), /Invalid/);
  assert.throws(() => checkRunsState([{}]), /Invalid/);
});

test("workflow entrypoints reject failed native results and consume API payloads", () => {
  const aggregate = (needs, release = false) =>
    spawnSync(process.execPath, [command, "verification"], {
      encoding: "utf8",
      env: {
        ...process.env,
        NEEDS: JSON.stringify(needs),
        RELEASE: String(release),
      },
    });
  assert.equal(aggregate(results("docs")).status, 0);
  assert.equal(aggregate(results("web")).status, 0);
  assert.equal(aggregate(results("api")).status, 0);
  assert.equal(aggregate(results("full")).status, 0);
  const skipped = results();
  skipped.verify.result = "skipped";
  assert.equal(aggregate(skipped).status, 1);
  for (const result of ["skipped", "failure", "cancelled", undefined]) {
    const needs = results("docs");
    if (result === undefined) delete needs.site;
    else needs.site.result = result;
    const failed = aggregate(needs);
    assert.equal(failed.status, 1, String(result));
    assert.match(failed.stderr, /site did not succeed/);
  }
  assert.equal(aggregate(results("full", true), true).status, 0);
  assert.equal(aggregate(results("full", false), true).status, 1);
  const poll = (payload) =>
    spawnSync(process.execPath, [command, "checks"], {
      encoding: "utf8",
      input: payload,
    });
  assert.equal(
    poll(JSON.stringify(pages(check("Site")))).stdout.trim(),
    "pending",
  );
  assert.equal(
    poll(JSON.stringify(pages(check("Verification")))).stdout.trim(),
    "success",
  );
  assert.equal(poll("not JSON").status, 1);
});

test("full browser matrix results fail closed on full and release paths", () => {
  for (const release of [false, true]) {
    for (const scope of ["full", "docs"]) {
      if (scope === "docs" && !release) continue;
      for (const result of [
        "failure",
        "cancelled",
        "skipped",
        "timed_out",
        undefined,
      ]) {
        const needs = results(scope, release);
        if (result === undefined) delete needs.e2e;
        else needs.e2e.result = result;
        assert.ok(
          verificationFailures(needs, release).includes("e2e did not succeed"),
        );
      }
    }
  }
});

test("each full browser shard blocks the gate across Checks API pages", () => {
  for (const shard of [1, 2, 3, 4, 5, 6, 7, 8]) {
    const name = `Full browser suite (${shard}/8)`;
    for (const conclusion of ["failure", "cancelled", "timed_out"]) {
      assert.equal(
        checkRunsState([
          ...pages(check("Verification")),
          ...pages(check(name, conclusion)),
        ]),
        "failure",
      );
    }
    assert.equal(
      checkRunsState([
        ...pages(check("Verification")),
        ...pages(check(name, null, "in_progress")),
      ]),
      "pending",
    );
    assert.equal(checkRunsState(pages(check(name))), "pending");
  }
});
