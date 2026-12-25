import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { pick, translate } from "#kernel";
import { checkPack } from "./check.ts";
import { importSillyTavern } from "./import-st.ts";
import { describe, findPacks, missing, problem, required } from "./packs.ts";
import { snapshot, trustFile, trustHint } from "./plugins.ts";
import { packHelp, programOptions } from "./program.ts";
import { readTexts } from "./texts.ts";
import { grantPermission } from "./trust.ts";
import { authorCreateWorld, authorReviseWorld, authorTranslateWorld } from "./world-author.ts";

const help = `Usage: node cli/pack.ts [options] list | check <folder> | trust <id> | import-sillytavern <file> | create <prompt> | revise <id> <request> | translate <id> <lang>
  list                       List packs without running their code
  check <folder>             Check a pack with fixed answers
  trust <id>                 Allow this version of a plugin to run in the sandbox
  import-sillytavern <file>  Convert a SillyTavern card/lorebook into a pure-data world pack
  create <prompt>            Create a pure-data world pack by talking
  revise <id> <request>      Revise an existing pure-data world pack
  translate <id> <lang>      Translate an existing pure-data world pack into another language
${packHelp}
  --models <file>            Model configuration file for create/revise/translate
  --gameplay <pack>          Gameplay pack for create (story, tabletop-rpg, visual-novel, chronicle)
  --out <folder>             Target folder for import-sillytavern
  --lorebook <file>          Additional SillyTavern lorebook JSON to merge on import
  --id <slug>                Pack folder id for import-sillytavern or create
  --language <tag>           Content language tag (default: en)`;

async function run() {
  const { values, positionals: [action, target, more] } = parseArgs({
    options: {
      help: { type: "boolean" },
      games: programOptions.games,
      packs: programOptions.packs,
      models: programOptions.models,
      gameplay: { type: "string" },
      out: { type: "string" },
      lorebook: { type: "string" },
      id: { type: "string" },
      language: { type: "string" },
    },
    allowPositionals: true,
  });
  if (values.help) return console.log(help);
  const language = Intl.DateTimeFormat().resolvedOptions().locale;
  if (action === "create" && target && !more) {
    const out = await authorCreateWorld({
      packsDir: values.packs, modelsPath: values.models, gamesFile: values.games,
      prompt: target, language: values.language ?? language, gameplay: values.gameplay, slug: values.id,
    });
    return console.log(`Created ${out.id} (${out.files.length} files): ${out.folder}`);
  }
  if (action === "revise" && target && more) {
    const out = await authorReviseWorld({
      packsDir: values.packs, modelsPath: values.models, gamesFile: values.games,
      slug: target, request: more, language: values.language ?? language,
    });
    return console.log(`Revised ${out.id} (${out.files.length} files): ${out.folder}`);
  }
  if (action === "translate" && target && more) {
    const out = await authorTranslateWorld({
      packsDir: values.packs, modelsPath: values.models, gamesFile: values.games,
      slug: target, targetLanguage: more, sourceLanguage: values.language,
    });
    return console.log(`Translated ${out.id} to ${more} (${out.files.length} files): ${out.folder}`);
  }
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
  const { trusted } = trustFile(values.games);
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
    grantPermission(packs, values.games, { id: p.id, digest, uses: p.uses });
    return;
  }
  throw new Error(help);
}

run().catch((error) => {
  console.error(problem(error));
  process.exitCode = 1;
});
