import type { Json } from "#kernel";
import type { SchemaNode } from "../messages.ts";
import {
  APPEARANCE_LIMITS, CUSTOM_PREFIX, THEME_SETTINGS_KEY,
  isValidScopeId, isValidThemeRef, listScopedAppearanceKeys, listScopedAppearances, scopedAppearanceKey,
  validateCustomTheme, validateOverrides, validateScopedAppearance, validateThemeSettingsByTheme,
  type AppearanceOverrides, type CustomTheme, type ScopedAppearance, type StorageLike, type ThemeSettingsByTheme,
} from "./appearance.ts";
import { parseVisibleMessages, type VisibleMessages } from "./reading.ts";

export type StoreLike = StorageLike;
export type PluginSchemas = Record<string, SchemaNode>;
export type SettingsBundle = {
  language?: string; theme?: string; mode?: "dark" | "light"; readingWidth?: "narrow" | "normal" | "wide";
  appearance?: AppearanceOverrides; customThemes?: CustomTheme[]; themeSettings?: ThemeSettingsByTheme;
  worldAppearances?: Record<string, ScopedAppearance>; gameAppearances?: Record<string, ScopedAppearance>;
  pluginDefaults?: Record<string, Record<string, Json>>;
  soundEnabled?: boolean; soundVolume?: number; viewMode?: "read" | "stage"; panelClosed?: boolean; developerMode?: boolean;
  streamText?: boolean; updatesOpen?: boolean; visibleMessages?: VisibleMessages;
};
export type SettingsBackup = { savedAt: string; settings: SettingsBundle };
export type StorageResult<T = undefined> = ({ ok: true } & (T extends undefined ? object : T)) | { ok: false; reason: string };

export const BACKUP_KEY = "settingsBackup";
export const MAX_SETTINGS_CHARS = 65_536;
const STR_KEYS = ["language", "theme", "mode", "readingWidth", "viewMode"] as const;
const BOOL_KEYS = ["soundEnabled", "panelClosed", "developerMode", "streamText", "updatesOpen"] as const;
const JSON_KEYS = ["appearance", "customThemes", THEME_SETTINGS_KEY, "pluginDefaults"] as const;
const PREF_KEYS = [...STR_KEYS, ...BOOL_KEYS, ...JSON_KEYS, "soundVolume", "visibleMessages"] as const;

const LANG_RE = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i;
const PLUGIN_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const SENSITIVE_WORDS = new Set([
  "secret", "secrets", "password", "passwd", "passphrase", "token", "tokens",
  "cred", "creds", "credential", "credentials", "auth", "authorization",
  "cookie", "cookies", "key", "keys", "apikey", "accesskey", "privatekey", "bearer",
]);

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const isReserved = (k: string) => k === "prototype" || k in {};
const utf8Bytes = (s: string) => new TextEncoder().encode(s).byteLength;
const isSensitiveKey = (key: string): boolean => key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2").toLowerCase().split(/[^a-z0-9]+/).some((w) => SENSITIVE_WORDS.has(w));
const defStore = (): StoreLike | undefined => (typeof localStorage !== "undefined" ? localStorage : undefined);
const readJson = (s: StoreLike | undefined, k: string): unknown => { try { const r = s?.getItem(k); return r && utf8Bytes(r) <= MAX_SETTINGS_CHARS ? JSON.parse(r) : undefined; } catch { return undefined; } };

export function pluginSchemasOf(plugins: readonly { id: string; playerSettings?: SchemaNode }[]): PluginSchemas {
  const out: PluginSchemas = {};
  for (const p of plugins) if (p.playerSettings?.properties && Object.keys(p.playerSettings.properties).length > 0) out[p.id] = p.playerSettings;
  return out;
}

