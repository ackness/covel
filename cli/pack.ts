import { existsSync, realpathSync } from "node:fs";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { fail, pick, translate } from "#kernel";
import { readBookFile } from "./book-import.ts";
import { checkPack } from "./check.ts";
import { addTrustedSource, installFromCatalog, installFromGitHub, installFromZip, readLocalZip, readTrustedSources, removeInstalledPack, removeTrustedSource, updateInstalledPack } from "./install.ts";
import { describe, findPacks, missing, missingPluginSources, problem, required } from "./packs.ts";
import { packArgs, packCommand, snapshot, trustFile, trustHint } from "./plugins.ts";
import { createProviderPluginManager } from "./provider-plugins.ts";
import { packHelp, programOptions, resolveTrustGames } from "./program.ts";
import { readTexts } from "./texts.ts";
import { grantPermission } from "./trust.ts";
import { listDisplayPacks, printJson } from "./terminal.ts";
import { authorCreateWorld, authorReviseWorld, authorTranslateWorld } from "./world-author.ts";

const packUsage = () => `Usage: ${packCommand()} [options] list | check <folder> | trust <id> | install <source> | fetch-plugin <world> <id> | update <slug> | remove <slug> | sources [add|remove <source>] | create [prompt] | revise <id> <request> | translate <id> <lang>
  list                       List packs without running their code
  check <folder>             Check a pack with fixed answers
  trust <id>                 Allow this version of a plugin to run in the sandbox
  install <source>           Install a Covel pack from a ZIP file, GitHub owner/repo[@ref], or trusted catalog URL
  fetch-plugin <world> <id>  Confirm and download a missing game plugin listed by a world
  update <slug>              Update an installed pack (code changes require re-consent)
  remove <slug>              Remove an installed pack and revoke its plugin consent
  sources [add|remove <s>]   List or manage trusted GitHub and catalog sources
  create [prompt]            Create a pure-data world pack by talking and/or from --book
  revise <id> <request>      Revise an existing pure-data world pack
  translate <id> <lang>      Translate an existing pure-data world pack into another language
${packHelp}
  --models <file>            Model configuration file for create/revise/translate
  --gameplay <pack>          Gameplay pack for create (story, tabletop-rpg, visual-novel, chronicle, minimal, ensemble, gm, spectator)
  --id <slug>                Pack folder id for install, fetch-plugin or create
  --book <file>              Local EPUB, UTF-8 TXT or Markdown book source for create
  --chapters <n>             Maximum chapters to extract from --book (1-60, default: 24)
  --entry <id>               Catalog entry id when installing from a catalog URL
  --subpath <dir>            Subfolder inside an archive to install
  --zip <file>               ZIP file for updating a local pack
  --language <tag>           Content language tag (auto-detected when --book is used)`;

