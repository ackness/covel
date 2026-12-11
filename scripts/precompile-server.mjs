#!/usr/bin/env node
/**
 * precompile-server.mjs — turn the server's TypeScript into JavaScript inside a
 * deployment copy of the repository, so the server starts without compiling.
 *
 * Workspace packages export their TS source and the server normally runs it
 * through tsx, which compiles each file on first import and caches the result
 * in the temporary directory. A fresh container has an empty cache: on a
 * 0.1-CPU host that compile is about half of a cold start.
 *
 * This writes `<file>.js` (and a source map) beside each `<file>.ts` of
 * `apps/server/src` and of every package whose exports point at `.ts`,
 * deletes the TS source, and points those exports at the JavaScript. Files
 * keep their place, so paths built from `import.meta.url` still resolve. The
 * compiler is the esbuild that tsx itself uses, so the code is the same.
 *
 * It rewrites the copy it is given and refuses a Git checkout.
 *
 * Usage: node scripts/precompile-server.mjs <root>
 */
import {
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const SOURCE_FILE = /(?<!\.d)\.(?:ts|mts)$/;

/** The esbuild tsx runs with, resolved from the server's own dependencies. */
function loadEsbuild(root) {
  const fromServer = createRequire(path.join(root, "apps/server/package.json"));
  const fromTsx = createRequire(fromServer.resolve("tsx/package.json"));
  return fromTsx("esbuild");
}

function sourceFiles(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && SOURCE_FILE.test(entry.name))
    .map((entry) => path.join(entry.parentPath, entry.name));
}

/** Every string in an exports/bin map, with `./…ts` turned into `./….js`. */
function toJavaScript(value) {
  if (typeof value === "string")
    return SOURCE_FILE.test(value)
      ? value.replace(/\.ts$/, ".js").replace(/\.mts$/, ".mjs")
      : value;
  if (Array.isArray(value)) return value.map(toJavaScript);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [
        key,
        key === "types" ? inner : toJavaScript(inner),
      ]),
    );
  return value;
}

/** Packages that ship TS source: their exports name a `.ts` file. */
function sourcePackages(root) {
  const packagesDir = path.join(root, "packages");
  const found = [];
  for (const name of readdirSync(packagesDir)) {
    const manifestPath = path.join(packagesDir, name, "package.json");
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    const exportsText = JSON.stringify(toJavaScript(manifest.exports ?? null));
    if (exportsText === JSON.stringify(manifest.exports ?? null)) continue;
    if (!existsSync(path.join(packagesDir, name, "src"))) continue;
    found.push({ dir: path.join(packagesDir, name), manifestPath, manifest });
  }
  return found;
}

export function precompileServer(root) {
  if (existsSync(path.join(root, ".git"))) {
    throw new Error(
      `${root} is a Git checkout; precompile-server rewrites the tree it is given, so run it on a deployment copy`,
    );
  }
  const esbuild = loadEsbuild(root);
  const target = `node${process.versions.node}`;
  const packages = sourcePackages(root);
  const dirs = [
    path.join(root, "apps/server/src"),
    ...packages.map(({ dir }) => path.join(dir, "src")),
  ];
  let files = 0;
  for (const dir of dirs) {
    for (const file of sourceFiles(dir)) {
      const output = file.replace(/\.ts$/, ".js").replace(/\.mts$/, ".mjs");
      const result = esbuild.transformSync(readFileSync(file, "utf8"), {
        loader: "ts",
        format: "esm",
        target,
        sourcemap: "external",
        sourcefile: path.basename(file),
      });
      const mapName = `${path.basename(output)}.map`;
      writeFileSync(output, `${result.code}//# sourceMappingURL=${mapName}\n`);
      writeFileSync(path.join(path.dirname(output), mapName), result.map);
      rmSync(file);
      files += 1;
    }
  }
  for (const { manifestPath, manifest } of packages) {
    const next = { ...manifest, exports: toJavaScript(manifest.exports) };
    if (manifest.bin) next.bin = toJavaScript(manifest.bin);
    writeFileSync(manifestPath, `${JSON.stringify(next, null, 2)}\n`);
  }
  return { files, packages: packages.map(({ dir }) => path.basename(dir)) };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const root = process.argv[2];
  if (!root) {
    console.error("usage: node scripts/precompile-server.mjs <root>");
    process.exit(1);
  }
  const { files, packages } = precompileServer(path.resolve(root));
  console.log(
    `precompiled ${files} files (apps/server, ${packages.join(", ")})`,
  );
}