function checkSchemaValue(s: SchemaNode, val: unknown, depth = 0): { ok: true; value: Json } | { ok: false } {
  if (depth > 8) return { ok: false };
  if (s.anyOf?.length) {
    for (const branch of s.anyOf) {
      const res = checkSchemaValue({ ...s, ...branch, anyOf: undefined }, val, depth + 1);
      if (res.ok) return res;
    }
    return { ok: false };
  }
  if (s.oneOf?.length) {
    let matched: { ok: true; value: Json } | undefined;
    for (const branch of s.oneOf) {
      const res = checkSchemaValue({ ...s, ...branch, oneOf: undefined }, val, depth + 1);
      if (res.ok) {
        if (matched) return { ok: false };
        matched = res;
      }
    }
    return matched ?? { ok: false };
  }
  if (Array.isArray(s.type)) {
    for (const t of s.type) {
      const res = checkSchemaValue({ ...s, type: t }, val, depth + 1);
      if (res.ok) return res;
    }
    return { ok: false };
  }
  const type = typeof s.type === "string" ? s.type : undefined;
  if (s.const !== undefined) return JSON.stringify(val) === JSON.stringify(s.const) ? { ok: true, value: s.const } : { ok: false };
  if (s.enum?.length) return s.enum.some((e) => JSON.stringify(e) === JSON.stringify(val)) ? { ok: true, value: val as Json } : { ok: false };
  if (type === "null") return val === null ? { ok: true, value: null } : { ok: false };
  if (val === null) return { ok: false };
  if (type === "boolean") return typeof val === "boolean" ? { ok: true, value: val } : { ok: false };
  if (type === "number" || type === "integer") {
    if (typeof val !== "number" || !Number.isFinite(val) || (type === "integer" && !Number.isInteger(val))) return { ok: false };
    if ((s.minimum !== undefined && val < s.minimum) || (s.maximum !== undefined && val > s.maximum) || (s.exclusiveMinimum !== undefined && val <= s.exclusiveMinimum) || (s.exclusiveMaximum !== undefined && val >= s.exclusiveMaximum)) return { ok: false };
    if (s.multipleOf !== undefined && s.multipleOf > 0) {
      const q = val / s.multipleOf;
      if (!Number.isFinite(q) || Math.abs(q - Math.round(q)) > 1e-9) return { ok: false };
    }
    return { ok: true, value: val };
  }
  if (type === "string") {
    if (typeof val !== "string" || val.length > 2000 || (s.minLength !== undefined && val.length < s.minLength) || (s.maxLength !== undefined && val.length > s.maxLength)) return { ok: false };
    return { ok: true, value: val };
  }
  if (type === "array" && s.items) {
    const maxItems = s.maxItems !== undefined ? Math.min(64, s.maxItems) : 64;
    if (!Array.isArray(val) || val.length > maxItems || (s.minItems !== undefined && val.length < s.minItems)) return { ok: false };
    const out: Json[] = [];
    for (const item of val) { const c = checkSchemaValue(s.items, item, depth + 1); if (!c.ok) return c; out.push(c.value); }
    return { ok: true, value: out };
  }
  if (type === "object" && (s.properties || isObj(s.additionalProperties)) && isObj(val)) {
    const keys = Object.keys(val);
    if (keys.length > 64) return { ok: false };
    const out: Record<string, Json> = {};
    for (const k of keys) {
      if (isReserved(k) || isSensitiveKey(k)) return { ok: false };
      const prop = s.properties && Object.hasOwn(s.properties, k) ? s.properties[k] : (isObj(s.additionalProperties) ? (s.additionalProperties as SchemaNode) : undefined);
      const c = prop ? checkSchemaValue(prop, val[k], depth + 1) : { ok: false as const };
      if (!c.ok) return c;
      out[k] = c.value;
    }
    return (s.required ?? []).every((req) => Object.hasOwn(out, req)) ? { ok: true, value: out } : { ok: false };
  }
  return { ok: false };
}

/** Validates plugin defaults recursively against installed plugins' player-editable schemas. */
export function sanitizePluginDefaults(raw: unknown, schemas: PluginSchemas | undefined, strict = false): { ok: true; value: Record<string, Record<string, Json>> } | { ok: false; reason: string } {
  if (!isObj(raw)) return strict ? { ok: false, reason: "invalid_plugin_defaults" } : { ok: true, value: {} };
  const pluginIds = Object.keys(raw);
  if (pluginIds.length > 64 && strict) return { ok: false, reason: "invalid_plugin_defaults" };
  const defs: Record<string, Record<string, Json>> = {};
  for (const p of pluginIds.slice(0, 64)) {
    const props = !isReserved(p) && !isSensitiveKey(p) && PLUGIN_RE.test(p) && schemas && Object.hasOwn(schemas, p) ? schemas[p]?.properties : undefined;
    const rawFields = raw[p];
    if (!props || !isObj(rawFields)) { if (strict) return { ok: false, reason: "invalid_plugin_defaults" }; continue; }
    const fieldKeys = Object.keys(rawFields);
    if (fieldKeys.length > 64 && strict) return { ok: false, reason: "invalid_plugin_defaults" };
    const fields: Record<string, Json> = {};
    for (const k of fieldKeys.slice(0, 64)) {
      const checked = !isReserved(k) && !isSensitiveKey(k) && Object.hasOwn(props, k) ? checkSchemaValue(props[k]!, rawFields[k], 1) : { ok: false as const };
      if (checked.ok) fields[k] = checked.value;
      else if (strict) return { ok: false, reason: "invalid_plugin_defaults" };
    }
    if (Object.keys(fields).length > 0) defs[p] = fields;
  }
  return { ok: true, value: defs };
}

