import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const sourceJobs = ["tests", "web", "server", "runtime", "browser"];
const allJobs = ["verify", "site", ...sourceJobs, "e2e", "postgres"];

// Both the scheduler and the required aggregate use this table. Only release
// verification provisions PostgreSQL; ordinary storage tests still use SQLite.
// Broad scopes (`focused`, `full`) build Site only when `includeSite` is true
// (i.e. site/docs/shared-build inputs changed, or on scheduled/manual/unknown runs).
export function selectedJobs(scope, release = false, includeSite = true) {
  const required = ["verify"];
  const site = includeSite ? ["site"] : [];
  let jobs;
  switch (scope) {
    case "docs":
      jobs = [...required, "site"];
      break;
    case "web":
      jobs = [...required, "web", "browser"];
      break;
    case "api":
      jobs = [...required, "server"];
      break;
    case "web-docs":
      jobs = [...selectedJobs("web"), "site"];
      break;
    case "api-docs":
      jobs = [...selectedJobs("api"), "site"];
      break;
    case "focused":
      jobs = [...required, ...site, ...sourceJobs];
      break;
    case "full":
      jobs = [...required, ...site, ...sourceJobs, "e2e"];
      break;
    default:
      throw new Error("scope is missing or unknown");
  }
  if (release) return [...required, ...sourceJobs, "e2e", "postgres"];
  return jobs;
}

/** Validate native jobs.needs results, including jobs GitHub skipped. */
export function verificationFailures(needs, release = false) {
  const failures = [];
  if (needs?.scope?.result !== "success")
    failures.push("scope did not succeed");
  const scope = needs?.scope?.outputs?.scope;
  // Fail closed: require Site unless scope explicitly reported site_deploy=false.
  const includeSite = needs?.scope?.outputs?.site_deploy !== "false";
  let required;
  try {
    required = selectedJobs(scope, release, includeSite);
  } catch (error) {
    return [...failures, error.message];
  }
  for (const job of required) {
    if (needs?.[job]?.result !== "success")
      failures.push(`${job} did not succeed`);
  }
  // Even unneeded jobs must not hide a failure or cancellation.
  for (const job of allJobs) {
    if (
      !required.includes(job) &&
      !["success", "skipped"].includes(needs?.[job]?.result)
    )
      failures.push(`${job} has an unexpected result`);
  }
  return failures;
}

/** Decide one poll of GitHub's paginated check-runs response. */
export function checkRunsState(pages) {
  if (
    !Array.isArray(pages) ||
    pages.some((page) => !Array.isArray(page?.check_runs))
  )
    throw new Error("Invalid check-runs response");
  const runs = pages
    .flatMap((page) => page.check_runs)
    .filter((run) => run.name !== "All checks pass");
  const required = runs.filter(
    (run) => run.name === "Verification" && run.app?.slug === "github-actions",
  );
  for (const run of runs) {
    if (run.status === "completed") {
      const accepted = required.includes(run)
        ? ["success"]
        : ["success", "skipped", "neutral"];
      if (!accepted.includes(run.conclusion)) return "failure";
    } else if (
      !["queued", "in_progress", "waiting", "pending", "requested"].includes(
        run.status,
      )
    ) {
      return "failure";
    }
  }
  if (required.length === 0 || runs.some((run) => run.status !== "completed"))
    return "pending";
  return "success";
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv[2] === "verification") {
      const failures = verificationFailures(
        JSON.parse(process.env.NEEDS),
        process.env.RELEASE === "true",
      );
      if (failures.length > 0) throw new Error(failures.join("\n"));
      console.log("Every selected verification job succeeded.");
    } else if (process.argv[2] === "checks") {
      console.log(checkRunsState(JSON.parse(readFileSync(0, "utf8"))));
    } else {
      throw new Error("Expected verification or checks");
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
