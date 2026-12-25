import type { Json } from "#kernel";
import {
  APPEARANCE_LIMITS, CUSTOM_PREFIX, validateCustomTheme, validateOverrides,
  type AppearanceOverrides, type CustomTheme,
} from "./appearance.ts";
import { parseVisibleMessages, type VisibleMessages } from "./reading.ts";

export type StoreLike = { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void };
export type SettingsBundle = {
  language?: string; theme?: string; mode?: "dark" | "light"; readingWidth?: "narrow" | "normal" | "wide";
  appearance?: AppearanceOverrides; customThemes?: CustomTheme[]; pluginDefaults?: Record<string, Record<string, Json>>;
  soundEnabled?: boolean; soundVolume?: number; viewMode?: "read" | "stage"; panelClosed?: boolean; developerMode?: boolean;
  streamText?: boolean; updatesOpen?: boolean; visibleMessages?: VisibleMessages;
};
export type SettingsBackup = { savedAt: string; settings: SettingsBundle };

export const BACKUP_KEY = "settingsBackup";
export const MAX_SETTINGS_CHARS = 65_536;
const STR_KEYS = ["language", "theme", "mode", "readingWidth", "viewMode"] as const;
const BOOL_KEYS = ["soundEnabled", "panelClosed", "developerMode", "streamText", "updatesOpen"] as const;
const JSON_KEYS = ["appearance", "customThemes", "pluginDefaults"] as const;
const PREF_KEYS = [...STR_KEYS, ...BOOL_KEYS, ...JSON_KEYS, "soundVolume", "visibleMessages"] as const;

