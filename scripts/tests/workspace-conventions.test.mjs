// Executable repository invariants that replace prose rules in AGENTS.md:
// dependency alignment, bundled plugin manifests, TypeScript strictness,
// host-profile centralization, PgStore jsonb safety, plugin fetch isolation,
// CLAUDE.md thin import wrappers, and repo root hygiene.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseSync } from "oxc-parser";
import { parse as parseYaml } from "yaml";

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "staging",
  ".vite",
  ".vitepress",
  "coverage",
]);

function walkFiles(directory, predicate) {
  const found = [];
  if (!existsSync(directory)) return found;
  for (const name of readdirSync(directory).sort()) {
    if (IGNORED_DIRS.has(name)) continue;
    const full = path.join(directory, name);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      found.push(...walkFiles(full, predicate));
    } else if (predicate(full, name)) {
      found.push(full);
    }
  }
  return found;
}

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/\/\/[^\n]*/g, "");
}

function readPackageJsonFiles() {
  const roots = [
    path.join(root, "package.json"),
    path.join(root, "templates/plugin-with-tools/package.json"),
  ];
  for (const group of ["apps", "packages", "plugins"]) {
    const dir = path.join(root, group);
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir).sort()) {
      const pj = path.join(dir, entry, "package.json");
      if (existsSync(pj)) roots.push(pj);
    }
  }
  return roots;
}

test("shared dependencies stay aligned with pnpm-workspace.yaml catalog across workspace manifests and scaffold", () => {
  const workspace = parseYaml(
    readFileSync(path.join(root, "pnpm-workspace.yaml"), "utf8"),
  );
  const catalog = workspace?.catalog ?? {};
  for (const required of ["zod", "vitest", "@vitest/coverage-v8"]) {
    assert.equal(
      typeof catalog[required],
      "string",
      `pnpm-workspace.yaml catalog must pin ${required}`,
    );
  }

  const problems = [];
  for (const pj of readPackageJsonFiles()) {
    const rel = path.relative(root, pj).split(path.sep).join("/");
    const manifest = JSON.parse(readFileSync(pj, "utf8"));
    for (const section of ["dependencies", "devDependencies"]) {
      const deps = manifest[section];
      if (!deps) continue;
      for (const [pkg, spec] of Object.entries(deps)) {
        if (Object.hasOwn(catalog, pkg) && spec !== "catalog:") {
          problems.push(
            `${rel} (${section}.${pkg}): expected "catalog:", found ${JSON.stringify(spec)}`,
          );
        }
      }
    }
    const peers = manifest.peerDependencies;
    if (peers) {
      for (const [pkg, spec] of Object.entries(peers)) {
        if (
          Object.hasOwn(catalog, pkg) &&
          spec !== "catalog:" &&
          spec !== catalog[pkg]
        ) {
          problems.push(
            `${rel} (peerDependencies.${pkg}): expected ${JSON.stringify(catalog[pkg])}, found ${JSON.stringify(spec)}`,
          );
        }
      }
    }
  }
  assert.deepEqual(problems, []);
});

test("bundled plugins ship versionless ESM package.json manifests", () => {
  const problems = [];
  for (const entry of readdirSync(path.join(root, "plugins")).sort()) {
    const pluginDir = path.join(root, "plugins", entry);
    if (!statSync(pluginDir).isDirectory()) continue;
    if (!existsSync(path.join(pluginDir, "PLUGIN.md"))) continue;
    const pjPath = path.join(pluginDir, "package.json");
    if (!existsSync(pjPath)) {
      problems.push(`plugins/${entry}: missing package.json`);
      continue;
    }
    const manifest = JSON.parse(readFileSync(pjPath, "utf8"));
    if (manifest.type !== "module") {
      problems.push(`plugins/${entry}/package.json: expected "type": "module"`);
    }
    if ("version" in manifest) {
      problems.push(
        `plugins/${entry}/package.json: remove "version" (version lives only in PLUGIN.md)`,
      );
    }
  }
  assert.deepEqual(problems, []);
});

test("TypeScript configs preserve strict flags and never exclude test suites", () => {
  const rootConfig = JSON.parse(
    readFileSync(path.join(root, "tsconfig.json"), "utf8"),
  );
  assert.equal(rootConfig.compilerOptions?.strict, true);
  assert.equal(rootConfig.compilerOptions?.noImplicitOverride, true);
  assert.equal(rootConfig.compilerOptions?.noUncheckedIndexedAccess, true);

  const testExcludePattern = /(?:^|\/)(?:tests?|__tests__)(?:\/|$)|\.test\./i;
  const problems = [];
  for (const group of ["apps", "packages"]) {
    const configs = walkFiles(path.join(root, group), (_, name) =>
      /^tsconfig(?:\..+)?\.json$/.test(name),
    );
    for (const file of configs) {
      const rel = path.relative(root, file).split(path.sep).join("/");
      if (rel.endsWith("tsconfig.build.json")) continue;
      const parsed = JSON.parse(stripComments(readFileSync(file, "utf8")));
      for (const pattern of parsed.exclude ?? []) {
        if (testExcludePattern.test(String(pattern))) {
          problems.push(`${rel}: excludes test pattern "${pattern}"`);
        }
      }
    }
  }
  assert.deepEqual(problems, []);
});

