import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fail } from "#kernel";
import { listInstalledPacks, readTrustedSources } from "./install.ts";
import { describeModels, inspectModelsConfig } from "./models.ts";
import { findPacks } from "./packs.ts";
import { programOptions, resolveStorageTarget, resolveTrustGames } from "./program.ts";
import { readCliVersion } from "./session.ts";
import { listDisplayPacks, printJson, writeSanitized } from "./terminal.ts";
import { inspectPermissions } from "./trust.ts";

const ROOT = resolve(import.meta.dirname, "..");
const PLUGIN_ID_RE = /^[a-z0-9-]+\.[a-z0-9-]+$/;
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SKILL_MARKER_RE = /<!--\s*covel-managed-skill\s+version=([^\s>]+)\s*-->/;

type BundledSkillSpec = {
  name: string;
  source: string;
  references: { dest: string; source: string; linkFrom: string }[];
};

const BUNDLED_SKILLS: readonly BundledSkillSpec[] = [
  {
    name: "create-world",
    source: ".claude/skills/create-world/SKILL.md",
    references: [
      { dest: "authors.md", source: "docs/authors.md", linkFrom: "../../../docs/authors.md" },
      { dest: "plugins-reference.md", source: "docs/reference/plugins.md", linkFrom: "../../../docs/reference/plugins.md" },
      { dest: "gameplay.md", source: "docs/start/gameplay.md", linkFrom: "../../../docs/start/gameplay.md" },
    ],
  },
  {
    name: "create-plugin",
    source: ".claude/skills/create-plugin/SKILL.md",
    references: [
      { dest: "plugins.md", source: "docs/plugins.md", linkFrom: "../../../docs/plugins.md" },
      { dest: "plugins-reference.md", source: "docs/reference/plugins.md", linkFrom: "../../../docs/reference/plugins.md" },
    ],
  },
];

function redactDbUrl(url: string): string {
  const parsed = URL.parse(url);
  if (!parsed) return "postgres://<redacted>";
  if (parsed.password) parsed.password = "***";
  return parsed.toString();
}

function resolveHomeDir(homeHint: string | undefined, stateGames: string): string {
  if (homeHint) return resolve(homeHint);
  if (process.env.COVEL_HOME?.trim()) return resolve(process.env.COVEL_HOME.trim());
  return stateGames !== ":memory:" ? dirname(resolve(stateGames)) : join(homedir(), ".covel");
}

function readSyncedSkillVersion(skillsRoot: string, name: string): string | null {
  const file = join(skillsRoot, name, "SKILL.md");
  if (!existsSync(file)) return null;
  try {
    const m = SKILL_MARKER_RE.exec(readFileSync(file, "utf8"));
    return m?.[1] ?? "unmanaged";
  } catch {
    return null;
  }
}

function renderManagedSkill(spec: BundledSkillSpec, version: string): string {
  let body = readFileSync(join(ROOT, spec.source), "utf8");
  for (const ref of spec.references) body = body.replaceAll(ref.linkFrom, `references/${ref.dest}`);
  body = body
    .replaceAll("../../../templates/world/", "`covel init world`")
    .replaceAll("../../../templates/plugin/", "`covel init plugin`")
    .replaceAll("../../../worlds/", "bundled worlds (`mistport`, `lantern-barrow`, `last-train`, `haruka-academy`)");
  const marker = `<!-- covel-managed-skill version=${version} -->`;
  return `${body.trimEnd()}\n\n${marker}\n`;
}

/**
 * Syncs Covel's bundled Agent Skills (`create-world`, `create-plugin`) into `<target>/.agents/skills/`
 * (and optionally `<target>/.claude/skills/`) with self-contained `references/` docs and a version marker
 * so upgrades refresh managed skills cleanly without overwriting custom user-authored skills.
 */
