import { basename } from "node:path";
import { parseArgs } from "node:util";
import { fail, toFailure } from "#kernel";
import {
  addTrustedSource,
  commitPreparedPack,
  downloadGitHubPack,
  fetchCatalog,
  installFromCatalog,
  installFromZip,
  parseGitHubSpec,
  readLocalZip,
  readTrustedSources,
  removeInstalledPack,
  removeTrustedSource,
  updateInstalledPack,
  type InstalledPackRecord,
} from "./install.ts";
import { runPack } from "./pack.ts";
import { describe, findPacks } from "./packs.ts";
import { programOptions, resolveTrustGames } from "./program.ts";
import { printJson, writeSanitized } from "./terminal.ts";
import { inspectPermissions, revokePermission } from "./trust.ts";

export const OFFICIAL_PLUGIN_REPO = "covel-ai/covel-plugins";
export const DEFAULT_PLUGIN_CATALOG =
  process.env.COVEL_PLUGIN_CATALOG?.trim() || "https://api.covel.cc/v1/catalog?kind=plugins&status=indexed&limit=50";

const SHORT_NAME_RE = /^(?:covel\.)?([a-z0-9][a-z0-9_-]{0,63})$/i;
const GH_SEG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/;

export type ResolvedPluginSpec =
  | { kind: "zip"; path: string; subpath?: string }
  | { kind: "catalog"; catalogUrl: string; entryId: string }
  | { kind: "github"; spec: string; subpath?: string; fallbackSubpaths: string[]; defaultSlug?: string };

/**
 * Resolves npm-style plugin specs onto Covel's trusted pack installer:
 * - Official shorthand: `atlas`, `covel.atlas`, `openai-codex@v0.1.0` -> `covel-ai/covel-plugins` (`plugins/<name>`)
 * - Repo + plugin name: `owner/repo/name[@ref]` -> `owner/repo[@ref]` (`plugins/<name>`, fallback `<name>`)
 * - Full GitHub spec / URL: `owner/repo[@ref][#subpath]` or `https://github.com/owner/repo...`
 * - Catalog URL (`--entry <id>`) or local `.zip` archive
 */
