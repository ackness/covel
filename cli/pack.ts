import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { pick, translate } from "#kernel";
import { checkPack } from "./check.ts";
import { describe, findPacks, missing, problem, required } from "./packs.ts";
import { consent, snapshot, trustFile, trustHint } from "./plugins.ts";
import { packHelp, programOptions } from "./program.ts";
import { readTexts } from "./texts.ts";

const help = `Usage: node cli/pack.ts [options] list | check <folder> | trust <id>
  list              List packs without running their code
  check <folder>    Check a pack with fixed answers
  trust <id>        Allow this version of a plugin to run in the sandbox
${packHelp}`;

async function run() {
  const { values, positionals: [action, target, more] } = parseArgs({
    options: { help: { type: "boolean" }, games: programOptions.games, packs: programOptions.packs }, allowPositionals: true,
  });
  if (values.help) return console.log(help);
  const folder = action === "check" && target ? resolve(target) : undefined;
  const packs = findPacks(values, folder);
  const language = Intl.DateTimeFormat().resolvedOptions().locale;
  if (action === "check" && folder && !more) {
    if (packs.errors.has(folder)) {
      console.error(packs.errors.get(folder));
      process.exitCode = 1;
      return;
    }
    const { problems } = await checkPack(packs, folder, values.games);
    for (const line of problems) console.error(line);
    if (problems.length) process.exitCode = 1;
    return;
  }
  const { path, trusted } = trustFile(values.games);
  if (action === "list" && !target) {
    for (const [folder, error] of packs.errors) console.error(`${folder}: ${error}`);
    for (const p of packs.plugins.values()) {
      if (p.external && !trusted[p.id]) p.problem = "not trusted. " + trustHint(p, values.games);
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
      if (await prompt.question(translate(texts, language, "trust_plugin", { names: p.uses.join(", ") || "-" })! + " ") !== "yes") return;
    } finally {
      prompt.close();
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ ...trusted, [p.id]: consent(digest, p.uses) }, null, 2) + "\n");
    return;
  }
  throw new Error(help);
}

run().catch((error) => {
  console.error(problem(error));
  process.exitCode = 1;
});
