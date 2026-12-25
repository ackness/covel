import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { z } from "zod";
import { fail, pick, translate, type Texts } from "#kernel";
import type { SchemaNode } from "../web/messages.ts";

export const worldsFolder = join(import.meta.dirname, "../worlds");
const themesFolder = join(import.meta.dirname, "../themes");
const pluginsFolder = join(import.meta.dirname, "../plugins");

// Only names, never paths: a world must not be able to read other files of this computer.
const idName = z.string().regex(/^[\w-]+$/);
export const fileName = z.string().regex(/^[\w-]+(\.[\w-]+)*$/);
export const imageName = fileName.regex(/\.(webp|png|jpg)$/);
const localized = z.record(z.string(), z.string());
const named = z.object({ title: localized.refine((t) => Object.keys(t).length > 0, "Expected a title") });
export const themeManifest = named.extend({ modes: z.array(z.enum(["dark", "light"])).min(1).default(["dark"]) });
const description = named.extend({ summary: localized.default({}) });
export const pluginManifest = description.extend({ uses: z.array(z.string().regex(/^[a-z][a-z0-9-]*@\d+$/)).default([]), id: z.string().regex(/^[a-z0-9-]+\.[a-z0-9-]+$/), summary: localized });
const world = description.extend({
  extends: idName.optional(),
  cover: imageName.optional(),
  theme: idName.optional(),
  style: fileName.regex(/\.css$/).optional(),
  main: z.string().optional(),
  first: z.string().optional(),
  plugins: z.array(z.string()).optional(),
  settings: z.record(z.string(), z.record(z.string(), z.json())).default({}),
}).refine((w) => w.extends || w.main, { path: ["main"], message: "Expected a main plugin or extends" })
  .refine((w) => w.extends || w.plugins, { path: ["plugins"], message: "Expected a list of plugins" })
  .transform((w) => ({ ...w, plugins: w.plugins ?? [] }));

export function packFile(folder: string, name: string) {
  const path = join(folder, name);
  if (!lstatSync(folder).isDirectory() || !lstatSync(path).isFile()) throw new Error(`Expected a regular file: ${path}`);
  return path;
}

