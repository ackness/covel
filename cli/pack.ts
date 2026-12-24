import { mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { createKernel, pick, translate } from "#kernel";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import { checkWorld } from "./check.ts";
import { describe, findPacks, missing, problem, required } from "./packs.ts";
import { loadPlugins, snapshot, trustFile } from "./plugins.ts";
import { programOptions } from "./program.ts";
import { readTexts } from "./texts.ts";

async function run() {
  const { values, positionals: [action, target, more] } = parseArgs({
    options: { games: programOptions.games, packs: programOptions.packs }, allowPositionals: true,
  });
  const folder = action === "check" && target ? resolve(target) : undefined;
  const packs = findPacks(values, folder);
  const language = Intl.DateTimeFormat().resolvedOptions().locale;
  if (action === "check" && folder && !more) {
    if (packs.errors.has(folder)) {
      console.error(packs.errors.get(folder));
      process.exitCode = 1;
      return;
    }
    const id = basename(folder);
    const candidate = packs.worlds.get(id);
    const world = candidate?.folder === folder ? candidate : undefined;
    const base = world?.extends && packs.worlds.get(world.extends);
    const used = new Set([...(world?.plugins ?? []), ...(base ? base.plugins : [])]);
    for (const [key, p] of packs.plugins) if (p.external && p.folder !== folder && !used.has(key)) packs.plugins.delete(key);
    const { plugins, texts } = await loadPlugins(packs, values.games);
    for (const entry of packs.plugins.values()) if (entry.folder === folder && entry.problem) throw new Error(`${entry.id}: ${entry.problem}`);
    if (!world) return;
    const kernel = createKernel({ plugins: [storageSqlite(":memory:"), modelDemo(), ...plugins], texts });
    const { problems } = await checkWorld(packs, kernel, id);
    for (const line of problems) console.error(line);
    if (problems.length) process.exitCode = 1;
    return;
  }
  const { path, trusted } = trustFile(values.games);
  if (action === "list" && !target) {
    for (const [folder, error] of packs.errors) console.error(`${folder}: ${error}`);
    for (const p of packs.plugins.values()) {
      if (p.external && !trusted[p.id]) p.problem = "not trusted";
      console.log("plugin", p.id, describe(p, language).title, p.problem ?? (p.external ? "consent recorded, code checked at load" : ""));
    }
    for (const w of packs.worlds.values())
      console.log(w.extends ? `extension of ${w.extends}` : "world", w.id, describe(w, language).title, missing(packs, w.plugins) ?? "");
    for (const { id, title } of packs.themes.values()) console.log("theme", id, pick(title, language) ?? id);
    return;
  }
  if (action === "trust" && target && !more) {
    const p = required(packs.plugins, target);
    if (!p.external) throw new Error(`${target} is built in`);
    const { title, summary } = describe(p, language);
    const { digest } = snapshot(p.folder);
    const texts = readTexts(resolve(import.meta.dirname, "texts"));
    console.log(`${p.id}  ${JSON.stringify(title)}\n${JSON.stringify(summary)}\n${JSON.stringify(p.folder)}`);
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try {
      if (await prompt.question(translate(texts, language, "trust_plugin")! + " ") !== "yes") return;
    } finally {
      prompt.close();
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ ...trusted, [p.id]: digest }, null, 2) + "\n");
    return;
  }
  throw new Error("Usage: node cli/pack.ts list | check <folder> | trust <id>");
}

run().catch((error) => {
  console.error(problem(error));
  process.exitCode = 1;
});