export async function syncAgentSkills(
  targetDir: string,
  opts: { claude?: boolean; only?: readonly string[] } = {},
): Promise<{ version: string; root: string; synced: string[]; skipped: string[]; mirroredClaude?: string }> {
  const version = readCliVersion();
  const base = resolve(targetDir);
  const roots = [join(base, ".agents", "skills"), ...(opts.claude ? [join(base, ".claude", "skills")] : [])];
  const selected = opts.only?.length ? BUNDLED_SKILLS.filter((s) => opts.only!.includes(s.name)) : BUNDLED_SKILLS;
  const synced: string[] = [];
  const skipped = new Set<string>();

  for (const root of roots) {
    for (const spec of selected) {
      const skillDir = join(root, spec.name);
      if (existsSync(skillDir)) {
        const existingVersion = readSyncedSkillVersion(root, spec.name);
        // Never overwrite an unmanaged user directory or custom SKILL.md lacking Covel's marker.
        if (existingVersion === null || existingVersion === "unmanaged") {
          skipped.add(spec.name);
          continue;
        }
      }
      const refDir = join(skillDir, "references");
      await mkdir(refDir, { recursive: true });
      await writeFile(join(skillDir, "SKILL.md"), renderManagedSkill(spec, version), "utf8");
      for (const ref of spec.references) {
        const src = join(ROOT, ref.source);
        if (existsSync(src)) await cp(src, join(refDir, ref.dest));
      }
      if (root === roots[0]) synced.push(spec.name);
    }
  }
  return {
    version,
    root: roots[0]!,
    synced,
    skipped: [...skipped],
    ...(opts.claude ? { mirroredClaude: roots[1] } : {}),
  };
}

export async function cmdConfig(argv: string[], homeHint?: string): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      ...programOptions,
      help: { type: "boolean", short: "h" },
      json: { type: "boolean" },
      demo: { type: "boolean", default: false },
      game: { type: "string", ...(process.env.COVEL_GAME?.trim() ? { default: process.env.COVEL_GAME.trim() } : {}) },
      language: { type: "string", default: process.env.COVEL_LANGUAGE?.trim() || Intl.DateTimeFormat().resolvedOptions().locale },
      display: { type: "string", ...(process.env.COVEL_DISPLAY?.trim() ? { default: process.env.COVEL_DISPLAY.trim() } : {}) },
      safe: { type: "boolean", default: process.env.COVEL_SAFE === "1" || process.env.COVEL_SAFE === "true" },
    },
  });
  if (values.help) {
    console.log(`Usage: covel config [options]
  Inspect active paths, data directory, models status, trusted sources, packs, and Agent Skills version.
  --home <dir> / --games / --packs / --models / --debug / --json`);
    return;
  }

  const version = readCliVersion();
  const storage = resolveStorageTarget(values.games);
  const stateGames = resolveTrustGames({ games: values.games, models: values.models, packs: values.packs });
  const home = resolveHomeDir(homeHint, stateGames);
  const packs = findPacks({ packs: values.packs });
  const inspectedModels = inspectModelsConfig(values.models);
  const modelsView = describeModels(values.models);
  const sources = readTrustedSources(stateGames === ":memory:" ? undefined : stateGames);
  const installed = stateGames !== ":memory:" ? listInstalledPacks(values.packs, stateGames) : [];
  const externalPlugins = inspectPermissions(packs, stateGames === ":memory:" ? undefined : stateGames, values.language);
  const displays = listDisplayPacks(packs, values.packs).map((d) => d.pack.id);
  const skillsRoot = join(home, ".agents", "skills");
  const skills = BUNDLED_SKILLS.map((s) => {
    const installedVersion = readSyncedSkillVersion(skillsRoot, s.name);
    return { name: s.name, installedVersion, upToDate: installedVersion === version };
  });

  const providerSummary = modelsView.providers.map((p) => {
    const rawKey = inspectedModels.config?.providers[p.name]?.key;
    const missingEnv = p.keySource === "none" && rawKey ? rawKey : undefined;
    return { name: p.name, type: p.type, keySource: p.keySource, ...(missingEnv ? { missingEnv } : {}) };
  });
  const missingEnvs = [...new Set(providerSummary.map((p) => p.missingEnv).filter((x): x is string => Boolean(x)))];

  const report = {
    ok: !inspectedModels.error,
    version,
    node: process.version,
    home,
    storage: storage.kind === "postgres"
      ? { kind: "postgres", url: redactDbUrl(storage.url) }
      : { kind: "sqlite", path: resolve(storage.path), exists: existsSync(storage.path) },
    packsDir: { path: resolve(values.packs), exists: existsSync(values.packs) },
    models: {
      path: resolve(values.models),
      configured: inspectedModels.config !== undefined,
      ...(inspectedModels.error ? { error: inspectedModels.error } : {}),
      providers: providerSummary,
      ...(missingEnvs.length > 0 ? { missingEnv: missingEnvs } : {}),
      tasks: modelsView.text,
    },
    debug: values.debug ? resolve(values.debug) : null,
    defaults: {
      game: values.game ?? null,
      language: values.language,
      display: values.display ?? null,
      safe: values.safe,
    },
    trustedSources: sources,
    counts: {
      bundledWorlds: [...packs.worlds.values()].filter((w) => !w.folder.startsWith(resolve(values.packs))).length,
      installedPacks: installed.length,
      externalPlugins: externalPlugins.length,
      trustedPlugins: externalPlugins.filter((p) => p.status === "trusted").length,
      displayPacks: displays.length,
    },
    skills: { dir: skillsRoot, entries: skills },
  };

  if (values.json) {
    printJson(report);
    return;
  }

  writeSanitized(`Covel CLI v${report.version} (Node ${report.node})\n`);
  writeSanitized(`  home:      ${report.home}\n`);
  writeSanitized(
    report.storage.kind === "postgres"
      ? `  games:     ${report.storage.url} (postgres)\n`
      : `  games:     ${report.storage.path} (${report.storage.exists ? "exists" : "not created yet"})\n`,
  );
  writeSanitized(`  packs:     ${report.packsDir.path} (${report.counts.installedPacks} managed, ${report.counts.externalPlugins} external plugins, ${report.counts.trustedPlugins} trusted)\n`);
  const missingEnvNote = missingEnvs.length > 0 ? `; missing env: ${missingEnvs.join(", ")}` : "";
  writeSanitized(`  models:    ${report.models.path} (${report.models.configured ? `${report.models.providers.length} providers` : "demo/unconfigured"}${missingEnvNote}${report.models.error ? `, ERROR: ${report.models.error}` : ""})\n`);
  writeSanitized(`  defaults:  game=${report.defaults.game ?? "(none)"} language=${report.defaults.language} display=${report.defaults.display ?? "builtin"} safe=${report.defaults.safe}\n`);
  if (report.debug) writeSanitized(`  debug:     ${report.debug}\n`);
  writeSanitized(`  sources:   ${report.trustedSources.all.join(", ")}\n`);
  writeSanitized(`  skills:    ${report.skills.dir} (${report.skills.entries.map((s) => `${s.name}:${s.installedVersion ?? "not synced"}`).join(", ")})\n`);
}

