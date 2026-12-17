// Keeps pinned toolchain versions (Node, pnpm, actionlint) aligned with
// mise.toml across package.json, docker/Dockerfile, and GitHub Actions workflows.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

function parseMiseTools(source) {
  const tools = {};
  let inTools = false;
  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const section = /^\[([^\]]+)\]$/.exec(line);
    if (section) {
      inTools = section[1].trim() === "tools";
      continue;
    }
    if (!inTools) continue;
    const entry = /^([a-zA-Z0-9_-]+)\s*=\s*"([^"]+)"$/.exec(line);
    if (entry) tools[entry[1]] = entry[2];
  }
  return tools;
}

const miseTools = parseMiseTools(
  readFileSync(path.join(root, "mise.toml"), "utf8"),
);

test("mise.toml pins node, pnpm, and actionlint versions", () => {
  assert.match(miseTools.node ?? "", /^\d+\.\d+\.\d+$/);
  assert.match(miseTools.pnpm ?? "", /^\d+\.\d+\.\d+$/);
  assert.match(miseTools.actionlint ?? "", /^\d+\.\d+\.\d+$/);
});

test("root package.json packageManager and engines.node stay aligned with mise.toml", () => {
  const manifest = JSON.parse(
    readFileSync(path.join(root, "package.json"), "utf8"),
  );
  const major = Number(miseTools.node.split(".")[0]);
  assert.equal(manifest.packageManager, `pnpm@${miseTools.pnpm}`);
  assert.equal(manifest.engines?.node, `>=${miseTools.node} <${major + 1}`);
});

test("docker/Dockerfile Node and pnpm versions stay aligned with mise.toml", () => {
  const dockerfile = readFileSync(path.join(root, "docker/Dockerfile"), "utf8");
  const nodeImages = [
    ...dockerfile.matchAll(/^\s*FROM\s+node:(\d+\.\d+\.\d+)(?:-[^\s@]+)?/gm),
  ].map((match) => match[1]);
  assert.ok(nodeImages.length > 0, "expected at least one FROM node:<ver>");
  assert.deepEqual(
    nodeImages.filter((version) => version !== miseTools.node),
    [],
    `Dockerfile node image version(s) diverged from mise.toml (${miseTools.node}): ${nodeImages.join(", ")}`,
  );

  const pnpmPins = [...dockerfile.matchAll(/\bpnpm@(\d+\.\d+\.\d+)\b/g)].map(
    (match) => match[1],
  );
  assert.ok(pnpmPins.length > 0, "expected at least one pnpm@<ver> pin");
  assert.deepEqual(
    pnpmPins.filter((version) => version !== miseTools.pnpm),
    [],
    `Dockerfile pnpm version(s) diverged from mise.toml (${miseTools.pnpm}): ${pnpmPins.join(", ")}`,
  );
});

test("GitHub Actions workflows align node-version and actionlint with mise.toml", () => {
  const workflowsDir = path.join(root, ".github/workflows");
  const workflowFiles = readdirSync(workflowsDir)
    .filter((name) => /\.ya?ml$/i.test(name))
    .sort();
  assert.ok(workflowFiles.length > 0, "expected GitHub Actions workflows");

  const nodeMismatches = [];
  let nodePinCount = 0;
  const actionlintMismatches = [];
  let actionlintPinCount = 0;

  for (const name of workflowFiles) {
    const content = readFileSync(path.join(workflowsDir, name), "utf8");
    for (const match of content.matchAll(
      /\bnode-version:\s*["']?(\d+\.\d+\.\d+)["']?/g,
    )) {
      nodePinCount += 1;
      if (match[1] !== miseTools.node) {
        nodeMismatches.push(`${name}: node-version ${match[1]}`);
      }
    }
    for (const match of content.matchAll(
      /\bactionlint[_/](?:releases\/download\/v)?(\d+\.\d+\.\d+)/g,
    )) {
      actionlintPinCount += 1;
      if (match[1] !== miseTools.actionlint) {
        actionlintMismatches.push(`${name}: actionlint ${match[1]}`);
      }
    }
  }

  assert.ok(nodePinCount > 0, "expected node-version pins in workflows");
  assert.ok(actionlintPinCount > 0, "expected actionlint pins in workflows");
  assert.deepEqual(
    nodeMismatches,
    [],
    `workflow node-version diverged from mise.toml (${miseTools.node})`,
  );
  assert.deepEqual(
    actionlintMismatches,
    [],
    `workflow actionlint diverged from mise.toml (${miseTools.actionlint})`,
  );
});