function validateSettingsBundle(raw: unknown, strict = false, schemas?: PluginSchemas): { ok: true; settings: SettingsBundle } | { ok: false; reason: string } {
  if (!isObj(raw)) return { ok: false, reason: "invalid_settings" };
  const out: SettingsBundle = {};
  const strRules: Record<(typeof STR_KEYS)[number], (v: string) => boolean> = {
    language: (v) => v.length <= 24 && LANG_RE.test(v), theme: isValidThemeRef,
    mode: (v) => v === "dark" || v === "light", readingWidth: (v) => v === "narrow" || v === "normal" || v === "wide", viewMode: (v) => v === "read" || v === "stage",
  };
  for (const k of STR_KEYS) {
    if (raw[k] === undefined) continue;
    const v = typeof raw[k] === "string" ? raw[k].trim() : "";
    if (v && strRules[k](v)) (out as Record<string, unknown>)[k] = v;
    else if (strict) return { ok: false, reason: `invalid_${k}` };
  }
  for (const k of BOOL_KEYS) {
    if (raw[k] === undefined) continue;
    if (typeof raw[k] === "boolean") out[k] = raw[k];
    else if (strict) return { ok: false, reason: `invalid_${k}` };
  }
  if (raw.soundVolume !== undefined) {
    if (typeof raw.soundVolume === "number" && Number.isFinite(raw.soundVolume) && raw.soundVolume >= 0 && raw.soundVolume <= 1) out.soundVolume = Math.round(raw.soundVolume * 100) / 100;
    else if (strict) return { ok: false, reason: "invalid_volume" };
  }
  if (raw.visibleMessages !== undefined) {
    const limit = raw.visibleMessages === "all" || typeof raw.visibleMessages === "number" ? parseVisibleMessages(raw.visibleMessages) : undefined;
    if (limit !== undefined) out.visibleMessages = limit;
    else if (strict) return { ok: false, reason: "invalid_visible_messages" };
  }
  if (raw.appearance !== undefined) {
    const checked = validateOverrides(raw.appearance, true);
    if (checked.ok && Object.keys(checked.value).length > 0) out.appearance = checked.value;
    else if (!checked.ok && strict) return checked;
  }
  if (raw.customThemes !== undefined) {
    if (!Array.isArray(raw.customThemes) || (strict && raw.customThemes.length > APPEARANCE_LIMITS.maxThemes)) {
      if (strict) return { ok: false, reason: "invalid_custom_themes" };
    } else {
      const seen = new Set<string>(), themes: CustomTheme[] = [];
      for (const item of raw.customThemes) {
        const checked = validateCustomTheme(item, true);
        if (!checked.ok) { if (strict) return checked; continue; }
        if (!seen.has(checked.theme.id)) {
          seen.add(checked.theme.id);
          themes.push(checked.theme);
          if (themes.length >= APPEARANCE_LIMITS.maxThemes) break;
        }
      }
      if (themes.length > 0) out.customThemes = themes;
    }
  }
  if (raw.themeSettings !== undefined) {
    const checked = validateThemeSettingsByTheme(raw.themeSettings, strict);
    if (!checked.ok) { if (strict) return checked; }
    else if (Object.keys(checked.value).length > 0) out.themeSettings = checked.value;
  }
  for (const field of ["worldAppearances", "gameAppearances"] as const) {
    if (raw[field] === undefined) continue;
    if (!isObj(raw[field])) { if (strict) return { ok: false, reason: `invalid_${field}` }; continue; }
    const entries = Object.entries(raw[field] as Record<string, unknown>);
    if (entries.length > APPEARANCE_LIMITS.maxScopes && strict) return { ok: false, reason: `invalid_${field}` };
    const map: Record<string, ScopedAppearance> = {};
    for (const [id, entry] of entries.slice(0, APPEARANCE_LIMITS.maxScopes)) {
      if (!isValidScopeId(id)) { if (strict) return { ok: false, reason: `invalid_${field}` }; continue; }
      const checked = validateScopedAppearance(entry, strict);
      if (!checked.ok) { if (strict) return checked; continue; }
      if (Object.keys(checked.value).length > 0) map[id] = checked.value;
    }
    if (Object.keys(map).length > 0) out[field] = map;
  }
  if (raw.pluginDefaults !== undefined) {
    const checked = sanitizePluginDefaults(raw.pluginDefaults, schemas, strict);
    if (!checked.ok) return checked;
    if (Object.keys(checked.value).length > 0) out.pluginDefaults = checked.value;
  }
  const hasCustom = (id: string) => (out.customThemes ?? []).some((t) => `${CUSTOM_PREFIX}${t.id}` === id);
  if (out.theme?.startsWith(CUSTOM_PREFIX) && !hasCustom(out.theme)) delete out.theme;
  for (const field of ["worldAppearances", "gameAppearances"] as const) {
    const map = out[field];
    if (!map) continue;
    for (const [id, entry] of Object.entries(map)) {
      if (entry.theme?.startsWith(CUSTOM_PREFIX) && !hasCustom(entry.theme)) delete entry.theme;
      if (Object.keys(entry).length === 0) delete map[id];
    }
    if (Object.keys(map).length === 0) delete out[field];
  }
  return { ok: true, settings: out };
}

