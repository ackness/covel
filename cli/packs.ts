import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { z } from "zod";
import { fail, pick, translate, type Texts } from "#kernel";
import { sanitizeColor, type SchemaNode, type ThemeSettingMeta } from "./shared.ts";
import { pluginProviderProtocols, providerCapabilities, providerUrlSchema } from "./model-shared.ts";

export const worldsFolder = join(import.meta.dirname, "../worlds");
export const themesFolder = join(import.meta.dirname, "../themes");
const pluginsFolder = join(import.meta.dirname, "../plugins");

// Only names, never paths: a world must not be able to read other files of this computer.
const idName = z.string().regex(/^[\w-]+$/);
const themeId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/, "Theme id must be 1-32 lowercase letters, digits, or hyphens").refine((k) => !(k in {}) && k !== "prototype" && k !== "follow", "Reserved theme id");
export const fileName = z.string().regex(/^[\w-]+(\.[\w-]+)*$/);
export const imageName = fileName.regex(/\.(webp|png|jpg)$/);
const localized = z.record(z.string(), z.string());
const nonEmptyLocalized = localized.refine((t) => Object.keys(t).length > 0, "Expected localized text");
const named = z.object({ title: localized.refine((t) => Object.keys(t).length > 0, "Expected a title") });
const alignedStep = (v: number, step: number) => { const q = v / step; return Number.isFinite(q) && Math.abs(q - Math.round(q)) <= 1e-9; };
const settingKey = z.string().regex(/^[a-z][a-zA-Z0-9-]{0,31}$/).refine((k) => !(k in {}) && k !== "prototype", "Reserved setting key");
const enumOption = z.string().regex(/^[a-z0-9-]{1,32}$/);
const safeColor = z.string().refine((v) => sanitizeColor(v) !== undefined, "Expected a safe CSS color").transform((v) => sanitizeColor(v)!);
const settingBase = {
  label: nonEmptyLocalized,
  description: nonEmptyLocalized.optional(),
  cssVar: z.string().regex(/^--theme-[a-z0-9-]{1,40}$/).optional(),
  attr: z.string().regex(/^data-theme-[a-z0-9-]{1,40}$/).optional(),
};
export const themeSettingSpec = z.discriminatedUnion("type", [
  z.strictObject({ ...settingBase, type: z.literal("boolean"), default: z.boolean() }),
  z.strictObject({
    ...settingBase,
    type: z.literal("number"),
    default: z.number().finite(),
    min: z.number().finite(),
    max: z.number().finite(),
    step: z.number().finite().positive().optional(),
    unit: z.enum(["", "px", "rem", "em", "%"]).optional(),
  }),
  z.strictObject({
    ...settingBase,
    type: z.literal("enum"),
    options: z.array(enumOption).min(1).max(32),
    default: enumOption,
    optionLabels: z.record(z.string(), nonEmptyLocalized).optional(),
  }),
  z.strictObject({ ...settingBase, type: z.literal("color"), default: safeColor }),
]).superRefine((spec, ctx) => {
  if ((spec.cssVar !== undefined) === (spec.attr !== undefined)) {
    ctx.addIssue({ code: "custom", message: "Expected exactly one of cssVar or attr" });
  }
  if (spec.type === "number") {
    if (spec.min > spec.max) ctx.addIssue({ code: "custom", path: ["min"], message: "min must not exceed max" });
    if (spec.default < spec.min || spec.default > spec.max) ctx.addIssue({ code: "custom", path: ["default"], message: "default must lie between min and max" });
    if (spec.step !== undefined && !alignedStep(spec.default, spec.step)) ctx.addIssue({ code: "custom", path: ["default"], message: "default must be a multiple of step" });
  }
  if (spec.type === "enum") {
    const seen = new Set(spec.options);
    if (seen.size !== spec.options.length) ctx.addIssue({ code: "custom", path: ["options"], message: "Duplicate option" });
    if (!seen.has(spec.default)) ctx.addIssue({ code: "custom", path: ["default"], message: "default must be one of options" });
    if (spec.optionLabels) {
      for (const opt of Object.keys(spec.optionLabels)) {
        if (!seen.has(opt)) ctx.addIssue({ code: "custom", path: ["optionLabels", opt], message: `Unknown option ${opt}` });
      }
    }
  }
});
export type ThemeSettingSpec = z.output<typeof themeSettingSpec>;
export type ThemeSettingValue = string | number | boolean;
const themeSettingsRecord = z.record(settingKey, themeSettingSpec).superRefine((map, ctx) => {
  const entries = Object.entries(map);
  if (entries.length > 32) ctx.addIssue({ code: "custom", message: "Too many theme settings" });
  const targets = new Set<string>();
  for (const [key, spec] of entries) {
    const target = spec.cssVar ?? spec.attr!;
    if (targets.has(target)) ctx.addIssue({ code: "custom", path: [key], message: `Duplicate target ${target}` });
    targets.add(target);
  }
});
export const themeManifest = named.extend({
  modes: z.array(z.enum(["dark", "light"])).min(1).default(["dark"]),
  settings: themeSettingsRecord.optional(),
});
const worldThemeSettingValue = z.union([
  z.boolean(),
  z.number().finite(),
  z.string().refine((v) => enumOption.safeParse(v).success || sanitizeColor(v) !== undefined, "Expected an enum option or safe CSS color"),
]);
const worldThemeSettings = z.record(settingKey, worldThemeSettingValue).refine((m) => Object.keys(m).length <= 32, "Too many theme settings");
const httpOriginSchema = z.string().refine((raw) => {
  const u = URL.parse(raw);
  if (!u || u.origin !== raw || u.username || u.password || u.search || u.hash) return false;
  if (u.protocol === "https:") return true;
  return u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname.toLowerCase());
}, "Expected an https:// or loopback http:// origin");
const hostHttpPermissionSchema = z.strictObject({
  origin: httpOriginSchema,
  methods: z.array(z.enum(["GET", "POST", "PUT", "DELETE"])).min(1).max(4),
});
export const hostPermissionsSchema = z.strictObject({
  secrets: z.boolean().optional(),
  http: z.array(hostHttpPermissionSchema).max(16).optional(),
  loopback: z.strictObject({
    path: z.string().regex(/^\/[A-Za-z0-9/_-]{1,64}$/, "Loopback path must start with /"),
    ports: z.array(z.int().min(1024).max(65535)).min(1).max(4),
  }).optional(),
});
export const hostProviderSpecSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "Provider id must be lowercase alphanumeric or hyphen"),
  label: nonEmptyLocalized,
  protocol: z.enum(pluginProviderProtocols),
  baseUrl: providerUrlSchema.refine((raw) => {
    const u = URL.parse(raw);
    return Boolean(u && (u.protocol === "https:" || (u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname.toLowerCase()))));
  }, "Provider baseUrl must use https:// or loopback http://"),
  capabilities: z.array(z.enum(providerCapabilities)).min(1).max(8).default(["text"]),
  defaultModels: z.array(z.string().trim().min(1).max(200)).max(32).default([]),
});
const description = named.extend({ summary: localized.default({}) });
export const pluginManifest = description.extend({
  id: z.string().regex(/^[a-z0-9-]+\.[a-z0-9-]+$/), summary: localized,
  scope: z.enum(["game", "host"]).default("game"),
  uses: z.array(z.string().regex(/^[a-z][a-z0-9-]*@\d+$/)).default([]),
  slot: z.enum(["main", "combat"]).optional(),
  permissions: hostPermissionsSchema.optional(),
  provider: hostProviderSpecSchema.optional(),
}).superRefine((m, ctx) => {
  if (m.scope === "host") {
    if (!m.provider) ctx.addIssue({ code: "custom", path: ["provider"], message: "Host plugins must declare a provider" });
    if (m.uses.length > 0) ctx.addIssue({ code: "custom", path: ["uses"], message: "Host provider plugins cannot declare game uses" });
    if (m.slot) ctx.addIssue({ code: "custom", path: ["slot"], message: "Host provider plugins cannot declare a game slot" });
    if (m.provider) {
      const origin = new URL(m.provider.baseUrl).origin;
      const allowed = m.permissions?.http?.some((h) => h.origin === origin && h.methods.includes("POST"));
      if (!allowed) ctx.addIssue({ code: "custom", path: ["permissions", "http"], message: `permissions.http must allow POST to ${origin}` });
    }
  } else {
    if (m.permissions) ctx.addIssue({ code: "custom", path: ["permissions"], message: "Only host plugins may declare host permissions" });
    if (m.provider) ctx.addIssue({ code: "custom", path: ["provider"], message: "Only host plugins may declare a provider" });
  }
});
const world = description.extend({
  extends: idName.optional(),
  cover: imageName.optional(),
  cast: z.array(z.strictObject({ name: localized, image: imageName })).max(8).optional(),
  theme: themeId.optional(),
  style: fileName.regex(/\.css$/).optional(),
  themeSettings: worldThemeSettings.optional(),
  main: z.string().optional(),
  first: z.string().optional(),
  plugins: z.array(z.string()).optional(),
  settings: z.record(z.string(), z.record(z.string(), z.json())).default({}),
}).refine((w) => w.extends || w.main, { path: ["main"], message: "Expected a main plugin or extends" })
  .refine((w) => w.extends || w.plugins, { path: ["plugins"], message: "Expected a list of plugins" })
  .transform((w) => ({ ...w, plugins: w.plugins ?? [] }));

