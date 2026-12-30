import { readFileSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { fail, pick, translate } from "#kernel";
import { readBookFile } from "./book-import.ts";
import { checkPack } from "./check.ts";
import { addTrustedSource, installFromCatalog, installFromGitHub, installFromZip, readTrustedSources, removeInstalledPack, removeTrustedSource, updateInstalledPack } from "./install.ts";
import { ZIP_LIMITS } from "./zip.ts";
import { describe, findPacks, missing, problem, required } from "./packs.ts";
import { snapshot, trustFile, trustHint } from "./plugins.ts";
import { createProviderPluginManager } from "./provider-plugins.ts";
import { packHelp, programOptions, resolveTrustGames } from "./program.ts";
import { readTexts } from "./texts.ts";
import { grantPermission } from "./trust.ts";
import { authorCreateWorld, authorReviseWorld, authorTranslateWorld } from "./world-author.ts";

const help = `Usage: node cli/pack.ts [options] list | check <folder> | trust <id> | install <source> | update <slug> | remove <slug> | sources [add|remove <source>] | create [prompt] | revise <id> <request> | translate <id> <lang>
  list                       List packs without running their code
  check <folder>             Check a pack with fixed answers
  trust <id>                 Allow this version of a plugin to run in the sandbox
  install <source>           Install a Covel pack from a ZIP file, GitHub owner/repo[@ref], or trusted catalog URL
  update <slug>              Update an installed pack (code changes require re-consent)
  remove <slug>              Remove an installed pack and revoke its plugin consent
  sources [add|remove <s>]   List or manage trusted GitHub and catalog sources
  create [prompt]            Create a pure-data world pack by talking and/or from --book
  revise <id> <request>      Revise an existing pure-data world pack
  translate <id> <lang>      Translate an existing pure-data world pack into another language
${packHelp}
  --models <file>            Model configuration file for create/revise/translate
  --gameplay <pack>          Gameplay pack for create (story, tabletop-rpg, visual-novel, chronicle, minimal, ensemble, gm, spectator)
  --id <slug>                Pack folder id for install or create
  --book <file>              Local EPUB, UTF-8 TXT or Markdown book source for create
  --chapters <n>             Maximum chapters to extract from --book (1-60, default: 24)
  --entry <id>               Catalog entry id when installing from a catalog URL
  --subpath <dir>            Subfolder inside an archive to install
  --zip <file>               ZIP file for updating a local pack
  --language <tag>           Content language tag (auto-detected when --book is used)`;

async function run() {
  const { values, positionals: [action, target, more] } = parseArgs({
    options: {
      help: { type: "boolean" },
      games: programOptions.games,
      packs: programOptions.packs,
      models: { type: "string" },
      gameplay: { type: "string" },
      book: { type: "string" },
      chapters: { type: "string" },
      id: { type: "string" },
      entry: { type: "string" },
      subpath: { type: "string" },
      zip: { type: "string" },
      language: { type: "string" },
    },
    allowPositionals: true,
  });
  if (values.help) return console.log(help);
  const stateGames = resolveTrustGames({ games: values.games, models: values.models, packs: values.packs });
  const language = Intl.DateTimeFormat().resolvedOptions().locale;
  if (action === "sources") {
    if (!target) {
      const s = readTrustedSources(stateGames);
      for (const item of s.defaults) console.log("default", item);
      for (const item of s.custom) console.log("custom", item);
      return;
    }
    if (target === "add" && more) { addTrustedSource(stateGames, more); console.log("added", more); return; }
    if (target === "remove" && more) { removeTrustedSource(stateGames, more); console.log("removed", more); return; }
    throw new Error(help);
  }
  const readLocalZip = (file: string) => {
    const full = resolve(file), st = statSync(full);
    if (!st.isFile()) throw fail("invalid_input", "Not a regular file");
    if (st.size > ZIP_LIMITS.maxArchiveBytes) throw fail("pack_too_large", "ZIP archive exceeds maximum size");
    return readFileSync(full);
  };
  if (action === "install" && target && !more) {
    const rec = target.toLowerCase().endsWith(".zip") && !/^https?:\/\//i.test(target)
      ? installFromZip({ zipBytes: readLocalZip(target), packsDir: values.packs, gamesPath: stateGames, slug: values.id, name: basename(target), subpath: values.subpath })
      : values.entry
        ? await installFromCatalog({ catalogUrl: target, entryId: values.entry, packsDir: values.packs, gamesPath: stateGames, slug: values.id })
        : await installFromGitHub({ spec: target, packsDir: values.packs, gamesPath: stateGames, slug: values.id, subpath: values.subpath });
    console.log("installed", rec.slug, rec.kinds.join(","), rec.pluginId ? "(plugin untrusted until consented)" : "");
    return;
  }
  if (action === "update" && target && !more) {
    const rec = await updateInstalledPack({ slug: target, packsDir: values.packs, gamesPath: stateGames, zipBytes: values.zip ? readLocalZip(values.zip) : undefined, subpath: values.subpath });
    console.log("updated", rec.slug, rec.pluginId ? "(re-check plugin consent if code changed)" : "");
    return;
  }
  if (action === "remove" && target && !more) {
    removeInstalledPack({ slug: target, packsDir: values.packs, gamesPath: stateGames });
    console.log("removed", target);
    return;
  }
  if ((action === "create" && (target || values.book) && !more) || ((action === "revise" || action === "translate") && target && more)) {
    const modelsPath = values.models ?? programOptions.models.default;
    const providerPlugins = stateGames !== ":memory:" ? createProviderPluginManager({ gamesPath: stateGames, modelsPath }) : undefined;
    try {
      await providerPlugins?.reload(findPacks(values));
      if (action === "create") {
        if (values.chapters !== undefined && !values.book) throw fail("invalid_input", "--chapters requires --book");
        const maxChapters = values.chapters === undefined ? undefined : /^\d+$/.test(values.chapters) ? Number(values.chapters) : Number.NaN;
        const book = values.book ? await readBookFile(values.book, { language: values.language, maxChapters }) : undefined;
        const out = await authorCreateWorld({
          packsDir: values.packs, modelsPath, gamesFile: stateGames, providerPlugins,
          prompt: target ?? "", book, language: values.language ?? book?.language ?? language, gameplay: values.gameplay, slug: values.id,
        });
        return console.log(`Created ${out.id} (${out.files.length} files): ${out.folder}`);
      }
      if (action === "revise") {
        const out = await authorReviseWorld({
          packsDir: values.packs, modelsPath, gamesFile: stateGames, providerPlugins,
          slug: target!, request: more!, language: values.language ?? language,
        });
        return console.log(`Revised ${out.id} (${out.files.length} files): ${out.folder}`);
      }
      const out = await authorTranslateWorld({
        packsDir: values.packs, modelsPath, gamesFile: stateGames, providerPlugins,
        slug: target!, targetLanguage: more!, sourceLanguage: values.language,
      });
      return console.log(`Translated ${out.id} to ${more} (${out.files.length} files): ${out.folder}`);
    } finally {
      await providerPlugins?.dispose();
    }
  }
  const folder = action === "check" && target ? resolve(target) : undefined;
  const packs = findPacks(values, folder);
  if (action === "check" && folder && !more) {
    if (packs.errors.has(folder)) {
      console.error(packs.errors.get(folder));
      process.exitCode = 1;
      return;
    }
    const { problems } = await checkPack(packs, folder, stateGames);
    for (const line of problems) console.error(line);
    if (problems.length) process.exitCode = 1;
    else console.log(`OK: ${basename(folder)}`);
    return;
  }
  const { trusted } = trustFile(stateGames);
  if (action === "list" && !target) {
    for (const [folder, error] of packs.errors) console.error(`${folder}: ${error}`);
    for (const p of packs.plugins.values()) {
      if (p.external && !trusted[p.id]) p.problem = "not trusted. " + trustHint(p, stateGames);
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
    const { digest } = snapshot(p.folder, p.scope === "host");
    const texts = readTexts(resolve(import.meta.dirname, "texts"));
    console.log(`${p.id}  ${JSON.stringify(title)}\n${JSON.stringify(summary)}\n${JSON.stringify(p.folder)}`);
    if (p.scope === "host") {
      const origins = p.permissions?.http?.map((h) => `${h.methods.join("/")} ${h.origin}`).join(", ") || "-";
      const loopback = p.permissions?.loopback ? `http://localhost:${p.permissions.loopback.ports.join("|")}${p.permissions.loopback.path}` : "-";
      console.log(`Host provider plugin (runs directly in Node.js with full local host access; declared permissions govern Covel-managed APIs only, not an OS sandbox): provider=${p.provider?.id ?? "-"}, baseUrl=${p.provider?.baseUrl ?? "-"}, secrets=${Boolean(p.permissions?.secrets)}, http=[${origins}], loopback=${loopback}`);
    }
    if (p.slot) console.log(translate(texts, language, "trust_slot", { slot: p.slot })!);
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const q = p.scope === "host"
        ? (translate(texts, language, "trust_host_plugin") ?? "This host provider plugin runs in Node outside the sandbox. Type yes to allow this version.")
        : translate(texts, language, "trust_plugin", { names: p.uses.join(", ") || "-" })!;
      if (await prompt.question(q + " ") !== "yes") return;
    } finally {
      prompt.close();
    }
    grantPermission(packs, stateGames, { id: p.id, digest, uses: p.uses, slot: p.slot ?? null, scope: p.scope });
    return;
  }
  throw new Error(help);
}

run().catch((error) => {
  console.error(problem(error));
  process.exitCode = 1;
});
