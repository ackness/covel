import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { createKernel, type Plugin, type Texts } from "#kernel";
import { findPacks, problem, readJson, type Packs } from "./packs.ts";
import { readTexts } from "./texts.ts";

export function trustFile(games: string) {
  const folder = dirname(games);
  const path = join(folder, "trusted.json");
  const trusted = existsSync(path) ? z.record(z.string(), z.string()).parse(readJson(folder, "trusted.json")) : {};
  return { path, trusted };
}

/** Bind names and lengths too, so no change in where one module ends and the next begins goes unnoticed. */
export function snapshot(folder: string) {
  const hash = createHash("sha256");
  const files = new Map<string, Buffer>();
  for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error(`Symbolic link in plugin: ${entry.name}`);
    if (!entry.isFile() || !/\.[cm]?[jt]s$/.test(entry.name)) continue;
    const path = join(entry.parentPath, entry.name);
    files.set(relative(folder, path), readFileSync(path));
  }
  if (!files.has("index.ts")) throw new Error("Missing index.ts");
  for (const name of [...files.keys()].sort()) {
    const bytes = files.get(name)!;
    hash.update(JSON.stringify([name, bytes.length])).update(bytes);
  }
  return { files, digest: hash.digest("hex") };
}

// Keep the checked bytes for late imports too. A new consent gets its own module cache entries.
const sources = new Map<string, { folder: string; source: Buffer }>();
registerHooks({
  resolve(name, context, next) {
    const { parentURL } = context;
    if (parentURL === import.meta.url && sources.has(name)) return { shortCircuit: true, url: name };
    if (!parentURL || !sources.has(parentURL)) return next(name, context);
    if (name === "#kernel" || name === "zod" || /^#contracts\/[a-z][a-z0-9-]*$/.test(name))
      return { shortCircuit: true, url: import.meta.resolve(name) };
    if (/^\.{1,2}\//.test(name)) {
      const url = new URL(name, parentURL);
      url.search = new URL(parentURL).search;
      if (sources.get(url.href)?.folder === sources.get(parentURL)!.folder) return { shortCircuit: true, url: url.href };
    }
    throw new Error(`Import not allowed: ${name}`);
  },
  load(url, context, next) {
    const source = sources.get(url)?.source;
    return source ? { shortCircuit: true, format: "module-typescript", source } : next(url, context);
  },
});

export function trustHint({ id, folder }: { id: string; folder: string }, games: string) {
  const quote = (path: string) => "'" + path.replaceAll("'", "'\\''") + "'";
  return `Review the code first, then run: node cli/pack.ts trust ${id} --packs ${quote(dirname(folder))} --games ${quote(games)}`;
}

async function external(folder: string, trusted?: string) {
  if (!trusted) throw new Error("not trusted");
  const { files, digest } = snapshot(folder);
  if (trusted !== digest) throw new Error("not trusted (code changed)");
  const suffix = `?covel=${digest}`;
  for (const [name, source] of files) sources.set(pathToFileURL(join(folder, name)).href + suffix, { folder, source });
  return import(pathToFileURL(join(folder, "index.ts")).href + suffix);
}

export async function loadPlugins(packs: Packs = findPacks(), games?: string) {
  const plugins: Plugin[] = [];
  const texts: Record<string, Texts> = {};
  let trusted: Record<string, string> = {};
  if (games && games !== ":memory:") {
    try {
      trusted = trustFile(games).trusted;
    } catch (error) {
      packs.errors.set(join(dirname(games), "trusted.json"), problem(error));
    }
  }
  for (const entry of packs.plugins.values()) {
    const { id, folder } = entry;
    try {
      const module = entry.external ? await external(folder, trusted[id]) : await import(pathToFileURL(join(folder, "index.ts")).href);
      const plugin: Plugin = module.default;
      if (plugin?.id !== id || plugin.scope !== "game") throw new Error(`Expected default export of game plugin ${id}`);
      createKernel({ plugins: [plugin] }); // Isolate installation errors before assembling the program.
      const path = join(folder, "texts");
      if (existsSync(path)) texts[id] = entry.texts = readTexts(path);
      plugins.push(plugin);
    } catch (error) {
      entry.problem = problem(error);
      if (games && entry.problem.startsWith("not trusted")) entry.problem += ". " + trustHint(entry, games);
    }
  }
  return { plugins, texts };
}