export function resolvePluginAddSpec(
  raw: string,
  opts: { subpath?: string; entry?: string; catalog?: string } = {},
): ResolvedPluginSpec {
  const trimmed = raw.trim();
  if (!trimmed) throw fail("invalid_input", "Expected a plugin name, owner/repo/plugin, GitHub spec, catalog URL, or .zip file");

  if (!/^https?:\/\//i.test(trimmed) && trimmed.toLowerCase().endsWith(".zip")) {
    return { kind: "zip", path: trimmed, ...(opts.subpath ? { subpath: opts.subpath } : {}) };
  }

  if (/^https?:\/\//i.test(trimmed)) {
    const parsedUrl = URL.parse(trimmed);
    if (parsedUrl && parsedUrl.hostname.toLowerCase() === "github.com") {
      const gh = parseGitHubSpec(trimmed);
      return {
        kind: "github",
        spec: `${gh.owner}/${gh.repo}${gh.ref ? `@${gh.ref}` : ""}`,
        ...(opts.subpath ?? gh.subpath ? { subpath: opts.subpath ?? gh.subpath } : {}),
        fallbackSubpaths: [],
      };
    }
    if (!opts.entry) throw fail("invalid_input", "Installing from a catalog URL requires --entry <id>");
    return { kind: "catalog", catalogUrl: trimmed, entryId: opts.entry };
  }

  // Handle explicit `#subpath` via standard GitHub parser.
  if (trimmed.includes("#")) {
    const gh = parseGitHubSpec(trimmed);
    return {
      kind: "github",
      spec: `${gh.owner}/${gh.repo}${gh.ref ? `@${gh.ref}` : ""}`,
      ...(opts.subpath ?? gh.subpath ? { subpath: opts.subpath ?? gh.subpath } : {}),
      fallbackSubpaths: [],
    };
  }

  // Split optional `@ref` suffix.
  const atIdx = trimmed.indexOf("@");
  const base = atIdx >= 0 ? trimmed.slice(0, atIdx) : trimmed;
  const ref = atIdx >= 0 ? trimmed.slice(atIdx + 1) : undefined;
  const parts = base.split("/").filter(Boolean);

  // Official shorthand: `atlas`, `covel.atlas`, `schedules@v0.1.0`.
  if (parts.length === 1 && !base.includes("/")) {
    const match = SHORT_NAME_RE.exec(parts[0]!);
    if (!match) throw fail("invalid_input", `Invalid plugin name "${parts[0]}"`);
    const name = match[1]!.toLowerCase();
    if (opts.catalog) return { kind: "catalog", catalogUrl: opts.catalog, entryId: opts.entry ?? name };
    const spec = `${OFFICIAL_PLUGIN_REPO}${ref ? `@${ref}` : ""}`;
    return {
      kind: "github",
      spec,
      subpath: opts.subpath ?? `plugins/${name}`,
      fallbackSubpaths: [],
      defaultSlug: name,
    };
  }

  // Standard `owner/repo[@ref]`.
  if (parts.length === 2) {
    const gh = parseGitHubSpec(trimmed);
    return {
      kind: "github",
      spec: `${gh.owner}/${gh.repo}${gh.ref ? `@${gh.ref}` : ""}`,
      ...(opts.subpath ? { subpath: opts.subpath } : {}),
      fallbackSubpaths: [],
    };
  }

  // Repo + plugin name shorthand: `owner/repo/name[@ref]` or `owner/repo/dir/name[@ref]`.
  if (parts.length >= 3) {
    const [owner, repo, ...rest] = parts as [string, string, ...string[]];
    if (!GH_SEG_RE.test(owner) || !GH_SEG_RE.test(repo)) {
      throw fail("invalid_input", `Invalid GitHub owner or repository in "${trimmed}"`);
    }
    const restPath = rest.join("/");
    const spec = `${owner}/${repo}${ref ? `@${ref}` : ""}`;
    parseGitHubSpec(spec); // Validates owner, repo, and ref rules.
    if (opts.subpath) {
      return { kind: "github", spec, subpath: opts.subpath, fallbackSubpaths: [], defaultSlug: rest[rest.length - 1] };
    }
    if (rest.length === 1) {
      const name = rest[0]!;
      const official = owner.toLowerCase() === "covel-ai" && repo.toLowerCase() === "covel-plugins";
      return {
        kind: "github",
        spec,
        subpath: `plugins/${name}`,
        fallbackSubpaths: official ? [] : [name],
        defaultSlug: name,
      };
    }
    return { kind: "github", spec, subpath: restPath, fallbackSubpaths: [], defaultSlug: rest[rest.length - 1] };
  }

  throw fail("invalid_input", `Unsupported plugin spec "${raw}"`);
}

/** Downloads and installs a resolved plugin spec without executing plugin code. */
export async function installPluginSpec(
  resolved: ResolvedPluginSpec,
  opts: { packsDir: string; gamesPath: string; slug?: string; fetch?: typeof fetch },
): Promise<InstalledPackRecord> {
  if (resolved.kind === "zip") {
    return installFromZip({
      zipBytes: readLocalZip(resolved.path),
      packsDir: opts.packsDir,
      gamesPath: opts.gamesPath,
      slug: opts.slug,
      name: basename(resolved.path),
      subpath: resolved.subpath,
    });
  }
  if (resolved.kind === "catalog") {
    return installFromCatalog({
      catalogUrl: resolved.catalogUrl,
      entryId: resolved.entryId,
      packsDir: opts.packsDir,
      gamesPath: opts.gamesPath,
      slug: opts.slug,
      fetch: opts.fetch,
    });
  }
  const slug = opts.slug ?? resolved.defaultSlug;
  const prepared = await downloadGitHubPack({
    spec: resolved.spec,
    gamesPath: opts.gamesPath,
    slug,
    subpath: resolved.subpath,
    fetch: opts.fetch,
  });
  const candidates = [prepared.subpath, ...resolved.fallbackSubpaths];
  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      const attempt = candidate === prepared.subpath
        ? prepared
        : {
            ...prepared,
            subpath: candidate,
            source: prepared.source.kind === "github"
              ? { ...prepared.source, ...(candidate ? { subpath: candidate } : {}) }
              : prepared.source,
          };
      return commitPreparedPack(attempt, { packsDir: opts.packsDir, gamesPath: opts.gamesPath }).record;
    } catch (error) {
      lastError = error;
      const failure = toFailure(error);
      const missingSubpath = failure.code === "not_found"
        || (failure.code === "invalid_input" && /no matching files/i.test(failure.message));
      if (!missingSubpath) throw error;
    }
  }
  throw lastError;
}