function collectSnapshot(store: StoreLike | undefined, schemas?: PluginSchemas, strictScopes = true): StorageResult<{ settings: SettingsBundle }> {
  if (!store) return { ok: true, settings: {} };
  if (strictScopes) for (const k of listScopedAppearanceKeys(store)) if ((store.getItem(k)?.length ?? 0) > APPEARANCE_LIMITS.maxJsonChars) return { ok: false, reason: "invalid_size" };
  const cap = strictScopes ? APPEARANCE_LIMITS.maxScopes + 1 : APPEARANCE_LIMITS.maxScopes;
  const worlds = listScopedAppearances("world", store, cap), games = listScopedAppearances("game", store, cap);
  if (strictScopes && (Object.keys(worlds).length > APPEARANCE_LIMITS.maxScopes || Object.keys(games).length > APPEARANCE_LIMITS.maxScopes)) return { ok: false, reason: "too_many_scopes" };
  const raw: Record<string, unknown> = {};
  for (const k of STR_KEYS) { const v = store.getItem(k); if (v) raw[k] = v; }
  for (const k of BOOL_KEYS) { const v = store.getItem(k); if (v === "1" || v === "0") raw[k] = v === "1"; }
  for (const k of JSON_KEYS) {
    const rawStr = store.getItem(k), lim = k === "appearance" || k === THEME_SETTINGS_KEY ? APPEARANCE_LIMITS.maxJsonChars : MAX_SETTINGS_CHARS;
    if (strictScopes && rawStr && (rawStr.length > lim || utf8Bytes(rawStr) > MAX_SETTINGS_CHARS)) return { ok: false, reason: "invalid_size" };
    const v = readJson(store, k); if (v !== undefined) raw[k] = v;
  }
  if (Object.keys(worlds).length > 0) raw.worldAppearances = worlds;
  if (Object.keys(games).length > 0) raw.gameAppearances = games;
  const vol = Number(store.getItem("soundVolume")?.trim() || NaN), vis = parseVisibleMessages(store.getItem("visibleMessages"));
  if (Number.isFinite(vol)) raw.soundVolume = vol;
  if (vis !== undefined) raw.visibleMessages = vis;
  const checked = validateSettingsBundle(raw, false, schemas);
  return { ok: true, settings: checked.ok ? checked.settings : {} };
}

/** Collects ONLY allowlisted non-secret browser preferences; isolates any single corrupt key. */
export const collectSettings = (store: StoreLike | undefined = defStore(), schemas?: PluginSchemas): SettingsBundle => { const snap = collectSnapshot(store, schemas, false); return snap.ok ? snap.settings : {}; };