/** Validates world or player themeSettings overrides against a theme's declared setting specs. */
export function validateThemeSettings(
  specs: Record<string, ThemeSettingSpec> | undefined,
  values: Record<string, ThemeSettingValue>,
): { valid: Record<string, ThemeSettingValue>; errors: string[] } {
  const valid: Record<string, ThemeSettingValue> = {};
  const errors: string[] = [];
  for (const [key, value] of Object.entries(values)) {
    const spec = specs && Object.hasOwn(specs, key) ? specs[key] : undefined;
    if (!spec) { errors.push(`themeSettings.${key}: unknown setting`); continue; }
    if (spec.type === "boolean") {
      if (typeof value !== "boolean") errors.push(`themeSettings.${key}: expected boolean`); else valid[key] = value;
    } else if (spec.type === "number") {
      if (typeof value !== "number" || !Number.isFinite(value) || value < spec.min || value > spec.max) errors.push(`themeSettings.${key}: expected number between ${spec.min} and ${spec.max}`);
      else if (spec.step !== undefined && !alignedStep(value, spec.step)) errors.push(`themeSettings.${key}: expected multiple of ${spec.step}`);
      else valid[key] = value;
    } else if (spec.type === "enum") {
      if (typeof value !== "string" || !spec.options.includes(value)) errors.push(`themeSettings.${key}: expected one of ${spec.options.join(", ")}`); else valid[key] = value;
    } else {
      const clean = typeof value === "string" ? sanitizeColor(value) : undefined;
      if (!clean) errors.push(`themeSettings.${key}: expected safe CSS color`); else valid[key] = clean;
    }
  }
  return { valid, errors };
}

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
export type PluginEntry = Entry & Omit<z.infer<typeof pluginManifest>, "scope"> & {
  scope?: "game" | "host"; external: boolean; problem?: string; provides?: string[]; texts?: Texts; settings?: z.ZodObject<z.ZodRawShape>;
};
export type Packs = ReturnType<typeof findPacks>;