export async function cmdInit(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      ...programOptions,
      help: { type: "boolean", short: "h" },
      json: { type: "boolean" },
      demo: { type: "boolean", default: false },
      language: { type: "string" },
      id: { type: "string" },
      "no-skills": { type: "boolean", default: false },
      claude: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });
  const [kind, dirArg] = positionals;
  if (values.help || !kind) {
    console.log(`Usage: covel init <world|plugin> [dir] [options]
  Scaffold a starter world pack or QuickJS sandbox plugin pack with bundled Agent Skills.

  world [dir]      Create a starter world pack (default: ./my-world or ./<id>)
  plugin [dir]     Create a starter QuickJS plugin pack (default: ./my-plugin or ./<id>)

Options:
  --id <id>        World slug (e.g. frost-harbor) or plugin ID (e.g. ann.clock)
  --no-skills      Skip writing .agents/skills/ into the scaffolded folder
  --claude         Also mirror Agent Skills into .claude/skills/
  --json           Emit machine-readable JSON output`);
    return;
  }
  if (kind !== "world" && kind !== "plugin") {
    throw fail("invalid_input", `Expected "world" or "plugin", got "${kind}"`);
  }

  let pluginId: string | undefined;
  let folderName = kind === "world" ? "my-world" : "my-plugin";
  if (values.id) {
    if (kind === "plugin") {
      if (!PLUGIN_ID_RE.test(values.id)) throw fail("invalid_input", `Plugin --id must look like "namespace.name" (got "${values.id}")`);
      pluginId = values.id;
      folderName = values.id.split(".")[1]!;
    } else {
      if (!SLUG_RE.test(values.id)) throw fail("invalid_input", `Invalid world --id "${values.id}"`);
      folderName = values.id;
    }
  }
  const targetDir = resolve(dirArg ?? folderName);
  if (existsSync(targetDir)) {
    const st = lstatSync(targetDir);
    if (!st.isDirectory()) throw fail("conflict", `Target path already exists and is not a directory: ${targetDir}`);
    if (readdirSync(targetDir).length > 0) throw fail("conflict", `Target directory is not empty: ${targetDir}`);
  }

  const templateDir = join(ROOT, "templates", kind);
  if (!existsSync(templateDir)) throw fail("unavailable", `Bundled ${kind} template not found at ${templateDir}`);

  await mkdir(targetDir, { recursive: true });
  await cp(templateDir, targetDir, { recursive: true });

  if (kind === "plugin" && pluginId) {
    for (const rel of ["plugin.json", "index.ts", "world.json"]) {
      const file = join(targetDir, rel);
      if (!existsSync(file)) continue;
      const content = await readFile(file, "utf8");
      await writeFile(file, content.replaceAll("ann.clock", pluginId), "utf8");
    }
  }

  const skills = values["no-skills"] ? null : await syncAgentSkills(targetDir, { claude: values.claude });
  const finalPluginId = kind === "plugin" ? (pluginId ?? "ann.clock") : undefined;
  const nextSteps = kind === "world"
    ? [
        `covel pack check ${JSON.stringify(targetDir)}`,
        `covel play --demo --new --world ${JSON.stringify(targetDir)}`,
      ]
    : [
        `covel plugin trust ${finalPluginId} --packs ${JSON.stringify(dirname(targetDir))}`,
        `covel pack check ${JSON.stringify(targetDir)} --packs ${JSON.stringify(dirname(targetDir))}`,
        `covel play --demo --new --world ${JSON.stringify(targetDir)} --packs ${JSON.stringify(dirname(targetDir))}`,
      ];

  if (values.json) {
    printJson({ ok: true, kind, dir: targetDir, ...(finalPluginId ? { pluginId: finalPluginId } : {}), skills, nextSteps });
    return;
  }
  writeSanitized(`Created ${kind} pack in ${targetDir}${finalPluginId ? ` (plugin: ${finalPluginId})` : ""}\n`);
  if (skills) writeSanitized(`Synced Agent Skills (${skills.synced.join(", ")}, v${skills.version}) -> ${skills.root}\n`);
  writeSanitized("Next steps:\n");
  for (const step of nextSteps) writeSanitized(`  ${step}\n`);
}

