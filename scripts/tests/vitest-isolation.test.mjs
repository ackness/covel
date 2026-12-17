import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const moduleMockPattern =
  /\bvi\.(?:mock|doMock|unmock|resetModules|hoisted)\s*\(/;

function walkTestFiles(dir, baseDir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkTestFiles(full, baseDir));
    } else if (/\.test\.[cm]?[jt]sx?$/.test(entry.name)) {
      results.push(path.relative(baseDir, full).replaceAll("\\", "/"));
    }
  }
  return results;
}

function parseIsolatedFiles(configSource) {
  const match = /const\s+isolatedFiles\s*=\s*\[([\s\S]*?)\]/.exec(configSource);
  if (!match) return [];
  return [...match[1].matchAll(/["']([^"']+)["']/g)].map((entry) => entry[1]);
}

function usesNonIsolatedProject(configSource) {
  return (
    /\bsharedModuleConfig\b/.test(configSource) ||
    /\bisolate\s*:\s*false\b/.test(configSource)
  );
}

test("non-isolated Vitest suites do not use module-level mocks", () => {
  const violations = [];
  const staleIsolated = [];

  for (const group of ["apps", "packages", "plugins"]) {
    const groupDir = path.join(repoRoot, group);
    if (!fs.existsSync(groupDir)) continue;
    for (const entry of fs.readdirSync(groupDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pkgDir = path.join(groupDir, entry.name);
      const configPath = path.join(pkgDir, "vitest.config.ts");
      if (!fs.existsSync(configPath)) continue;
      const source = fs.readFileSync(configPath, "utf8");
      if (!usesNonIsolatedProject(source)) continue;

      const isolated = new Set(parseIsolatedFiles(source));
      for (const rel of isolated) {
        if (!fs.existsSync(path.join(pkgDir, rel))) {
          staleIsolated.push(`${group}/${entry.name}/${rel}`);
        }
      }

      for (const rel of walkTestFiles(path.join(pkgDir, "tests"), pkgDir)) {
        if (isolated.has(rel)) continue;
        const content = fs.readFileSync(path.join(pkgDir, rel), "utf8");
        if (moduleMockPattern.test(content)) {
          violations.push(`${group}/${entry.name}/${rel}`);
        }
      }
    }
  }

  // Root unified plugin suite runs all bundled plugin tests without module isolation.
  const pluginsConfigPath = path.join(repoRoot, "vitest.plugins.config.ts");
  if (fs.existsSync(pluginsConfigPath)) {
    const pluginsDir = path.join(repoRoot, "plugins");
    for (const entry of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pluginDir = path.join(pluginsDir, entry.name);
      for (const rel of walkTestFiles(
        path.join(pluginDir, "tests"),
        pluginDir,
      )) {
        const content = fs.readFileSync(path.join(pluginDir, rel), "utf8");
        if (moduleMockPattern.test(content)) {
          violations.push(`plugins/${entry.name}/${rel}`);
        }
      }
    }
  }

  assert.deepEqual(
    staleIsolated,
    [],
    "isolatedFiles entries in vitest.config.ts must point to existing test files",
  );
  assert.deepEqual(
    violations,
    [],
    "test files using vi.mock/vi.doMock/vi.resetModules/vi.hoisted must run in an isolated Vitest project",
  );
});