/** A combat provider occupies the slot even when its manifest omits it. */
export function pluginSlot(entry?: PluginEntry) {
  return entry?.provides?.includes("combat@1") ? "combat" : entry?.slot;
}

export function describePlugins(packs: Packs, language: string) {
  return [...packs.plugins.values()].filter((p) => !p.problem && p.scope !== "host").map((p) => {
    const texts = p.texts ?? {};
    const keys = Object.keys(texts.en ?? {}).filter((key) => key.startsWith("settings."));
    const labels = Object.fromEntries(keys.map((key) => [key, translate(texts, language, key)!]));
    const playerSettings = playerSettingsSchema(p.settings);
    return { ...describe(p, language), labels, slot: pluginSlot(p), ...(playerSettings ? { playerSettings } : {}) };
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
      if (w) idName.parse(id);
      if (t) themeId.parse(id);
      if (w && worlds.has(id)) throw new Error(`Duplicate world or extension ${id}`);
      if (t && themes.has(id)) throw new Error(`Duplicate theme ${id}`);
      if (w && w.cover) packFile(folder, w.cover);
      if (w) for (const member of w.cast ?? []) packFile(folder, member.image);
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
  const themesRoot = options.themes ?? themesFolder;
  const builtinThemeMeta = join(import.meta.dirname, "themes-meta.json");
  if (!existsSync(themesRoot) && !options.themes && existsSync(builtinThemeMeta)) {
    try {
      const raw = JSON.parse(readFileSync(builtinThemeMeta, "utf8")) as Record<string, unknown>;
      for (const [id, spec] of Object.entries(raw)) {
        themeId.parse(id);
        themes.set(id, { folder: builtinThemeMeta, id, ...themeManifest.parse(spec) });
      }
    } catch (error) {
      errors.set(builtinThemeMeta, problem(error));
    }
  }
  const seen = new Set<string>();
  for (const root of [pluginsFolder, options.worlds ?? worldsFolder, themesRoot, options.packs]) {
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
      continue;
    }
    if (w.themeSettings) {
      const theme = themes.get(w.theme ?? (w.extends ? worlds.get(w.extends)?.theme : undefined) ?? "default");
      if (theme) {
        const checked = validateThemeSettings(theme.settings, w.themeSettings);
        if (checked.errors.length > 0) {
          errors.set(w.folder, checked.errors.join("\n"));
          worlds.delete(id);
        }
      }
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
    if (entry.scope === "host") return `Plugin ${id} is a host provider plugin and cannot be used in a world`;
    if (entry.problem) return `${id}: ${entry.problem}`;
  }
}

/** Localizes declarative theme setting metadata for Web `/start` and Theme Studio preview. */
export function localizeThemeSettings(
  settings: Record<string, ThemeSettingSpec> | undefined,
  language: string,
): Record<string, ThemeSettingMeta> | undefined {
  if (!settings || Object.keys(settings).length === 0) return undefined;
  const textOf = (map: Record<string, string>, fallback: string) => pick(map, language) ?? Object.values(map)[0] ?? fallback;
  return Object.fromEntries(
    Object.entries(settings).map(([key, spec]) => {
      const base = {
        label: textOf(spec.label, key),
        ...(spec.description ? { description: textOf(spec.description, "") } : {}),
        ...(spec.cssVar ? { cssVar: spec.cssVar } : { attr: spec.attr! }),
      };
      if (spec.type === "enum") {
        const optionLabels = spec.optionLabels
          ? Object.fromEntries(Object.entries(spec.optionLabels).map(([opt, labels]) => [opt, textOf(labels, opt)]))
          : undefined;
        return [key, { ...base, type: "enum" as const, options: spec.options, default: spec.default, ...(optionLabels ? { optionLabels } : {}) }];
      }
      if (spec.type === "number") {
        return [key, { ...base, type: "number" as const, default: spec.default, min: spec.min, max: spec.max, ...(spec.step !== undefined ? { step: spec.step } : {}), ...(spec.unit !== undefined ? { unit: spec.unit } : {}) }];
      }
      return [key, { ...base, type: spec.type, default: spec.default } as ThemeSettingMeta];
    }),
  );
}