export function prepareSettingsExport(store: StoreLike | undefined = defStore(), schemas?: PluginSchemas): StorageResult<{ json: string }> {
  const snap = collectSnapshot(store, schemas);
  if (!snap.ok) return snap;
  const env = { covelSettings: 1 as const, settings: snap.settings }, pretty = JSON.stringify(env, null, 2);
  if (utf8Bytes(pretty) <= MAX_SETTINGS_CHARS) return { ok: true, json: pretty };
  const compact = JSON.stringify(env);
  return utf8Bytes(compact) <= MAX_SETTINGS_CHARS ? { ok: true, json: compact } : { ok: false, reason: "invalid_size" };
}

export const exportSettingsJson = (store: StoreLike | undefined = defStore(), schemas?: PluginSchemas): string => { const res = prepareSettingsExport(store, schemas); if (!res.ok) throw new Error(res.reason); return res.json; };

export function parseSettingsJson(raw: string, schemas?: PluginSchemas): { ok: true; settings: SettingsBundle } | { ok: false; reason: string } {
  if (typeof raw !== "string" || !raw.trim() || utf8Bytes(raw) > MAX_SETTINGS_CHARS) return { ok: false, reason: "invalid_size" };
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return { ok: false, reason: "invalid_json" }; }
  if (!isObj(parsed) || parsed.covelSettings !== 1 || !isObj(parsed.settings)) return { ok: false, reason: "invalid_envelope" };
  return validateSettingsBundle(parsed.settings, true, schemas);
}

function writePrefTransaction(store: StoreLike, writes: readonly [string, string | undefined][]): StorageResult {
  const applied: [string, string | null][] = [];
  try {
    for (const [k, v] of writes) {
      const prev = store.getItem(k);
      if (prev === (v ?? null)) continue;
      if (v !== undefined) store.setItem(k, v); else store.removeItem(k);
      applied.push([k, prev]);
    }
    return { ok: true };
  } catch {
    for (let i = applied.length - 1; i >= 0; i--) { const [k, prev] = applied[i]!; try { if (prev !== null) store.setItem(k, prev); else store.removeItem(k); } catch {} }
    return { ok: false, reason: "storage_failed" };
  }
}

export function applySettings(
  s: SettingsBundle,
  store: StoreLike | undefined = defStore(),
  keys?: ReadonlySet<keyof SettingsBundle>,
): StorageResult {
  if (!store) return { ok: true };
  const pick = (k: keyof SettingsBundle) => !keys || keys.has(k);
  const rawCustom = pick("customThemes") ? s.customThemes : readJson(store, "customThemes");
  const customIds = new Set(
    Array.isArray(rawCustom) ? rawCustom.flatMap((x) => (isObj(x) && typeof x.id === "string" ? [`${CUSTOM_PREFIX}${x.id}`] : [])) : [],
  );
  const keepTheme = (ref?: string) => Boolean(ref) && (!ref!.startsWith(CUSTOM_PREFIX) || customIds.has(ref!));
  const cleanScoped = (val: ScopedAppearance): ScopedAppearance =>
    val.theme && !keepTheme(val.theme) ? (({ theme: _, ...rest }) => rest)(val) : val;

  const scopedWrites = new Map<string, string | undefined>();
  const existingScoped = listScopedAppearanceKeys(store);
  for (const [scope, field] of [["world", "worldAppearances"], ["game", "gameAppearances"]] as const) {
    const prefix = scopedAppearanceKey(scope, "");
    if (pick(field)) {
      for (const k of existingScoped) if (k.startsWith(prefix)) scopedWrites.set(k, undefined);
      for (const [id, rawVal] of Object.entries(s[field] ?? {})) {
        const val = cleanScoped(rawVal);
        if (isValidScopeId(id) && Object.keys(val).length > 0) scopedWrites.set(scopedAppearanceKey(scope, id), JSON.stringify(val));
      }
    } else if (pick("customThemes")) {
      for (const k of existingScoped) {
        if (!k.startsWith(prefix)) continue;
        const parsed = readJson(store, k);
        if (isObj(parsed) && typeof parsed.theme === "string" && !keepTheme(parsed.theme)) {
          const { theme: _, ...rest } = parsed;
          scopedWrites.set(k, Object.keys(rest).length > 0 ? JSON.stringify(rest) : undefined);
        }
      }
    }
  }
  const writes: [string, string | undefined][] = [];
  for (const k of STR_KEYS) {
    if (pick(k)) writes.push([k, k === "theme" ? (keepTheme(s.theme) ? s.theme : undefined) : s[k]]);
    else if (k === "theme" && pick("customThemes")) {
      const cur = store.getItem("theme");
      if (cur && !keepTheme(cur)) writes.push(["theme", undefined]);
    }
  }
  for (const k of BOOL_KEYS) if (pick(k)) writes.push([k, s[k] !== undefined ? (s[k] ? "1" : "0") : undefined]);
  if (pick("soundVolume")) writes.push(["soundVolume", s.soundVolume !== undefined ? String(s.soundVolume) : undefined]);
  if (pick("visibleMessages")) writes.push(["visibleMessages", s.visibleMessages !== undefined ? String(s.visibleMessages) : undefined]);
  if (pick("appearance")) writes.push(["appearance", s.appearance && Object.keys(s.appearance).length ? JSON.stringify(s.appearance) : undefined]);
  if (pick("customThemes")) writes.push(["customThemes", s.customThemes?.length ? JSON.stringify(s.customThemes) : undefined]);
  if (pick("themeSettings")) writes.push([THEME_SETTINGS_KEY, s.themeSettings && Object.keys(s.themeSettings).length ? JSON.stringify(s.themeSettings) : undefined]);
  if (pick("pluginDefaults")) writes.push(["pluginDefaults", s.pluginDefaults && Object.keys(s.pluginDefaults).length ? JSON.stringify(s.pluginDefaults) : undefined]);
  writes.push(...scopedWrites.entries());
  if (writes.some(([k, v]) => v && (k === "appearance" || k === THEME_SETTINGS_KEY || scopedWrites.has(k)) && v.length > APPEARANCE_LIMITS.maxJsonChars)) return { ok: false, reason: "invalid_size" };
  return writePrefTransaction(store, writes);
}

