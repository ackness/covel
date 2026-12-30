import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { createKernel, type Plugin, type Texts } from "#kernel";
import { bundledFolders, findPacks, problem, readJson, type Packs, type PluginEntry } from "./packs.ts";
import { limit } from "./sandbox/limits.ts";
import { readTexts } from "./texts.ts";

export function trustFile(games: string) {
  const folder = dirname(games);
  const path = join(folder, "trusted.json");
  try {
    if (!lstatSync(path).isFile()) throw new Error(`Expected a regular file: ${path}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { path, trusted: {} as Record<string, string> };
    throw error;
  }
  const trusted = z.record(z.string(), z.string()).parse(readJson(folder, "trusted.json"));
  return { path, trusted };
}

/** Hashes a plugin file table binding sorted paths, byte lengths, and contents. */
export function digestFileTable(files: ReadonlyMap<string, Buffer>): string {
  const hash = createHash("sha256");
  for (const name of [...files.keys()].sort()) {
    const bytes = files.get(name)!;
    hash.update(JSON.stringify([name, bytes.length])).update(bytes);
  }
  return hash.digest("hex");
}

/** Bind names and lengths too, so no change in where one module ends and the next begins goes unnoticed. */
export function snapshot(folder: string, includeManifest = false) {
  const bundled = bundledFolders(folder).length > 0;
  let size = 0;
  const files = new Map<string, Buffer>();
  for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error(`Symbolic link in plugin: ${entry.name}`);
    if (entry.name.includes("\\")) throw Error("Invalid plugin filename: " + entry.name);
    const path = join(entry.parentPath, entry.name);
    const name = relative(folder, path).split(sep).join("/");
    if (bundled && name.startsWith("plugins/")) continue;
    const wanted = /\.[cm]?[jt]s$|^texts\/.*\.(json|md)$/.test(name) || (includeManifest && name === "plugin.json");
    if (!entry.isFile() || !wanted) continue;
    const stat = lstatSync(path);
    if (!stat.isFile()) throw Error("Expected a regular file: " + name);
    if (size + stat.size > limit.bytes) throw Error("Plugin too large");
    const bytes = readFileSync(path);
    if ((size += bytes.length) > limit.bytes) throw Error("Plugin too large");
    files.set(name, bytes);
  }
  if (!files.has("index.ts")) throw new Error("Missing index.ts");
  return { files, digest: digestFileTable(files) };
}

export function packArgs(packs: string, games: string) {
  const quote = (path: string) => "'" + path.replaceAll("'", "'\\''") + "'";
  return `--packs ${quote(packs)} --games ${quote(games)}`;
}
export const packCommand = () => process.env.COVEL_CLI_INVOKED ? "covel pack" : "node cli/pack.ts";
export const trustHint = ({ id, folder, packFolder = folder }: { id: string; folder: string; packFolder?: string }, games: string) =>
  `Review the code first, then run: ${packCommand()} trust ${id} ${packArgs(dirname(packFolder), games)}`;

export const consent = (digest: string, uses: string[], slot?: PluginEntry["slot"], scope: "game" | "host" = "game") =>
  scope === "host" ? `${digest}:host` : digest + ":" + uses.toSorted().join(",") + (slot ? ":" + slot : "");

/** Infers the gameplay replacement slot supported by a loaded plugin's provided contracts. */
export function providedSlot(provides: { has(key: string): boolean }): PluginEntry["slot"] {
  if (provides.has("combat@1")) return "combat";
  if (provides.has("main@1") && !provides.has("character@1") && !provides.has("persona@1")) return "main";
  return undefined;
}

async function external({ id, folder, uses, slot }: PluginEntry, trusted?: string) {
  if (!trusted) throw new Error("not trusted");
  const { files, digest } = snapshot(folder);
  if (trusted !== consent(digest, uses, slot)) throw new Error("not trusted (code changed)");
  const messages = readTexts(join(folder, "texts"), files);
  const { sandbox } = await import("./sandbox.ts");
  const plugin = await sandbox(id, digest, files, messages);
  const names = [...new Set(Object.values(plugin.uses).map(u => u.contract.name))];
  if (trusted !== consent(digest, names, slot)) throw Error("plugin.json uses must list: " + names.join(", "));
  return { plugin, messages };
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
    if (entry.scope === "host") continue;
    const { id, folder } = entry;
    delete entry.problem;
    delete entry.provides;
    try {
      const path = join(folder, "texts");
      const { plugin, messages } = entry.external ? await external(entry, trusted[id]) : {
        plugin: (await import(pathToFileURL(join(folder, "index.ts")).href)).default as Plugin,
        messages: existsSync(path) ? readTexts(path) : undefined,
      };
      if (plugin?.id !== id || plugin.scope !== "game") throw new Error(`Expected default export of game plugin ${id}`);
      createKernel({ plugins: [plugin] }); // Isolate installation errors before assembling the program.
      const { provides } = plugin;
      const slot = providedSlot(provides);
      if (entry.slot && entry.slot !== slot) throw new Error(`plugin.json slot "${entry.slot}" does not match provided contracts`);
      if (!entry.external) entry.slot = slot;
      entry.provides = [...provides.keys()];
      if (messages) texts[id] = entry.texts = messages;
      if (plugin.settings) entry.settings = plugin.settings;
      plugins.push(plugin);
    } catch (error) {
      entry.problem = problem(error);
      if (games && entry.problem.startsWith("not trusted")) entry.problem += ". " + trustHint(entry, games);
    }
  }
  return { plugins, texts };
}