export function parseJson(text: string, path: string) {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${path}: ${problem(error)}`);
  }
}
export const readJson = (folder: string, name: string) => parseJson(readFileSync(packFile(folder, name), "utf8"), name);
export const readWorld = (folder: string) => world.parse(readJson(folder, "world.json"));
export const readPluginManifest = (folder: string) => pluginManifest.parse(readJson(folder, "plugin.json"));
export const describe = ({ id, title, summary }: z.infer<typeof description> & { id: string }, language: string) => ({
  id,
  title: pick(title, language) ?? Object.values(title)[0] ?? id,
  summary: pick(summary, language) ?? Object.values(summary)[0] ?? "",
});

/** Checks whether a settings field is player-editable, stopping at the outermost explicit declaration. */
export function hasPlayerMeta(field: z.ZodType): boolean {
  for (let at: z.ZodType = field; ; at = (at as z.ZodDefault<z.ZodType>).unwrap()) {
    const meta = at.meta();
    if (meta && Object.hasOwn(meta, "player")) return meta.player === true;
    if (!(at instanceof z.ZodDefault || at instanceof z.ZodOptional)) return false;
  }
}

/** Extracts a JSON Schema containing only `.meta({ player: true })` fields of a plugin's settings. */
export function playerSettingsSchema(schema?: z.ZodObject<z.ZodRawShape>): SchemaNode | undefined {
  if (!schema) return undefined;
  const keys = Object.entries(schema.shape).filter(([, field]) => hasPlayerMeta(field as z.ZodType)).map(([k]) => k);
  if (keys.length === 0) return undefined;
  const raw = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) as SchemaNode;
  const properties = Object.fromEntries(keys.flatMap((k) => (raw.properties && Object.hasOwn(raw.properties, k) ? [[k, raw.properties[k]!]] : [])));
  if (Object.keys(properties).length === 0) return undefined;
  const required = raw.required?.filter((k) => Object.hasOwn(properties, k));
  return { type: "object", properties, ...(required?.length ? { required } : {}) };
}

type Entry = { folder: string; id: string };
type PluginEntry = Entry & z.infer<typeof pluginManifest> & { external: boolean; problem?: string; texts?: Texts; settings?: z.ZodObject<z.ZodRawShape> };
export type Packs = ReturnType<typeof findPacks>;

export function describePlugins(packs: Packs, language: string) {
  return [...packs.plugins.values()].filter((p) => !p.problem).map((p) => {
    const texts = p.texts ?? {};
    const keys = Object.keys(texts.en ?? {}).filter((key) => key.startsWith("settings."));
    const labels = Object.fromEntries(keys.map((key) => [key, translate(texts, language, key)!]));
    const playerSettings = playerSettingsSchema(p.settings);
    return { ...describe(p, language), labels, ...(playerSettings ? { playerSettings } : {}) };
  });
}

export function problem(error: unknown) {
  if (error instanceof z.ZodError) return error.issues.map((issue) => `${issue.path.join(".") || "value"}: ${issue.message}`).join("\n");
  return (error instanceof Error ? error.message : String(error)).replace(/[\r\n]+/g, " ");
}

/** Discovery uses only manifests. In particular, even a trusted plugin stays asleep for 'list'. */
export function findPacks(options: { worlds?: string; themes?: string; packs?: string } = {}, extra?: string) {
  const worlds = new Map<string, Entry & z.infer<typeof world>>();
  const themes = new Map<string, Entry & z.infer<typeof themeManifest>>();
  const plugins = new Map<string, PluginEntry>();
  const errors = new Map<string, string>();
  const hosts = new Set<string>();
  function visit(folder: string, external: boolean) {
    try {
      const has = (name: string) => existsSync(join(folder, name));
      const id = basename(folder);
      const w = has("world.json") && readWorld(folder);
      const t = has("theme.json") && themeManifest.parse(readJson(folder, "theme.json"));
      const p = has("plugin.json") && readPluginManifest(folder);
      if (!w && !t && !p) {
        if (external || folder === extra) throw new Error("Expected world.json, theme.json or plugin.json");
        hosts.add(`official.${id}`);
        return;
      }
      if (w || t) idName.parse(id);
      if (w && worlds.has(id)) throw new Error(`Duplicate world or extension ${id}`);
      if (t && themes.has(id)) throw new Error(`Duplicate theme ${id}`);
      if (w && w.cover) packFile(folder, w.cover);
      if (w && w.style) packFile(folder, w.style);
      if (t) packFile(folder, "theme.css");
      if (p) {
        if (plugins.has(p.id) || hosts.has(p.id)) throw new Error(`Duplicate plugin ${p.id}, also in ${plugins.get(p.id)?.folder ?? pluginsFolder}`);
        packFile(folder, "index.ts");
        plugins.set(p.id, { folder, external, ...p });
      }
      if (t) themes.set(id, { folder, id, ...t });
      if (w) worlds.set(id, { folder, id, ...w });
    } catch (error) {
      errors.set(folder, problem(error));
    }
  }
  const seen = new Set<string>();
  for (const root of [pluginsFolder, options.worlds ?? worldsFolder, options.themes ?? themesFolder, options.packs]) {
    if (!root || !existsSync(root)) continue;
    try {
      for (const dir of readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const folder = resolve(root, dir.name);
        if (dir.isSymbolicLink()) errors.set(folder, "Expected a folder, found a symbolic link");
        if (!dir.isDirectory() || seen.has(folder)) continue;
        seen.add(folder);
        visit(folder, root !== pluginsFolder);
      }
    } catch (error) {
      errors.set(root, problem(error));
    }
  }
  if (extra && !seen.has(extra) && !errors.has(extra)) visit(extra, true);
  for (const [id, w] of worlds) {
    if (w.extends && (!worlds.has(w.extends) || worlds.get(w.extends)?.extends)) {
      errors.set(w.folder, `Unknown base world ${w.extends}`);
      worlds.delete(id);
    }
  }
  return { worlds, themes, plugins, errors };
}

export function required<T>(entries: Map<string, T>, id: string): T {
  const entry = entries.get(id);
  if (!entry) throw fail("not_found", `No pack ${id}`);
  return entry;
}

export function missing(packs: Packs, ids: string[]) {
  for (const id of ids) {
    const entry = packs.plugins.get(id);
    if (!entry) return `Plugin ${id} is not installed`;
    if (entry.problem) return `${id}: ${entry.problem}`;
  }
}
