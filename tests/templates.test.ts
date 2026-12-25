import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

const REPO_ROOT = resolve(import.meta.dirname, "..");

test("world template passes pack check and plays cleanly in both languages", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "covel-tpl-world-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const games = join(root, "games.db");
  const models = join(root, "models.json");
  const worldDir = resolve(REPO_ROOT, "templates/world");

  const check = spawnSync(
    process.execPath,
    ["cli/pack.ts", "--packs", join(root, "packs"), "--games", games, "check", worldDir],
    { cwd: REPO_ROOT, encoding: "utf8" },
  );
  assert.equal(check.status, 0, check.stderr || check.stdout);
  assert.equal(check.stderr, "");

  for (const [language, input] of [
    ["en", "1\nAsh\nOpen the door\n/undo\n/quit\n"],
    ["zh", "1\nAsh\nOpen the door\n/undo\n/quit\n"],
  ] as const) {
    const play = spawnSync(
      process.execPath,
      [
        "cli/play.ts",
        "--packs",
        join(root, "packs"),
        "--games",
        games,
        "--models",
        models,
        "--demo",
        "--new",
        "--world",
        worldDir,
        "--language",
        language,
      ],
      { cwd: REPO_ROOT, input, encoding: "utf8" },
    );
    assert.equal(play.status, 0, play.stderr);
    assert.match(play.stdout, /Open the door/);
  }
});

test("plugin template passes trust, pack check, and standalone type-check", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "covel-tpl-plugin-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packs = join(root, "packs");
  const folder = join(packs, "watch");
  const games = join(root, "games.db");
  await cp(resolve(REPO_ROOT, "templates/plugin"), folder, { recursive: true });

  const trust = spawnSync(
    process.execPath,
    ["cli/pack.ts", "--packs", packs, "--games", games, "trust", "ann.clock"],
    { cwd: REPO_ROOT, input: "yes\n", encoding: "utf8" },
  );
  assert.equal(trust.status, 0, trust.stderr);

  const check = spawnSync(
    process.execPath,
    ["cli/pack.ts", "--packs", packs, "--games", games, "check", folder],
    { cwd: REPO_ROOT, encoding: "utf8" },
  );
  assert.equal(check.status, 0, check.stderr || check.stdout);
  assert.equal(check.stderr, "");

  // Verify the standalone tsconfig documented in docs/authors.md type-checks index.ts.
  const tsconfig = {
    compilerOptions: {
      target: "es2024",
      module: "preserve",
      strict: true,
      skipLibCheck: true,
      allowImportingTsExtensions: true,
      noEmit: true,
      erasableSyntaxOnly: true,
      paths: {
        "#kernel": [resolve(REPO_ROOT, "kernel/index.ts")],
        "#contracts/*": [resolve(REPO_ROOT, "contracts/*.ts")],
        zod: [resolve(REPO_ROOT, "node_modules/zod")],
      },
    },
    include: ["index.ts"],
  };
  await writeFile(join(folder, "tsconfig.json"), JSON.stringify(tsconfig, null, 2));
  const tsc = spawnSync(process.execPath, [resolve(REPO_ROOT, "node_modules/typescript/bin/tsc"), "-p", folder], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  assert.equal(tsc.status, 0, tsc.stderr || tsc.stdout);
});
