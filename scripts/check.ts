import { globSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

/** Keeps the size limits and the borders between plugins that the design promises. */
const problems: string[] = [];
const read = (path: string) => readFileSync(path, "utf8");
const lines = (paths: string[]) => paths.reduce((sum, path) => sum + read(path).split("\n").length - 1, 0);
const imports = (path: string) =>
  [...read(path).matchAll(/^(?:import|export|\}).*?from "([^"]+)"|\bimport\("([^"]+)"\)|^import "([^"]+)"/gm)].map((match) => (match[1] ?? match[2] ?? match[3])!);

function limit(name: string, paths: string[], max: number): void {
  const count = lines(paths);
  console.log(`${name}: ${count}/${max} lines`);
  if (count > max) problems.push(`${name} has ${count} lines; the limit is ${max}`);
}

const kernel = globSync("kernel/**/*.ts");
limit("kernel", kernel, 1000);
for (const path of kernel)
  for (const name of imports(path))
    if (!name.startsWith("./") && name !== "zod") problems.push(`${path} may not import ${name}`);

for (const entry of globSync("plugins/*/index.ts")) {
  const directory = dirname(entry);
  const files = globSync(`${directory}/**/*.ts`);
  limit(directory, files, 500);
  for (const path of files)
    for (const name of imports(path))
      if (name.includes("..") || (name.startsWith("#") && name !== "#kernel" && !name.startsWith("#contracts/")))
        problems.push(`${path} may not import ${name}`);
}

for (const problem of problems) console.error(problem);
if (problems.length > 0) process.exitCode = 1;
