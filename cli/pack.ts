import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { pick, translate } from "#kernel";
import { checkPack } from "./check.ts";
import { importSillyTavern } from "./import-st.ts";
import { describe, findPacks, missing, problem, required } from "./packs.ts";
import { consent, snapshot, trustFile, trustHint } from "./plugins.ts";
import { packHelp, programOptions } from "./program.ts";
import { readTexts } from "./texts.ts";

const help = `Usage: node cli/pack.ts [options] list | check <folder> | trust <id> | import-sillytavern <file>
  list                       List packs without running their code
  check <folder>             Check a pack with fixed answers
  trust <id>                 Allow this version of a plugin to run in the sandbox
  import-sillytavern <file>  Convert a SillyTavern card/lorebook into a pure-data world pack
${packHelp}
  --out <folder>             Target folder for import-sillytavern
  --lorebook <file>          Additional SillyTavern lorebook JSON to merge on import
  --id <slug>                Pack folder id for import-sillytavern
  --language <tag>           Content language tag for import-sillytavern (default: en)`;

async function run() {
  const { values, positionals: [action, target, more] } = parseArgs({
    options: {
      help: { type: "boolean" },
      games: programOptions.games,
      packs: programOptions.packs,
      out: { type: "string" },
      lorebook: { type: "string" },
      id: { type: "string" },
      language: { type: "string" },
    },
    allowPositionals: true,
  });
  if (values.help) return console.log(help);
  const language = Intl.DateTimeFormat().resolvedOptions().locale;
  if (action === "import-sillytavern" && target && !more) {
    const texts = readTexts(resolve(import.meta.dirname, "texts"));
    const result = importSillyTavern({
      input: target,
      out: values.out,
      packsDir: values.packs,
      lorebook: values.lorebook,
      id: values.id,
      language: values.language,
    });
    console.log(
      translate(texts, language, "imported_pack", {
        names: `"${result.title}" (${result.id}) -> ${result.outDir}`,
        count: result.loreCount,
      })!,
    );
    if (result.unsupported.length > 0) {
      console.log(translate(texts, language, "import_unsupported")!);
      for (const item of result.unsupported) console.log(`- ${item}`);
    } else {
      console.log(translate(texts, language, "import_none_unsupported")!);
    }
    return;
  }
  const folder = action === "check" && target ? resolve(target) : undefined;
  const packs = findPacks(values, folder);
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
