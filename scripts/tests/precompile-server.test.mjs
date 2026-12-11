import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { precompileServer } from "../precompile-server.mjs";

const repoRoot = path.resolve(fileURLToPath(import.meta.url), "../../..");

function write(root, file, text) {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), text);
}

/** A copy shaped like the image: a server and one package exporting TS source. */
function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), "covel-precompile-"));
  // The server resolves tsx (and through it esbuild) from its node_modules.
  mkdirSync(path.join(root, "apps/server/node_modules"), { recursive: true });
  symlinkSync(
    path.join(repoRoot, "apps/server/node_modules/tsx"),
    path.join(root, "apps/server/node_modules/tsx"),
  );
  write(root, "apps/server/package.json", '{ "type": "module" }\n');
  write(
    root,
    "apps/server/src/index.ts",
    [
      'import { Mode, label } from "../../../packages/lib/src/index.js";',
      'import type { Label } from "../../../packages/lib/src/types.js";',
      "const text: Label = label(Mode.Play);",
      "console.log(text);",
      "",
    ].join("\n"),
  );
  write(
    root,
    "packages/lib/package.json",
    JSON.stringify({
      type: "module",
      exports: { ".": { types: "./src/index.ts", import: "./src/index.ts" } },
    }),
  );
  write(
    root,
    "packages/lib/src/index.ts",
    [
      "export enum Mode { Play = 'play' }",
      "export const here = import.meta.url;",
      "export function label(mode: Mode): string { return `mode:${mode}`; }",
      "",
    ].join("\n"),
  );
  write(root, "packages/lib/src/types.ts", "export type Label = string;\n");
  write(root, "packages/lib/src/env.d.ts", "declare const flag: boolean;\n");
  write(
    root,
    "packages/sdk/package.json",
    JSON.stringify({ exports: { ".": "./dist/index.js" } }),
  );
  write(root, "packages/sdk/src/index.ts", "export const sdk = 1;\n");
  return root;
}

test("the compiled server runs on plain Node from the files' own places", () => {
  const root = fixture();
  try {
    const { files, packages } = precompileServer(root);
    assert.equal(files, 3);
    assert.deepEqual(packages, ["lib"]);

    const out = execFileSync(process.execPath, ["apps/server/src/index.js"], {
      cwd: root,
      encoding: "utf8",
    });
    assert.equal(out.trim(), "mode:play");

    assert.ok(!existsSync(path.join(root, "packages/lib/src/index.ts")));
    assert.ok(existsSync(path.join(root, "packages/lib/src/index.js.map")));
    // Declarations are not code; a package that ships dist is left alone.
    assert.ok(existsSync(path.join(root, "packages/lib/src/env.d.ts")));
    assert.ok(existsSync(path.join(root, "packages/sdk/src/index.ts")));
    assert.deepEqual(
      JSON.parse(
        readFileSync(path.join(root, "packages/lib/package.json"), "utf8"),
      ).exports,
      { ".": { types: "./src/index.ts", import: "./src/index.js" } },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("refuses a Git checkout, whose source it would delete", () => {
  const root = fixture();
  try {
    mkdirSync(path.join(root, ".git"));
    assert.throws(() => precompileServer(root), /Git checkout/);
    assert.ok(existsSync(path.join(root, "apps/server/src/index.ts")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