const PLUGIN_HELP = `Usage: covel plugin <action> [args] [options]

Actions:
  list [--all]                   List installed external plugins & trust status (--all includes built-ins)
  search [query]                 Search trusted plugin catalog (default: api.covel.cc)
  add <spec>                     Install a plugin (never executes code until explicitly trusted):
                                   atlas | covel.atlas@v0.1.0        (official covel-ai/covel-plugins)
                                   owner/repo/name[@ref]             (repo + plugin name)
                                   owner/repo[@ref][#subpath]        (GitHub repo or subpath)
                                   ./my-plugin.zip                   (local ZIP archive)
  trust <id>                     Review uses/permissions & SHA-256 digest and record consent
  revoke <id>                    Revoke plugin consent without deleting files
  update <slug> [--zip <file>]   Update an installed plugin (code changes require re-consent)
  remove <slug>                  Remove an installed plugin and revoke its consent
  sources [add|remove <source>]  List or manage trusted GitHub/catalog sources (e.g. github:alice/*)

Options:
  --home <dir>                   Target data directory (shares packs/saves with Desktop/Web/Docker)
  --id <slug>                    Override installed folder slug
  --subpath <dir>                Explicit subfolder inside an archive
  --catalog <url>                Catalog URL for search/add
  --entry <id>                   Catalog entry ID when installing from a catalog URL
  --zip <file>                   Local ZIP file when updating a ZIP-installed plugin
  --all                          Include built-in official plugins in list
  --json                         Emit machine-readable JSON output`;