const LANG_RE = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i;
const THEME_RE = /^(?:follow|(?:custom:)?[a-z0-9][a-z0-9-]{0,31})$/;
const PLUGIN_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const REMOTE_RE = /url\s*\(|@import|https?:|data:|javascript:|expression\s*\(/i;
const SECRET_RE = /(?:api[_-]?key|secret|pass(?:word|wd)?|token|cred(?:ential)?|auth|cookie|^keys?$)/i;
const PROTO = new Set(["__proto__", "constructor", "prototype"]);

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const defStore = (): StoreLike | undefined => (typeof localStorage !== "undefined" ? localStorage : undefined);
const readJson = (s: StoreLike | undefined, k: string): unknown => {
  try { const r = s?.getItem(k); return r ? JSON.parse(r) : undefined; } catch { return undefined; }
};

function cleanJson(val: unknown, depth = 0): Json | undefined {
  if (depth > 4) return undefined;
  if (val === null || typeof val === "boolean") return val;
  if (typeof val === "number") return Number.isFinite(val) ? val : undefined;
  if (typeof val === "string") return val.length <= 2000 ? val : undefined;
  if (Array.isArray(val)) return val.slice(0, 64).map((x) => cleanJson(x, depth + 1)).filter((x): x is Json => x !== undefined);
  if (!isObj(val)) return undefined;
  const out: Record<string, Json> = {};
  for (const k of Object.keys(val)) {
    if (PROTO.has(k) || SECRET_RE.test(k)) continue;
    const c = cleanJson(val[k], depth + 1);
    if (c !== undefined) out[k] = c;
  }
  return out;
}

export function validateSettingsBundle(raw: unknown, strict = false): { ok: true; settings: SettingsBundle } | { ok: false; reason: string } {
  if (!isObj(raw)) return { ok: false, reason: "invalid_settings" };
  const out: SettingsBundle = {};
  const strRules: Record<(typeof STR_KEYS)[number], (v: string) => boolean> = {
    language: (v) => v.length <= 24 && LANG_RE.test(v),
    theme: (v) => THEME_RE.test(v),
    mode: (v) => v === "dark" || v === "light",
    readingWidth: (v) => v === "narrow" || v === "normal" || v === "wide",
    viewMode: (v) => v === "read" || v === "stage",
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
    if (strict && REMOTE_RE.test(JSON.stringify(raw.appearance))) return { ok: false, reason: "unsafe_appearance" };
    const checked = validateOverrides(raw.appearance, strict);
    if (!checked.ok) return checked;
    if (Object.keys(checked.value).length > 0) out.appearance = checked.value;
  }
  if (raw.customThemes !== undefined) {
    if (!Array.isArray(raw.customThemes) || raw.customThemes.length > APPEARANCE_LIMITS.maxThemes) { if (strict) return { ok: false, reason: "invalid_custom_themes" }; }
    else {
      if (strict && REMOTE_RE.test(JSON.stringify(raw.customThemes))) return { ok: false, reason: "unsafe_custom_themes" };
      const seen = new Set<string>();
      const themes: CustomTheme[] = [];
      for (const item of raw.customThemes) {
        const checked = validateCustomTheme(item, strict);
        if (!checked.ok) { if (strict) return checked; continue; }
        if (!seen.has(checked.theme.id)) (seen.add(checked.theme.id), themes.push(checked.theme));
      }
      if (themes.length > 0) out.customThemes = themes;
    }
  }
  if (raw.pluginDefaults !== undefined) {
    if (strict && !isObj(raw.pluginDefaults)) return { ok: false, reason: "invalid_plugin_defaults" };
    if (isObj(raw.pluginDefaults)) {
      const defs: Record<string, Record<string, Json>> = {};
      for (const p of Object.keys(raw.pluginDefaults).slice(0, 64)) {
        if (PROTO.has(p) || SECRET_RE.test(p) || !PLUGIN_RE.test(p)) continue;
        const fields = cleanJson(raw.pluginDefaults[p], 1);
        if (isObj(fields) && Object.keys(fields).length > 0) defs[p] = fields as Record<string, Json>;
      }
      if (Object.keys(defs).length > 0) out.pluginDefaults = defs;
    }
  }
  if (out.theme?.startsWith(CUSTOM_PREFIX) && !(out.customThemes ?? []).some((t) => `${CUSTOM_PREFIX}${t.id}` === out.theme)) delete out.theme;
  return { ok: true, settings: out };
}

/** Collects ONLY allowlisted non-secret browser preferences; never reads API keys or credentials. */
export function collectSettings(store: StoreLike | undefined = defStore()): SettingsBundle {
  if (!store) return {};
  const raw: Record<string, unknown> = {};
  for (const k of STR_KEYS) { const v = store.getItem(k); if (v) raw[k] = v; }
  for (const k of BOOL_KEYS) { const v = store.getItem(k); if (v !== null) raw[k] = v === "1"; }
  for (const k of JSON_KEYS) { const v = readJson(store, k); if (v !== undefined) raw[k] = v; }
  const vol = Number(store.getItem("soundVolume")?.trim() || NaN);
  if (Number.isFinite(vol)) raw.soundVolume = vol;
  const vis = parseVisibleMessages(store.getItem("visibleMessages"));
  if (vis !== undefined) raw.visibleMessages = vis;
  const checked = validateSettingsBundle(raw, false);
  return checked.ok ? checked.settings : {};
}

export const exportSettingsJson = (store: StoreLike | undefined = defStore()): string =>
  JSON.stringify({ covelSettings: 1, settings: collectSettings(store) }, null, 2);

export function parseSettingsJson(raw: string): { ok: true; settings: SettingsBundle } | { ok: false; reason: string } {
  if (typeof raw !== "string" || !raw.trim() || raw.length > MAX_SETTINGS_CHARS) return { ok: false, reason: "invalid_size" };
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return { ok: false, reason: "invalid_json" }; }
  if (!isObj(parsed) || parsed.covelSettings !== 1 || !isObj(parsed.settings)) return { ok: false, reason: "invalid_envelope" };
  return validateSettingsBundle(parsed.settings, true);
}

export function applySettings(s: SettingsBundle, store: StoreLike | undefined = defStore()): void {
  if (!store) return;
  const put = (k: string, v: string | undefined) => (v !== undefined ? store.setItem(k, v) : store.removeItem(k));
  for (const k of STR_KEYS) put(k, s[k]);
  for (const k of BOOL_KEYS) put(k, s[k] !== undefined ? (s[k] ? "1" : "0") : undefined);
  put("soundVolume", s.soundVolume !== undefined ? String(s.soundVolume) : undefined);
  put("visibleMessages", s.visibleMessages !== undefined ? String(s.visibleMessages) : undefined);
  put("appearance", s.appearance && Object.keys(s.appearance).length ? JSON.stringify(s.appearance) : undefined);
  put("customThemes", s.customThemes?.length ? JSON.stringify(s.customThemes) : undefined);
  put("pluginDefaults", s.pluginDefaults && Object.keys(s.pluginDefaults).length ? JSON.stringify(s.pluginDefaults) : undefined);
}

export function resetSettings(store: StoreLike | undefined = defStore()): void {
  if (store) for (const k of PREF_KEYS) store.removeItem(k);
}

export function backupSettings(store: StoreLike | undefined = defStore(), now = new Date()): SettingsBackup {
  const backup: SettingsBackup = { savedAt: now.toISOString(), settings: collectSettings(store) };
  store?.setItem(BACKUP_KEY, JSON.stringify({ covelSettings: 1, ...backup }));
  return backup;
}

export function readSettingsBackup(store: StoreLike | undefined = defStore()): SettingsBackup | undefined {
  const raw = readJson(store, BACKUP_KEY);
  if (!isObj(raw) || raw.covelSettings !== 1 || typeof raw.savedAt !== "string") return undefined;
  const checked = validateSettingsBundle(raw.settings, false);
  return checked.ok ? { savedAt: raw.savedAt, settings: checked.settings } : undefined;
}

export function restoreSettingsBackup(store: StoreLike | undefined = defStore()): { ok: true; settings: SettingsBundle } | { ok: false; reason: string } {
  const backup = readSettingsBackup(store);
  if (!backup) return { ok: false, reason: "no_backup" };
  applySettings(backup.settings, store);
  return { ok: true, settings: backup.settings };
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes, idx = 0;
  while (value >= 1024 && idx < units.length - 1) (value /= 1024, idx++);
  return `${idx === 0 ? Math.round(value) : value.toFixed(1)} ${units[idx]}`;
}