export async function runPack(argv = process.argv.slice(2)) {
  const stringOption = { type: "string" } as const;
  const { values, positionals: [action, target, more] } = parseArgs({
    args: argv,
    options: {
      help: { type: "boolean", short: "h" },
      json: { type: "boolean", default: false },
      demo: { type: "boolean" },
      safe: { type: "boolean" },
      games: programOptions.games, packs: programOptions.packs,
      models: stringOption, gameplay: stringOption, language: stringOption,
      book: stringOption, chapters: stringOption,
      id: stringOption, entry: stringOption, subpath: stringOption, zip: stringOption,
    },
    allowPositionals: true,
  });
  if (values.help) return console.log(packUsage());
  const stateGames = resolveTrustGames(values);
  const language = values.language?.trim() || process.env.COVEL_LANGUAGE?.trim() || Intl.DateTimeFormat().resolvedOptions().locale;
  const texts = readTexts(resolve(import.meta.dirname, "texts"));
  const locations = { packsDir: values.packs, gamesPath: stateGames };
  const confirm = async (message: string) => {
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try { return await prompt.question(message + " ") === "yes"; }
    finally { prompt.close(); }
  };
  const suggest = (packs: ReturnType<typeof findPacks>, slug: string) => {
    for (const { id, spec, required } of missingPluginSources(packs, slug)) {
      const label = translate(texts, language, required ? "pack_required_plugin" : "pack_optional_plugin", { id });
      console.log(label, spec, "=>", packCommand(), "fetch-plugin", slug, id, packArgs(values.packs, stateGames));
    }
  };
  if (action === "sources") {
    if (!target) {
      const s = readTrustedSources(stateGames);
      if (values.json) return printJson({ ok: true, ...s });
      for (const item of s.defaults) console.log("default", item);
      for (const item of s.custom) console.log("custom", item);
      return;
    }
    if (target === "add" && more) {
      addTrustedSource(stateGames, more);
      if (values.json) return printJson({ ok: true, added: more });
      console.log("added", more);
      return;
    }
    if (target === "remove" && more) {
      removeTrustedSource(stateGames, more);
      if (values.json) return printJson({ ok: true, removed: more });
      console.log("removed", more);
      return;
    }
    throw new Error(packUsage());
  }
  if ((action === "install" || action === "update") && target && !more) {
    const opts = { ...locations, slug: values.id, subpath: values.subpath };
    let rec;
    if (action === "update") rec = await updateInstalledPack({ ...opts, slug: target, zipBytes: values.zip ? readLocalZip(values.zip) : undefined });
    else if (target.toLowerCase().endsWith(".zip") && !/^https?:\/\//i.test(target))
      rec = installFromZip({ ...opts, zipBytes: readLocalZip(target), name: basename(target) });
    else if (values.entry) rec = await installFromCatalog({ ...opts, catalogUrl: target, entryId: values.entry });
    else rec = await installFromGitHub({ ...opts, spec: target });
    console.log(action === "update" ? "updated" : "installed", rec.slug, rec.kinds.join(","), rec.kinds.includes("plugin") ? "(check plugin consent)" : "");
    if (rec.kinds.includes("world") || rec.kinds.includes("extension")) suggest(findPacks(values), rec.slug);
    return;
  }
  if (action === "remove" && target && !more) {
    removeInstalledPack({ ...locations, slug: target });
    console.log("removed", target);
    return;
  }
  if ((action === "create" && (target || values.book) && !more) || ((action === "revise" || action === "translate") && target && more)) {
    if (values.demo) throw fail("not_allowed", `pack ${action} requires a configured model and cannot run under --demo`);
    const modelsPath = values.models ?? programOptions.models.default;
    const providerPlugins = !values.safe && stateGames !== ":memory:" ? createProviderPluginManager({ gamesPath: stateGames, modelsPath }) : undefined;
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
  const rawFolder = action === "check" && target ? resolve(target) : undefined;
  const folder = rawFolder && existsSync(rawFolder) ? realpathSync(rawFolder) : rawFolder;
  const packs = findPacks(values, folder);
  if (action === "check" && folder && !more) {
    const error = packs.errors.get(folder);
    const problems = error !== undefined ? [error] : (await checkPack(packs, folder, stateGames)).problems;
    if (problems.length) process.exitCode = 1;
    if (values.json) return printJson({ ok: !problems.length, folder, problems });
    for (const line of problems) console.error(line);
    if (!problems.length) console.log(`OK: ${basename(folder)}`);
    return;
  }
  if (action === "fetch-plugin" && target && more) {
    const source = missingPluginSources(packs, target).find((p) => p.id === more);
    if (!source) throw fail("not_found", "No missing plugin with this id and source");
    const warning = translate(texts, language, "pack_download_warning", { id: more, source: source.spec });
    if (!await confirm(`${warning} ${translate(texts, language, "cli.pack_download_yes")}`)) return;
    await installFromGitHub({ ...locations, spec: source.spec, slug: values.id, expectedPluginId: more, world: target });
    return console.log(translate(texts, language, "pack_installed_consent", { names: more }));
  }
  if (action === "list" && !target) {
    const { trusted } = trustFile(stateGames);
    const displays = listDisplayPacks(packs, values.packs);
    if (values.json) {
      printJson({
        ok: true,
        plugins: [...packs.plugins.values()].map((p) => ({
          id: p.id,
          title: describe(p, language).title,
          external: p.external,
          pack: p.packFolder && basename(p.packFolder),
          scope: p.scope,
          trusted: !p.external || Boolean(trusted[p.id]),
          ...(p.problem ? { problem: p.problem } : {}),
        })),
        worlds: [...packs.worlds.values()].map((w) => {
          const missingPlugins = missingPluginSources(packs, w.id);
          return {
            id: w.id, title: describe(w, language).title, extends: w.extends, missing: missing(packs, w.plugins),
            ...(missingPlugins.length && { missingPlugins }),
          };
        }),
        themes: [...packs.themes.values()].map(({ id, title }) => ({ id, title: pick(title, language) ?? id })),
        displays: displays.map(({ pack }) => ({ id: pack.id, title: pack.title ?? pack.id })),
        errors: Object.fromEntries(packs.errors),
      });
      return;
    }
    for (const [folder, error] of packs.errors) console.error(`${folder}: ${error}`);
    for (const p of packs.plugins.values()) {
      if (p.external && !trusted[p.id]) p.problem = "not trusted. " + trustHint(p, stateGames);
      console.log("plugin", p.id, describe(p, language).title, p.problem ?? (p.external ? "consent recorded, code checked at load" : ""));
    }
    for (const w of packs.worlds.values()) {
      console.log(w.extends ? `extension of ${w.extends}` : "world", w.id, describe(w, language).title, missing(packs, w.plugins) ?? "");
      suggest(packs, w.id);
    }
    for (const { id, title } of packs.themes.values()) console.log("theme", id, pick(title, language) ?? id);
    for (const { pack } of displays) console.log("display", pack.id, pack.title ?? pack.id);
    return;
  }
  if (action === "trust" && target && !more) {
    const p = required(packs.plugins, target);
    if (!p.external) throw new Error(`${target} is built in`);
    const { title, summary } = describe(p, language);
    const { digest } = snapshot(p.folder, p.scope === "host");
    console.log(`${p.id}  ${JSON.stringify(title)}\n${JSON.stringify(summary)}\n${JSON.stringify(p.folder)}`);
    if (p.scope === "host") {
      const origins = p.permissions?.http?.map((h) => `${h.methods.join("/")} ${h.origin}`).join(", ") || "-";
      const loopback = p.permissions?.loopback ? `http://localhost:${p.permissions.loopback.ports.join("|")}${p.permissions.loopback.path}` : "-";
      console.log(`Host provider plugin (runs directly in Node.js with full local host access; declared permissions govern Covel-managed APIs only, not an OS sandbox): provider=${p.provider?.id ?? "-"}, baseUrl=${p.provider?.baseUrl ?? "-"}, secrets=${Boolean(p.permissions?.secrets)}, http=[${origins}], loopback=${loopback}`);
    }
    if (p.slot) console.log(translate(texts, language, "trust_slot", { slot: p.slot })!);
    let question = translate(texts, language, "trust_plugin_none")!;
    if (p.scope === "host")
      question = translate(texts, language, "trust_host_plugin") ?? "This host provider plugin runs in Node outside the sandbox. Type yes to allow this version.";
    else if (p.uses.length) question = translate(texts, language, "trust_plugin", { names: p.uses.join(", ") })!;
    if (!await confirm(question)) return;
    grantPermission(packs, stateGames, { id: p.id, digest, uses: p.uses, slot: p.slot ?? null, scope: p.scope });
    return;
  }
  throw new Error(packUsage());
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  runPack().catch((error) => {
    console.error(problem(error));
    process.exitCode = 1;
  });
}