export async function cmdPlugin(argv: string[], homeHint?: string): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      ...programOptions,
      help: { type: "boolean", short: "h" },
      json: { type: "boolean" },
      demo: { type: "boolean", default: false },
      all: { type: "boolean", default: false },
      id: { type: "string" },
      subpath: { type: "string" },
      catalog: { type: "string" },
      entry: { type: "string" },
      zip: { type: "string" },
      language: { type: "string", default: process.env.COVEL_LANGUAGE?.trim() || Intl.DateTimeFormat().resolvedOptions().locale },
    },
    allowPositionals: true,
  });
  const [action, target, more] = positionals;
  if (values.help || !action) {
    console.log(PLUGIN_HELP);
    return;
  }

  const stateGames = resolveTrustGames({ games: values.games, models: values.models, packs: values.packs });

  if (action === "list") {
    const packs = findPacks({ packs: values.packs });
    const external = inspectPermissions(packs, stateGames, values.language);
    const builtin = values.all
      ? [...packs.plugins.values()]
          .filter((p) => !p.external)
          .map((p) => ({ ...describe(p, values.language), scope: p.scope, status: "builtin" as const }))
      : [];
    if (values.json) {
      printJson({ ok: true, packsDir: values.packs, external, ...(values.all ? { builtin } : {}) });
      return;
    }
    if (!external.length && !builtin.length) {
      writeSanitized(`No external plugins installed in ${values.packs}. Use "covel plugin search" or "covel plugin add <name>".\n`);
      return;
    }
    for (const p of external) {
      const scope = p.scope === "host" ? " [host]" : "";
      const note = p.problem ? ` (${p.problem})` : "";
      writeSanitized(`${p.id.padEnd(28)} ${p.status.padEnd(10)} pack=${p.pack}${scope}${note}\n`);
    }
    for (const p of builtin) {
      writeSanitized(`${p.id.padEnd(28)} builtin    ${p.title}\n`);
    }
    return;
  }

  if (action === "search") {
    const catalogUrl = values.catalog ?? DEFAULT_PLUGIN_CATALOG;
    const entries = await fetchCatalog(catalogUrl, stateGames);
    const query = target?.trim().toLowerCase() ?? "";
    const hits = query
      ? entries.filter((e) => `${e.id} ${e.title} ${e.summary}`.toLowerCase().includes(query))
      : entries;
    if (values.json) {
      printJson({ ok: true, catalog: catalogUrl, count: hits.length, entries: hits });
      return;
    }
    if (!hits.length) {
      writeSanitized(query ? `No plugins matching "${query}".\n` : "No plugins found in catalog.\n");
      return;
    }
    for (const e of hits) {
      writeSanitized(`${e.id.padEnd(28)} ${e.title}${e.summary ? ` - ${e.summary}` : ""}\n`);
    }
    return;
  }

  if (action === "add") {
    if (!target) throw fail("invalid_input", "Usage: covel plugin add <name | owner/repo/name[@ref] | zip>");
    const resolved = resolvePluginAddSpec(target, { subpath: values.subpath, entry: values.entry, catalog: values.catalog });
    const rec = await installPluginSpec(resolved, { packsDir: values.packs, gamesPath: stateGames, slug: values.id });
    const homeFlag = homeHint ? ` --home ${JSON.stringify(homeHint)}` : "";
    const nextTrust = rec.pluginId ? `covel${homeFlag} plugin trust ${rec.pluginId}` : undefined;
    if (values.json) {
      printJson({ ok: true, installed: rec, ...(nextTrust ? { nextTrust } : {}) });
      return;
    }
    writeSanitized(`Installed ${rec.slug} (${rec.kinds.join(", ")}) into ${values.packs}\n`);
    if (nextTrust) writeSanitized(`Plugin code is untrusted until reviewed. Run:\n  ${nextTrust}\n`);
    return;
  }

  if (action === "trust") {
    if (!target) throw fail("invalid_input", "Usage: covel plugin trust <plugin-id>");
    await runPack(["trust", target, "--packs", values.packs, "--games", values.games, "--language", values.language]);
    return;
  }

  if (action === "revoke") {
    if (!target) throw fail("invalid_input", "Usage: covel plugin revoke <plugin-id>");
    const packs = findPacks({ packs: values.packs });
    revokePermission(packs, stateGames, target);
    if (values.json) printJson({ ok: true, revoked: target });
    else writeSanitized(`Revoked consent for ${target}\n`);
    return;
  }

  if (action === "update") {
    if (!target) throw fail("invalid_input", "Usage: covel plugin update <slug> [--zip <file>]");
    const rec = await updateInstalledPack({
      slug: target,
      packsDir: values.packs,
      gamesPath: stateGames,
      zipBytes: values.zip ? readLocalZip(values.zip) : undefined,
      subpath: values.subpath,
    });
    if (values.json) printJson({ ok: true, updated: rec });
    else writeSanitized(`Updated ${rec.slug}${rec.pluginId ? ` (re-check consent with: covel plugin trust ${rec.pluginId})` : ""}\n`);
    return;
  }

  if (action === "remove") {
    if (!target) throw fail("invalid_input", "Usage: covel plugin remove <slug>");
    const res = removeInstalledPack({ slug: target, packsDir: values.packs, gamesPath: stateGames });
    if (values.json) printJson({ ok: true, removed: target, revokedPlugins: res.removedPluginIds });
    else writeSanitized(`Removed ${target}${res.removedPluginIds.length ? ` (revoked: ${res.removedPluginIds.join(", ")})` : ""}\n`);
    return;
  }

  if (action === "sources") {
    if (!target) {
      const s = readTrustedSources(stateGames);
      if (values.json) printJson({ ok: true, ...s });
      else {
        for (const item of s.defaults) writeSanitized(`default\t${item}\n`);
        for (const item of s.custom) writeSanitized(`custom\t${item}\n`);
      }
      return;
    }
    if (target === "add" && more) {
      const s = addTrustedSource(stateGames, more);
      if (values.json) printJson({ ok: true, added: more, ...s });
      else writeSanitized(`Added trusted source: ${more}\n`);
      return;
    }
    if (target === "remove" && more) {
      const s = removeTrustedSource(stateGames, more);
      if (values.json) printJson({ ok: true, removed: more, ...s });
      else writeSanitized(`Removed trusted source: ${more}\n`);
      return;
    }
    throw fail("invalid_input", "Usage: covel plugin sources [add|remove <source>]");
  }

  throw fail("invalid_input", `Unknown plugin action "${action}". Run "covel plugin --help".`);
}
