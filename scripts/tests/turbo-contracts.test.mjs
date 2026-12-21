import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const turboCli = path.join(repoRoot, "node_modules", "turbo", "bin", "turbo");

function makeFixture() {
  const parent = mkdtempSync(path.join(os.tmpdir(), "covel-turbo-contracts-"));
  const workspace = path.join(parent, "workspace");
  mkdirSync(workspace);
  for (const name of [
    "package.json",
    "pnpm-workspace.yaml",
    "pnpm-lock.yaml",
    "turbo.json",
    "tsconfig.json",
    "mise.toml",
  ]) {
    copyFileSync(path.join(repoRoot, name), path.join(workspace, name));
  }
  for (const group of ["apps", "packages", "plugins"]) {
    const sourceGroup = path.join(repoRoot, group);
    for (const entry of readdirSync(sourceGroup, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const source = path.join(sourceGroup, entry.name, "package.json");
      if (!existsSync(source)) continue;
      const target = path.join(workspace, group, entry.name);
      mkdirSync(target, { recursive: true });
      copyFileSync(source, path.join(target, "package.json"));
    }
  }
  return { parent, workspace };
}

function turbo(workspace, args, env = process.env) {
  const result = spawnSync(process.execPath, [turboCli, "run", ...args], {
    cwd: workspace,
    env: { ...env, TURBO_TELEMETRY_DISABLED: "1" },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

function dry(workspace, args, env) {
  const result = JSON.parse(turbo(workspace, [...args, "--dry=json"], env));
  return new Map(result.tasks.map((task) => [task.taskId, task]));
}

function task(tasks, id) {
  const found = tasks.get(id);
  assert.ok(found, `${id} missing from Turbo task graph`);
  return found;
}

function writeFixtureFile(workspace, relativePath, contents) {
  const target = path.join(workspace, relativePath);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, contents);
  return target;
}

test("E2E bundles reuse content across preview ports and invalidate source, config and environment", () => {
  const { parent, workspace } = makeFixture();
  try {
    const args = ["build:e2e", "--filter=@covel/web"];
    const id = "@covel/web#build:e2e";
    const original = task(
      dry(workspace, args, { ...process.env, RUNTIME_PORT: "3101" }),
      id,
    );
    const graph = dry(workspace, args);
    assert.equal(
      graph.has("@covel/plugin-handlers-utils#build"),
      false,
      "preview builds must not rewrite the SDK while the dev server is serving it",
    );
    assert.deepEqual(original.outputs, ["../../dist/web-e2e/**"]);
    assert.equal(
      task(dry(workspace, args, { ...process.env, RUNTIME_PORT: "3102" }), id)
        .hash,
      original.hash,
    );
    let previous = original.hash;
    for (const file of [
      "apps/web/src/main.tsx",
      "apps/web/vite.config.ts",
      ".env.production",
      "packages/plugin-handlers-utils/src/index.ts",
    ]) {
      writeFixtureFile(workspace, file, "changed\n");
      const next = task(dry(workspace, args), id).hash;
      assert.notEqual(next, previous, file);
      previous = next;
    }
    assert.notEqual(
      task(dry(workspace, args, { ...process.env, VITE_TEST: "changed" }), id)
        .hash,
      previous,
    );
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("Turbo hashes root config, prompts, and shared source into their consumers", () => {
  const { parent, workspace } = makeFixture();
  try {
    writeFixtureFile(
      workspace,
      "packages/shared/src/contract.ts",
      "export const contract = 1;\n",
    );
    const prompt = writeFixtureFile(
      workspace,
      "prompts/contract.md",
      "first prompt\n",
    );

    const serverBefore = dry(workspace, [
      "lint",
      "build",
      "--filter=@covel/server",
    ]);
    const initialLint = task(serverBefore, "@covel/server#lint").hash;
    const initialBuild = task(serverBefore, "@covel/server#build").hash;
    const tsconfig = path.join(workspace, "tsconfig.json");
    writeFileSync(tsconfig, `${readFileSync(tsconfig, "utf8")}\n`);
    const serverAfter = dry(workspace, [
      "lint",
      "build",
      "--filter=@covel/server",
    ]);
    assert.notEqual(task(serverAfter, "@covel/server#lint").hash, initialLint);
    assert.notEqual(
      task(serverAfter, "@covel/server#build").hash,
      initialBuild,
    );

    const promptBefore = dry(workspace, [
      "test",
      "--filter=@covel/create",
      "--filter=@covel/server",
    ]);
    writeFileSync(prompt, "second prompt\n");
    const promptAfter = dry(workspace, [
      "test",
      "--filter=@covel/create",
      "--filter=@covel/server",
    ]);
    for (const id of ["@covel/create#test", "@covel/server#test"]) {
      assert.notEqual(task(promptAfter, id).hash, task(promptBefore, id).hash);
    }

    const desktopBefore = dry(workspace, [
      "lint",
      "test",
      "--filter=@covel/desktop",
    ]);
    for (const id of ["@covel/desktop#lint", "@covel/desktop#test"]) {
      assert.deepEqual(task(desktopBefore, id).dependencies, [
        "@covel/shared#build",
      ]);
    }
    assert.equal(desktopBefore.has("@covel/web#build"), false);
    writeFixtureFile(
      workspace,
      "packages/shared/src/contract.ts",
      "export const contract = 2;\n",
    );
    const desktopAfter = dry(workspace, [
      "lint",
      "test",
      "--filter=@covel/desktop",
    ]);
    for (const id of ["@covel/desktop#lint", "@covel/desktop#test"]) {
      assert.notEqual(
        task(desktopAfter, id).hash,
        task(desktopBefore, id).hash,
      );
    }
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("Site builds hash content, configuration and base paths independently", () => {
  const { parent, workspace } = makeFixture();
  try {
    const args = ["build", "--filter=@covel/site", "--filter=@covel/docs"];
    const ids = ["@covel/site#build", "@covel/docs#build"];
    const env = { ...process.env, SITE_BASE: "/covel/" };
    let before = dry(workspace, args, env);
    assert.deepEqual([...before.keys()].sort(), [...ids].sort());
    for (const id of ids) {
      assert.deepEqual(task(before, id).dependencies, []);
      assert.ok(task(before, id).outputs.includes("dist/**"));
    }
    assert.ok(task(before, ids[0]).excludedOutputs.includes("dist/docs/**"));
    const alternateBase = dry(workspace, args, { ...env, SITE_BASE: "/" });
    for (const id of ids)
      assert.notEqual(task(before, id).hash, task(alternateBase, id).hash);

    for (const [file, affected] of [
      ["docs/guide.md", [ids[1]]],
      ["docs/public/image.svg", [ids[1]]],
      ["docs/changelog.d/note.md", []],
      ["docs/AGENTS.md", []],
      ["apps/docs/.vitepress/config.ts", [ids[1]]],
      ["apps/site/vite.config.ts", [ids[0]]],
      ["apps/site/.env.production", [ids[0]]],
      ["apps/docs/.env.production", [ids[1]]],
      ["mise.toml", ids],
      ["tsconfig.json", ids],
      ["pnpm-lock.yaml", ids],
      ["pnpm-workspace.yaml", ids],
      ["scripts/require-pnpm.mjs", ids],
      ["packages/runtime/src/unrelated.ts", []],
    ]) {
      const filename = path.join(workspace, file);
      const original = existsSync(filename)
        ? readFileSync(filename, "utf8")
        : "";
      writeFixtureFile(workspace, file, `${original}\n`);
      const after = dry(workspace, args, env);
      for (const id of ids) {
        assert.equal(
          task(before, id).hash !== task(after, id).hash,
          affected.includes(id),
          `${file}: ${id}`,
        );
      }
      before = after;
    }
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("Site tests invalidate when their world and plugin fixtures change", () => {
  const { parent, workspace } = makeFixture();
  try {
    const args = ["test", "--filter=@covel/site"];
    const id = "@covel/site#test";
    let before = task(dry(workspace, args), id).hash;
    for (const file of [
      "packs/builtin.yaml",
      "worlds/haruka-academy/world.yaml",
      "worlds/haruka-academy/content/affinity.yaml",
      "worlds/haruka-academy/content/characters.yaml",
      "worlds/haruka-academy/assets/portraits/mio.webp",
      "plugins/narrator/PLUGIN.md",
      "plugins/scene-stage/runtimes/story-cues/RUNTIME.md",
    ]) {
      const fixture = writeFixtureFile(workspace, file, "initial fixture\n");
      const added = task(dry(workspace, args), id).hash;
      assert.notEqual(added, before, `${file}: addition`);
      writeFileSync(fixture, "updated fixture\n");
      const changed = task(dry(workspace, args), id).hash;
      assert.notEqual(changed, added, `${file}: change`);
      before = changed;
    }
    writeFixtureFile(
      workspace,
      "packages/runtime/src/unrelated.ts",
      "unrelated\n",
    );
    assert.equal(task(dry(workspace, args), id).hash, before);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("PostgreSQL test env reaches Turbo child and uncached test runs twice", () => {
  const { parent, workspace } = makeFixture();
  try {
    const marker = path.join(parent, "store-test-runs.jsonl");
    const storeDir = path.join(workspace, "packages", "store");
    const manifestPath = path.join(storeDir, "package.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.scripts.test = "node fake-store-test.mjs";
    writeFileSync(manifestPath, `${JSON.stringify(manifest)}\n`);
    writeFileSync(
      path.join(storeDir, "fake-store-test.mjs"),
      `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(marker)}, JSON.stringify({ database: process.env.DATABASE_URL, required: process.env.COVEL_REQUIRE_PG_TESTS }) + "\\n");\n`,
    );

    const env = {
      ...process.env,
      DATABASE_URL: "postgresql://test.invalid/covel",
      COVEL_REQUIRE_PG_TESTS: "1",
    };
    for (let i = 0; i < 2; i += 1) {
      turbo(workspace, ["test", "--filter=@covel/store", "--only"], env);
    }
    const runs = readFileSync(marker, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(runs, [
      { database: env.DATABASE_URL, required: "1" },
      { database: env.DATABASE_URL, required: "1" },
    ]);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("Turbo plugin consumer tasks cover every bundled plugin subdirectory", () => {
  const turboConfig = JSON.parse(
    readFileSync(path.join(repoRoot, "turbo.json"), "utf8"),
  );
  const ignoredDirs = new Set(["node_modules", ".turbo", "dist"]);
  const actualSubdirs = new Set();
  const pluginsRoot = path.join(repoRoot, "plugins");
  for (const pluginEntry of readdirSync(pluginsRoot, { withFileTypes: true })) {
    if (!pluginEntry.isDirectory() || ignoredDirs.has(pluginEntry.name)) {
      continue;
    }
    const pluginDir = path.join(pluginsRoot, pluginEntry.name);
    for (const child of readdirSync(pluginDir, { withFileTypes: true })) {
      if (!child.isDirectory() || ignoredDirs.has(child.name)) continue;
      actualSubdirs.add(child.name);
    }
  }
  assert.ok(
    actualSubdirs.size > 0,
    "expected bundled plugins to contain subdirectories",
  );

  const consumerTasks = [
    "@covel/plugin-loader#test",
    "@covel/runtime#test",
    "@covel/runtime#lint",
    "@covel/server#test",
    "@covel/server#lint",
  ];
  const globPattern = /^\$TURBO_ROOT\$\/plugins\/\*\/\{([^}]+)\}\/\*\*$/;
  for (const taskId of consumerTasks) {
    const inputs = turboConfig.tasks?.[taskId]?.inputs ?? [];
    const match = inputs
      .map((entry) =>
        typeof entry === "string" ? globPattern.exec(entry) : null,
      )
      .find(Boolean);
    assert.ok(match, `${taskId} must declare a plugins/*/{...}/** input glob`);
    const covered = new Set(match[1].split(","));
    const missing = [...actualSubdirs].filter((dir) => !covered.has(dir));
    assert.deepEqual(
      missing,
      [],
      `${taskId} Turbo inputs omit bundled plugin subdirectories: ${missing.join(", ")}`,
    );
  }
});

test("Unified plugin test task invalidates on plugin, world, server-helper, and config inputs", () => {
  const { parent, workspace } = makeFixture();
  try {
    const args = ["//#test:plugins"];
    const id = "//#test:plugins";
    let before = task(dry(workspace, args), id).hash;
    for (const [file, shouldInvalidate] of [
      ["plugins/narrator/PLUGIN.md", true],
      ["plugins/affinity/tests/affinity.test.js", true],
      ["worlds/haruka-academy/media/scenes.registry.json", true],
      ["apps/server/src/world-seed-loader.ts", true],
      ["vitest.plugins.config.ts", true],
      ["apps/web/src/unrelated.ts", false],
    ]) {
      writeFixtureFile(workspace, file, "changed\n");
      const after = task(dry(workspace, args), id).hash;
      assert.equal(after !== before, shouldInvalidate, file);
      before = after;
    }
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});