test("env.deploymentTier is read only in apps/server/src/host-profile.ts", () => {
  const serverSrc = path.join(root, "apps/server/src");
  const allowed = path.join(serverSrc, "host-profile.ts");
  const problems = [];
  for (const file of walkFiles(serverSrc, (_, name) =>
    /\.[cm]?[jt]sx?$/.test(name),
  )) {
    if (file === allowed) continue;
    const text = stripComments(readFileSync(file, "utf8"));
    if (/\bdeploymentTier\b|\bDEPLOYMENT_TIER\b/.test(text)) {
      problems.push(path.relative(root, file).split(path.sep).join("/"));
    }
  }
  assert.deepEqual(problems, []);
});

test("postgres.js sql.json never receives pre-stringified JSON", () => {
  const problems = [];
  for (const group of ["apps", "packages"]) {
    const files = walkFiles(path.join(root, group), (full, name) => {
      if (!/\.[cm]?[jt]sx?$/.test(name)) return false;
      return !/\.test\.|\.spec\./.test(full);
    });
    for (const file of files) {
      const text = stripComments(readFileSync(file, "utf8"));
      if (/\bsql\.json\s*\(\s*JSON\.stringify\b/.test(text)) {
        problems.push(path.relative(root, file).split(path.sep).join("/"));
      }
    }
  }
  assert.deepEqual(problems, []);
});

function unwrapCallee(node) {
  let current = node;
  while (
    current &&
    (current.type === "ChainExpression" ||
      current.type === "ParenthesizedExpression")
  ) {
    current = current.expression;
  }
  return current;
}

function isBareFetchCallee(node) {
  const callee = unwrapCallee(node);
  if (!callee) return false;
  if (callee.type === "Identifier") return callee.name === "fetch";
  if (callee.type === "MemberExpression") {
    const object = unwrapCallee(callee.object);
    if (
      object?.type !== "Identifier" ||
      (object.name !== "globalThis" &&
        object.name !== "window" &&
        object.name !== "self")
    ) {
      return false;
    }
    return callee.computed
      ? callee.property?.type === "Literal" && callee.property.value === "fetch"
      : callee.property?.type === "Identifier" &&
          callee.property.name === "fetch";
  }
  return false;
}

function findBareFetchCalls(filePath, source) {
  const parsed = parseSync(filePath, source);
  if (parsed.errors.length > 0) {
    throw new Error(`${filePath}: ${parsed.errors[0].message}`);
  }
  const lines = [];
  const pending = [parsed.program];
  while (pending.length > 0) {
    const node = pending.pop();
    if (node.type === "CallExpression" && isBareFetchCallee(node.callee)) {
      lines.push(source.slice(0, node.start).split("\n").length);
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const entry of value) {
          if (entry && typeof entry.type === "string") pending.push(entry);
        }
      } else if (value && typeof value.type === "string") {
        pending.push(value);
      }
    }
  }
  return lines.sort((a, b) => a - b);
}

test("findBareFetchCalls ignores strings, comments, and scoped fetch calls while flagging global fetch", () => {
  assert.deepEqual(
    findBareFetchCalls(
      "allowed.ts",
      'const msg = "fetch(url)"; // fetch(url)\nctx.fetch(url); client.fetch(url);',
    ),
    [],
  );
  assert.deepEqual(
    findBareFetchCalls(
      "flagged.ts",
      'fetch(url);\nglobalThis.fetch(url);\nwindow["fetch"](url);',
    ),
    [1, 2, 3],
  );
});

test("bundled plugins do not call bare global fetch() in production code", () => {
  const problems = [];
  const files = walkFiles(path.join(root, "plugins"), (full, name) => {
    if (!/\.[cm]?[jt]sx?$/.test(name)) return false;
    return !/(?:^|\/)(?:tests?|__tests__)\/|\.test\.|\.spec\./.test(
      path.relative(root, full).split(path.sep).join("/"),
    );
  });
  for (const file of files) {
    const rel = path.relative(root, file).split(path.sep).join("/");
    for (const line of findBareFetchCalls(rel, readFileSync(file, "utf8"))) {
      problems.push(`${rel}:${line}`);
    }
  }
  assert.deepEqual(problems, []);
});

test("every CLAUDE.md file pairs with a sibling AGENTS.md and imports @AGENTS.md", () => {
  const claudeFiles = walkFiles(root, (_, name) => name === "CLAUDE.md");
  assert.ok(claudeFiles.length > 0, "expected at least root CLAUDE.md");
  const problems = [];
  for (const file of claudeFiles) {
    const rel = path.relative(root, file).split(path.sep).join("/");
    const sibling = path.join(path.dirname(file), "AGENTS.md");
    if (!existsSync(sibling)) {
      problems.push(`${rel}: missing sibling AGENTS.md`);
    }
    const content = readFileSync(file, "utf8");
    if (!/^@AGENTS\.md$/m.test(content)) {
      problems.push(`${rel}: must contain @AGENTS.md import`);
    }
  }
  assert.deepEqual(problems, []);
});

test("repository does not track local env files or disallowed root scratch paths", () => {
  const tracked = execFileSync("git", ["ls-files"], {
    cwd: root,
    encoding: "utf8",
  })
    .split(/\r?\n/)
    .filter(Boolean);
  const forbidden = tracked.filter(
    (file) =>
      /^(?:\.env(?:\.llm)?|llm\.toml|context\.md|progress\.md)$/.test(file) ||
      /^(?:audits|plans)\//.test(file),
  );
  assert.deepEqual(forbidden, []);
});