export const resetSettings = (store: StoreLike | undefined = defStore()): StorageResult =>
  store ? writePrefTransaction(store, [...PREF_KEYS, ...listScopedAppearanceKeys(store)].map((k) => [k, undefined] as const)) : { ok: true };

export function backupSettings(store: StoreLike | undefined = defStore(), now = new Date(), schemas?: PluginSchemas): StorageResult<{ backup: SettingsBackup }> {
  const snap = collectSnapshot(store, schemas);
  if (!snap.ok) return snap;
  const collected = snap.settings;
  if (store && Object.keys(collected).length === 0 && (PREF_KEYS.some((k) => store.getItem(k) !== null) || listScopedAppearanceKeys(store).length > 0)) return { ok: false, reason: "corrupt_settings" };
  const backup: SettingsBackup = { savedAt: now.toISOString(), settings: collected }, payload = JSON.stringify({ covelSettings: 1, ...backup });
  if (utf8Bytes(payload) > MAX_SETTINGS_CHARS) return { ok: false, reason: "invalid_size" };
  if (store) { const res = writePrefTransaction(store, [[BACKUP_KEY, payload]]); if (!res.ok) return res; }
  return { ok: true, backup };
}

export function readSettingsBackup(store: StoreLike | undefined = defStore(), schemas?: PluginSchemas): SettingsBackup | undefined {
  const raw = readJson(store, BACKUP_KEY);
  if (!isObj(raw) || raw.covelSettings !== 1 || typeof raw.savedAt !== "string") return undefined;
  const checked = validateSettingsBundle(raw.settings, true, schemas);
  return checked.ok ? { savedAt: raw.savedAt, settings: checked.settings } : undefined;
}

export function restoreSettingsBackup(store: StoreLike | undefined = defStore(), schemas?: PluginSchemas): StorageResult<{ settings: SettingsBundle }> {
  const backup = readSettingsBackup(store, schemas);
  if (!backup) return { ok: false, reason: "no_backup" };
  const applied = applySettings(backup.settings, store);
  return applied.ok ? { ok: true, settings: backup.settings } : applied;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes, idx = 0;
  while (value >= 1024 && idx < units.length - 1) (value /= 1024, idx++);
  return `${idx === 0 ? Math.round(value) : value.toFixed(1)} ${units[idx]}`;
}
