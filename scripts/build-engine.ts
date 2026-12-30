import { execFileSync } from "node:child_process";
import { globSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const dist = join(root, "packages/engine/dist");
rmSync(dist, { recursive: true, force: true });
execFileSync(process.execPath, ["node_modules/typescript/bin/tsc", "-p", "packages/engine/tsconfig.json"], {
  cwd: root,
  stdio: "inherit",
});

// rewriteRelativeImportExtensions only updates JS. Consumers also resolve declarations as ESM.
for (const file of globSync("**/*.d.ts", { cwd: dist })) {
  const path = join(dist, file);
  const source = readFileSync(path, "utf8");
  const rewritten = source.replace(/(["']\.\.?\/[^"'\r\n]+)\.ts(["'])/g, "$1.js$2");
  if (source !== rewritten) writeFileSync(path, rewritten);
}
