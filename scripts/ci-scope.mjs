import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { selectedJobs } from "./ci-results.mjs";
import { isDocsPath } from "./lib/change-scope.mjs";

const isCommit = (value) =>
  typeof value === "string" &&
  /^[a-f0-9]{40,64}$/.test(value) &&
  !/^0+$/.test(value);

// Deployment eligibility only (main pushes); site builds follow selectedJobs.
const siteInputs = new Set([
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  ".npmrc",
  ".pnpmfile.cjs",
  "mise.toml",
  "tsconfig.json",
  "turbo.json",
  "scripts/require-pnpm.mjs",
  "scripts/ci-scope.mjs",
  ".github/workflows/ci.yml",
  ".github/workflows/site.yml",
]);

const unknownSelection = (release = false) => ({
  scope: "full",
  site_deploy: !release,
});

// Security-sensitive iframe sandbox, host bridge, and consent boundaries rely on
// full-e2e isolation/action specs and must not narrow to `web`.
const webSecurityBoundary =
  /^apps\/web\/src\/components\/session\/(?:plugin-bridge\.ts|plugin-webview\.tsx|plugin-view-consent\.ts|(?:use-)?session-bridge(?:-[\w-]+)?\.ts)$/;

function verificationScope(files, eventName) {
  const source = files.filter((file) => !isDocsPath(file));
  if (!source.length) return "docs";
  if (eventName !== "pull_request") return "full";
  const withDocs = source.length < files.length ? "-docs" : "";
  // Keep cross-package CSS, the public UI catalog, client transport and the
  // plugin iframe sandbox/bridge boundary on the broad path.
  if (
    source.every(
      (file) =>
        /^apps\/web\/src\/(?:components|routes|hooks|settings|i18n|__tests__|test)\//.test(
          file,
        ) && !webSecurityBoundary.test(file),
    )
  )
    return `web${withDocs}`;
  // Start with self-contained resource routes. Auth, streaming, install and turn
  // orchestration change cross-layer behavior and deliberately stay broad.
  if (
    source.every((file) =>
      /^apps\/server\/(?:src\/routes\/api\/(?:health|characters|lorebook|messages|cursor-params)\.ts|tests\/api\/[\w.-]+\.test\.ts)$/.test(
        file,
      ),
    )
  )
    return `api${withDocs}`;
  if (
    source.every(
      (file) =>
        /^worlds\/[\w-]+\/data\/(?:[\w.-]+\/)*[\w.-]+\.(?:ya?ml|json)$/.test(
          file,
        ) ||
        /^(?:apps|packages|plugins)\/[\w-]+\/tests\/(?:api\/|lib\/)?[\w.-]+\.test\.[jt]sx?$/.test(
          file,
        ),
    )
  )
    return "focused";
  return "full";
}

/** One successful, nonempty diff selects suites and Pages deployment inputs. */
export function selectCiScope({ cwd, eventName, event, sha, release, commit }) {
  if (release || commit) return unknownSelection(release);
  let base;
  let head;
  let range;
  if (eventName === "pull_request") {
    base = event?.pull_request?.base?.sha;
    head = event?.pull_request?.head?.sha;
    // Match the PR's changes, excluding changes made only on its base branch.
    range = "...";
  } else if (eventName === "push") {
    base = event?.before;
    head = sha;
    if (event?.after !== head) return unknownSelection();
    range = "..";
  } else {
    return unknownSelection();
  }
  if (!isCommit(base) || !isCommit(head)) return unknownSelection();
  try {
    const files = execFileSync(
      "git",
      [
        "diff",
        "--name-only",
        "--no-renames",
        "-z",
        `${base}${range}${head}`,
        "--",
      ],
      { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    )
      .split("\0")
      .filter(Boolean);
    if (files.length === 0) return unknownSelection();
    return {
      scope: verificationScope(files, eventName),
      site_deploy: files.some(
        (file) =>
          file.startsWith("apps/site/") ||
          file.startsWith("apps/docs/") ||
          file.startsWith("docs/") ||
          siteInputs.has(file),
      ),
    };
  } catch {
    return unknownSelection();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const release = process.env.RELEASE === "true";
  let selection = unknownSelection(release);
  try {
    selection = selectCiScope({
      cwd: process.cwd(),
      eventName: process.env.GITHUB_EVENT_NAME,
      event: JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")),
      sha: process.env.GITHUB_SHA,
      release,
      commit: process.env.COMMIT,
    });
  } catch {
    // Unknown inputs cannot opt out of suites or an eligible main deployment.
  }
  console.log(`scope=${selection.scope}`);
  console.log(`site_deploy=${selection.site_deploy}`);
  console.log(
    `jobs=${JSON.stringify(selectedJobs(selection.scope, release, selection.site_deploy))}`,
  );
}