export async function cmdSkills(argv: string[], homeHint?: string): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      ...programOptions,
      help: { type: "boolean", short: "h" },
      json: { type: "boolean" },
      demo: { type: "boolean", default: false },
      language: { type: "string" },
      claude: { type: "boolean", default: false },
      quiet: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });
  const [action, targetArg] = positionals;
  if (values.help || !action) {
    console.log(`Usage: covel skills <list|sync|path> [dir] [options]
  Manage Covel's bundled Agent Skills (create-world, create-plugin) in standard .agents/skills/ layout.

  list             List bundled skills and check whether <home>/.agents/skills/ matches this CLI version
  sync [dir]       Install or update skills into [dir]/.agents/skills/ (default: $COVEL_HOME / --home)
  path             Print the managed <home>/.agents/skills path

Options:
  --home <dir>     Target Covel home directory (default: $COVEL_HOME or ~/.covel)
  --claude         Also mirror skills into <dir>/.claude/skills/
  --quiet          Suppress human output on sync (useful in installer hooks)
  --json           Emit machine-readable JSON output`);
    return;
  }

  const version = readCliVersion();
  const stateGames = resolveTrustGames({ games: values.games, models: values.models, packs: values.packs });
  const home = resolveHomeDir(homeHint, stateGames);
  const defaultSkillsRoot = join(home, ".agents", "skills");

  if (action === "path") {
    if (values.json) printJson({ ok: true, path: defaultSkillsRoot });
    else writeSanitized(`${defaultSkillsRoot}\n`);
    return;
  }

  if (action === "list") {
    const entries = BUNDLED_SKILLS.map((s) => {
      const installedVersion = readSyncedSkillVersion(defaultSkillsRoot, s.name);
      return { name: s.name, cliVersion: version, installedVersion, upToDate: installedVersion === version };
    });
    if (values.json) {
      printJson({ ok: true, version, dir: defaultSkillsRoot, skills: entries });
      return;
    }
    writeSanitized(`Bundled Agent Skills (Covel CLI v${version}, dir: ${defaultSkillsRoot}):\n`);
    for (const s of entries) {
      const status = s.upToDate ? "up to date" : s.installedVersion ? `outdated (${s.installedVersion})` : "not synced";
      writeSanitized(`  ${s.name.padEnd(18)} ${status}\n`);
    }
    return;
  }

  if (action === "sync") {
    const target = targetArg ? resolve(targetArg) : home;
    const res = await syncAgentSkills(target, { claude: values.claude });
    if (values.json) {
      printJson({ ok: true, ...res });
      return;
    }
    if (!values.quiet) {
      if (res.synced.length > 0) writeSanitized(`Synced Agent Skills (${res.synced.join(", ")}, v${res.version}) -> ${res.root}\n`);
      if (res.skipped.length > 0) writeSanitized(`Skipped unmanaged existing skills (${res.skipped.join(", ")}) in ${res.root}\n`);
      if (res.mirroredClaude) writeSanitized(`Mirrored for Claude Code -> ${res.mirroredClaude}\n`);
    }
    return;
  }

  throw fail("invalid_input", `Unknown skills action "${action}". Run "covel skills --help".`);
}
