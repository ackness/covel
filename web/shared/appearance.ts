import type { ThemeSettingMeta } from "../messages.ts";

export const DEFAULT_THEME_ID = "default";
export const FONT_PRESETS = ["default", "sans", "serif", "classic", "mono"] as const;
export type FontPreset = (typeof FONT_PRESETS)[number];

export type StorageLike = { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void; readonly length?: number; key?: (index: number) => string | null };
export type ThemeSettingValue = string | number | boolean;
export type ThemeSettingsMap = Record<string, ThemeSettingValue>;
export type ThemeSettingsByTheme = Record<string, ThemeSettingsMap>;
export type AppearanceScope = "global" | "world" | "game";
export type ScopedAppearance = { theme?: string; mode?: "dark" | "light"; overrides?: AppearanceOverrides; themeSettings?: ThemeSettingsByTheme };
export type KnownThemeInfo = { id: string; modes: readonly ("dark" | "light")[]; settings?: Record<string, ThemeSettingMeta> };
export type ThemeResolution<T extends KnownThemeInfo = KnownThemeInfo> = { active: string | undefined; own: string; meta: T | undefined; custom: CustomTheme | undefined; fellBackFrom?: string };

export type AppearanceOverrides = {
  font?: FontPreset;
  fontSize?: number;
  lineHeight?: number;
  spacing?: number;
  ground?: string;
  surface?: string;
  text?: string;
  accent?: string;
};

export type CustomTheme = {
  id: string;
  name: string;
  base: string;
  mode?: "dark" | "light";
  overrides: AppearanceOverrides;
};

export const CUSTOM_PREFIX = "custom:";
export const THEME_SETTINGS_KEY = "themeSettings";
const WORLD_APPEARANCE_PREFIX = "appearanceWorld:";
const GAME_APPEARANCE_PREFIX = "appearanceGame:";
const SAFE_MODE_KEY = "safeMode";
export const APPEARANCE_LIMITS = {
  fontSize: [14, 22] as const,
  lineHeight: [1.4, 2.0] as const,
  spacing: [0.75, 1.5] as const,
  maxThemes: 32,
  maxSettings: 32,
  maxScopes: 64,
  maxJsonChars: 16_384,
};

const APPEARANCE_KEY = "appearance";
const THEMES_KEY = "customThemes";
const FONT_STACKS: Record<Exclude<FontPreset, "default">, string> = {
  sans: '"Geist", "Inter", system-ui, sans-serif',
  serif: '"Newsreader", ui-serif, Georgia, serif',
  classic: '"Fraunces", "Newsreader", Georgia, ui-serif, serif',
  mono: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
};
const OVERRIDE_KEYS = new Set<string>(["font", "fontSize", "lineHeight", "spacing", "ground", "surface", "text", "accent"]);
const TOP_KEYS = new Set<string>(["covelTheme", "id", "name", "base", "mode", "overrides"]);
const APPLIED_VARS = [
  "--story-font", "--story-size", "--story-leading", "--story-gap",
  "--ground", "--page-bg", "--surface", "--text", "--accent", "--accent-bg", "--fill", "--em-color", "--on-accent",
] as const;

const REMOTE_RE = /url\s*\(|@import|https?:|data:|javascript:|expression\s*\(/i;
const DANGEROUS_RE = /url\s*\(|@import|https?:|data:|javascript:|expression\s*\(|[;{}<>\\]|\/\*|\*\/|[\x00-\x1f\x7f]/i;
const HEX_RE = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;
const NUM = "\\d{1,3}(?:\\.\\d+)?";
const ALPHA = "(?:0|1|0?\\.\\d+|\\d{1,3}%)";
const RGB_COMMA = new RegExp(`^rgb\\(\\s*(?:(${NUM})\\s*,\\s*(${NUM})\\s*,\\s*(${NUM})|(${NUM})%\\s*,\\s*(${NUM})%\\s*,\\s*(${NUM})%)\\s*\\)$`, "i");
const RGBA_COMMA = new RegExp(`^rgba\\(\\s*(?:(${NUM})\\s*,\\s*(${NUM})\\s*,\\s*(${NUM})|(${NUM})%\\s*,\\s*(${NUM})%\\s*,\\s*(${NUM})%)\\s*,\\s*(${ALPHA})\\s*\\)$`, "i");
const RGB_SPACE = new RegExp(`^rgb\\(\\s*(?:(${NUM})\\s+(${NUM})\\s+(${NUM})|(${NUM})%\\s+(${NUM})%\\s+(${NUM})%)(?:\\s*\\/\\s*(${ALPHA}))?\\s*\\)$`, "i");
const HSL_COMMA = new RegExp(`^hsl\\(\\s*(${NUM})(?:deg)?\\s*,\\s*(${NUM})%\\s*,\\s*(${NUM})%\\s*\\)$`, "i");
const HSLA_COMMA = new RegExp(`^hsla\\(\\s*(${NUM})(?:deg)?\\s*,\\s*(${NUM})%\\s*,\\s*(${NUM})%\\s*,\\s*(${ALPHA})\\s*\\)$`, "i");
const HSL_SPACE = new RegExp(`^hsl\\(\\s*(${NUM})(?:deg)?\\s+(${NUM})%\\s+(${NUM})%(?:\\s*\\/\\s*(${ALPHA}))?\\s*\\)$`, "i");
export const THEME_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const SETTING_KEY_RE = /^[a-z][a-zA-Z0-9-]{0,31}$/;
const THEME_VAR_RE = /^--theme-[a-z0-9-]{1,40}$/;
const THEME_ATTR_RE = /^data-theme-[a-z0-9-]{1,40}$/;
const ENUM_OPT_RE = /^[a-z0-9-]{1,32}$/;
const SCOPE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/;
const SCOPED_KEYS = new Set(["theme", "mode", "overrides", "themeSettings"]);
const ALLOWED_UNITS = new Set(["", "px", "rem", "em", "%"]);

type Rgba = [number, number, number, number];
const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const hasOwn = (obj: object, key: string) => Object.prototype.hasOwnProperty.call(obj, key);
const isReservedKey = (k: string) => k === "prototype" || k in {};
export const isValidThemeId = (id: string): boolean => id !== "follow" && THEME_ID_RE.test(id) && !isReservedKey(id);
export const isValidThemeRef = (ref: string): boolean => ref === "follow" || isValidThemeId(ref.startsWith(CUSTOM_PREFIX) ? ref.slice(CUSTOM_PREFIX.length) : ref);
export const isAlignedStep = (v: number, step: number): boolean => { const q = v / step; return Number.isFinite(q) && Math.abs(q - Math.round(q)) <= 1e-9; };
const inRange = (s: string | undefined, max: number) => s !== undefined && Number(s) <= max;
const validAlpha = (a: string | undefined) => a === undefined || (a.endsWith("%") ? Number(a.slice(0, -1)) <= 100 : Number(a) <= 1);
const parseAlpha = (a: string | undefined) => a === undefined ? 1 : Math.max(0, Math.min(1, a.endsWith("%") ? Number(a.slice(0, -1)) / 100 : Number(a)));
const clamp01 = (n: number) => Math.max(0, Math.min(1, n));

function validFuncColor(trimmed: string): boolean {
  const rgb = RGB_COMMA.exec(trimmed) ?? RGB_SPACE.exec(trimmed);
  if (rgb) return (rgb[1] ? inRange(rgb[1], 255) && inRange(rgb[2], 255) && inRange(rgb[3], 255) : inRange(rgb[4], 100) && inRange(rgb[5], 100) && inRange(rgb[6], 100)) && validAlpha(rgb[7]);
  const hsl = HSL_COMMA.exec(trimmed) ?? HSL_SPACE.exec(trimmed);
  return Boolean(hsl && inRange(hsl[1], 360) && inRange(hsl[2], 100) && inRange(hsl[3], 100) && validAlpha(hsl[4]));
}

export const hasDangerousCss = (value: string): boolean => DANGEROUS_RE.test(value);

/** Accepts strictly safe hex (#rgb/#rrggbb) or numeric rgb()/hsl() colors, rejecting URLs or CSS syntax. */
export function sanitizeColor(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 48 || hasDangerousCss(trimmed)) return undefined;
  const hex = HEX_RE.exec(trimmed);
  if (hex) {
    const d = hex[1]!.toLowerCase();
    return d.length === 3 ? `#${d[0]}${d[0]}${d[1]}${d[1]}${d[2]}${d[2]}` : `#${d}`;
  }
  return validFuncColor(trimmed) ? trimmed.toLowerCase() : undefined;
}

function parseColorRgba(raw: string | undefined): Rgba | undefined {
  if (!raw) return undefined;
  const color = raw.trim().toLowerCase();
  const hex = HEX_RE.exec(color);
  if (hex) {
    const d = hex[1]!;
    const full = d.length === 3 ? `${d[0]}${d[0]}${d[1]}${d[1]}${d[2]}${d[2]}` : d;
    return [Number.parseInt(full.slice(0, 2), 16) / 255, Number.parseInt(full.slice(2, 4), 16) / 255, Number.parseInt(full.slice(4, 6), 16) / 255, 1];
  }
  const rgb = RGB_COMMA.exec(color) ?? RGB_SPACE.exec(color) ?? RGBA_COMMA.exec(color);
  if (rgb) {
    const valid = (rgb[1] ? inRange(rgb[1], 255) && inRange(rgb[2], 255) && inRange(rgb[3], 255) : inRange(rgb[4], 100) && inRange(rgb[5], 100) && inRange(rgb[6], 100)) && validAlpha(rgb[7]);
    if (!valid) return undefined;
    return rgb[1]
      ? [clamp01(Number(rgb[1]) / 255), clamp01(Number(rgb[2]) / 255), clamp01(Number(rgb[3]) / 255), parseAlpha(rgb[7])]
      : [clamp01(Number(rgb[4]) / 100), clamp01(Number(rgb[5]) / 100), clamp01(Number(rgb[6]) / 100), parseAlpha(rgb[7])];
  }
  const hsl = HSL_COMMA.exec(color) ?? HSL_SPACE.exec(color) ?? HSLA_COMMA.exec(color);
  if (hsl && inRange(hsl[1], 360) && inRange(hsl[2], 100) && inRange(hsl[3], 100) && validAlpha(hsl[4])) {
    const h = (Number(hsl[1]) % 360) / 60, s = Number(hsl[2]) / 100, l = Number(hsl[3]) / 100;
    const c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs((h % 2) - 1)), m = l - c / 2;
    const [r, g, b] = h < 1 ? [c, x, 0] : h < 2 ? [x, c, 0] : h < 3 ? [0, c, x] : h < 4 ? [0, x, c] : h < 5 ? [x, 0, c] : [c, 0, x];
    return [clamp01(r + m), clamp01(g + m), clamp01(b + m), parseAlpha(hsl[4])];
  }
  return undefined;
}

function compositeOver(fg: Rgba, bg: Rgba): Rgba {
  if (fg[3] >= 1) return fg;
  const outA = fg[3] + bg[3] * (1 - fg[3]);
  if (outA <= 0) return [0, 0, 0, 0];
  return [
    (fg[0] * fg[3] + bg[0] * bg[3] * (1 - fg[3])) / outA,
    (fg[1] * fg[3] + bg[1] * bg[3] * (1 - fg[3])) / outA,
    (fg[2] * fg[3] + bg[2] * bg[3] * (1 - fg[3])) / outA,
    outA,
  ];
}

function luminance(rgb: Rgba): number {
  const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
}

const ratioFromLums = (l1: number, l2: number) => (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);

/** Converts any safe hex, rgb/rgba, or hsl/hsla color into #rrggbb for <input type="color">, compositing alpha over backdrop when provided. */
export function colorToHex(color: string | undefined, fallback: string, backdrop?: string): string {
  const parsed = parseColorRgba(color);
  if (!parsed) return fallback;
  const bg = parsed[3] < 1 ? parseColorRgba(backdrop) : undefined;
  const resolved = bg ? compositeOver(parsed, bg) : parsed;
  const hex = (v: number) => Math.round(clamp01(v) * 255).toString(16).padStart(2, "0");
  return `#${hex(resolved[0])}${hex(resolved[1])}${hex(resolved[2])}`;
}

const LUM_WHITE = 1;
const LUM_DARK_INK = luminance([0x11 / 255, 0x13 / 255, 0x18 / 255, 1]);

function contrastOnColor(color: string, backdrop?: string): string | undefined {
  const parsed = parseColorRgba(color);
  if (!parsed) return undefined;
  const bg = parsed[3] < 1 ? parseColorRgba(backdrop) : undefined;
  const lum = luminance(bg ? compositeOver(parsed, bg) : parsed);
  const vsWhite = ratioFromLums(lum, LUM_WHITE);
  const vsInk = ratioFromLums(lum, LUM_DARK_INK);
  if (vsInk >= 4.5 && vsInk >= vsWhite) return "#111318";
  const vsBlack = ratioFromLums(lum, 0);
  return vsWhite >= vsBlack ? "#ffffff" : "#000000";
}

/** Computes the WCAG 2.2 contrast ratio between background and foreground (compositing alpha over the background/backdrop; returns 1 if unparseable). */
export function contrastRatio(background: string, foreground: string, backdrop?: string): number {
  let bg = parseColorRgba(background);
  const fg = parseColorRgba(foreground);
  if (!bg || !fg) return 1;
  if (bg[3] < 1) {
    const base = parseColorRgba(backdrop);
    if (base) bg = compositeOver(bg, base);
  }
  const effectiveFg = fg[3] < 1 ? compositeOver(fg, bg) : fg;
  return ratioFromLums(luminance(bg), luminance(effectiveFg));
}

function checkRange(raw: unknown, [min, max]: readonly [number, number], step: number): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < min || raw > max) return undefined;
  return Number((Math.round(raw / step) * step).toFixed(2));
}

export function validateOverrides(raw: unknown, strict = false): { ok: true; value: AppearanceOverrides } | { ok: false; reason: string } {
  if (!isRecord(raw)) return { ok: false, reason: "invalid_overrides" };
  const out: AppearanceOverrides = {};
  for (const key of Object.keys(raw)) {
    if (!OVERRIDE_KEYS.has(key)) {
      if (strict) return { ok: false, reason: `unsupported_field:${key}` };
      continue;
    }
    const val = raw[key];
    if (val === undefined || val === null || val === "") continue;
    if (key === "font") {
      if (typeof val === "string" && (FONT_PRESETS as readonly string[]).includes(val)) out.font = val as FontPreset;
      else if (strict) return { ok: false, reason: "invalid_font" };
    } else if (key === "fontSize" || key === "lineHeight" || key === "spacing") {
      const num = checkRange(val, APPEARANCE_LIMITS[key], key === "fontSize" ? 0.5 : 0.05);
      if (num !== undefined) out[key] = num;
      else if (strict) return { ok: false, reason: `invalid_${key}` };
    } else {
      const color = sanitizeColor(val);
      if (color) out[key as "ground" | "surface" | "text" | "accent"] = color;
      else if (strict) return { ok: false, reason: `invalid_color:${key}` };
    }
  }
  return { ok: true, value: out };
}

export function slugThemeId(name: string, existing: Iterable<string> = []): string {
  const taken = new Set(existing), raw = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24);
  const base = isValidThemeId(raw) ? raw : "theme";
  let id = base;
  for (let n = 2; taken.has(id) || !isValidThemeId(id); n++) id = `${base.slice(0, 20)}-${n}`;
  return id;
}

export function validateCustomTheme(raw: unknown, strict = false): { ok: true; theme: CustomTheme } | { ok: false; reason: string } {
  if (!isRecord(raw)) return { ok: false, reason: "invalid_theme" };
  for (const key of Object.keys(raw)) if (!TOP_KEYS.has(key) && strict) return { ok: false, reason: `unsupported_field:${key}` };
  if (hasOwn(raw, "covelTheme") && raw.covelTheme !== 1) return { ok: false, reason: "unsupported_version" };
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name || name.length > 40 || hasDangerousCss(name)) return { ok: false, reason: "invalid_name" };
  const base = typeof raw.base === "string" && isValidThemeId(raw.base) ? raw.base : raw.base === undefined ? DEFAULT_THEME_ID : "";
  if (!base) return { ok: false, reason: "invalid_base" };
  const mode = raw.mode === undefined ? undefined : raw.mode === "dark" || raw.mode === "light" ? raw.mode : "bad";
  if (mode === "bad") return { ok: false, reason: "invalid_mode" };
  const parsed = validateOverrides(raw.overrides ?? {}, strict);
  if (!parsed.ok) return parsed;
  const rawId = typeof raw.id === "string" ? raw.id.trim().toLowerCase() : "";
  return { ok: true, theme: { id: rawId && isValidThemeId(rawId) ? rawId : slugThemeId(name), name, base, ...(mode ? { mode } : {}), overrides: parsed.value } };
}

export function importCustomThemeJson(raw: string, existingIds: Iterable<string> = []): { ok: true; theme: CustomTheme } | { ok: false; reason: string } {
  if (typeof raw !== "string" || !raw.trim() || raw.length > APPEARANCE_LIMITS.maxJsonChars) return { ok: false, reason: "invalid_size" };
  if (REMOTE_RE.test(raw)) return { ok: false, reason: "unsafe_content" };
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return { ok: false, reason: "invalid_json" }; }
  const checked = validateCustomTheme(parsed, true);
  if (!checked.ok) return checked;
  return { ok: true, theme: { ...checked.theme, id: slugThemeId(checked.theme.id || checked.theme.name, existingIds) } };
}

export function exportCustomThemeJson(theme: CustomTheme): string {
  return JSON.stringify({ covelTheme: 1, name: theme.name, base: theme.base, ...(theme.mode ? { mode: theme.mode } : {}), overrides: theme.overrides }, null, 2);
}

/** Maps validated overrides strictly to safe CSS custom properties without raw CSS injection. */
export function appearanceCssVars(overrides: AppearanceOverrides, backdrop?: string): Record<string, string> {
  const vars: Record<string, string> = {};
  if (overrides.font && overrides.font !== "default") vars["--story-font"] = FONT_STACKS[overrides.font];
  if (overrides.fontSize !== undefined) vars["--story-size"] = `${overrides.fontSize}px`;
  if (overrides.lineHeight !== undefined) vars["--story-leading"] = String(overrides.lineHeight);
  if (overrides.spacing !== undefined) vars["--story-gap"] = String(overrides.spacing);
  const [ground, surface, text, accent] = [overrides.ground, overrides.surface, overrides.text, overrides.accent].map(sanitizeColor);
  if (ground) (vars["--ground"] = ground, vars["--page-bg"] = ground);
  if (surface) vars["--surface"] = surface;
  if (text) vars["--text"] = text;
  if (accent) {
    vars["--accent"] = vars["--accent-bg"] = vars["--fill"] = vars["--em-color"] = accent;
    const baseBg = ground ?? backdrop;
    const accentBg = surface ? colorToHex(surface, baseBg ?? "", baseBg) || surface : baseBg;
    const onAccent = contrastOnColor(accent, accentBg);
    if (onAccent) vars["--on-accent"] = onAccent;
  }
  return vars;
}

type StyleTarget = { style: { setProperty(name: string, value: string): void; removeProperty(name: string): string } };

export function applyAppearanceToElement(target: StyleTarget, overrides: AppearanceOverrides): void {
  let backdrop: string | undefined;
  if (typeof Element !== "undefined" && target instanceof Element && typeof getComputedStyle === "function") {
    const cs = getComputedStyle(target);
    backdrop = cs.getPropertyValue("--surface").trim() || cs.getPropertyValue("--ground").trim() || undefined;
  }
  const vars = appearanceCssVars(overrides, backdrop);
  for (const prop of APPLIED_VARS) {
    if (hasOwn(vars, prop)) target.style.setProperty(prop, vars[prop]!);
    else target.style.removeProperty(prop);
  }
}

const localStoreOf = (store?: StorageLike): StorageLike | undefined => store ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
const readStore = (key: string, maxChars: number, checkWhole = true, store?: StorageLike): unknown => {
  const raw = localStoreOf(store)?.getItem(key);
  if (!raw || raw.length > maxChars || (checkWhole && REMOTE_RE.test(raw))) return undefined;
  try { return JSON.parse(raw); } catch { return undefined; }
};
const writeJsonStore = (key: string, value: Record<string, unknown> | undefined, store?: StorageLike): boolean => {
  const target = localStoreOf(store);
  if (!target) return false;
  const json = value && Object.keys(value).length > 0 ? JSON.stringify(value) : undefined;
  if (json && json.length > APPEARANCE_LIMITS.maxJsonChars) return false;
  if (json) target.setItem(key, json); else target.removeItem(key);
  return true;
};

export function loadAppearance(): AppearanceOverrides {
  const raw = readStore(APPEARANCE_KEY, APPEARANCE_LIMITS.maxJsonChars, true);
  const checked = raw !== undefined ? validateOverrides(raw, true) : undefined;
  return checked?.ok ? checked.value : {};
}

export function saveAppearance(overrides: AppearanceOverrides): boolean {
  const checked = validateOverrides(overrides, false);
  return writeJsonStore(APPEARANCE_KEY, checked.ok ? checked.value : undefined);
}

export function loadCustomThemes(): CustomTheme[] {
  const raw = readStore(THEMES_KEY, APPEARANCE_LIMITS.maxJsonChars * 4, false);
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: CustomTheme[] = [];
  for (const item of raw) {
    let serialized: string;
    try { serialized = JSON.stringify(item); } catch { continue; }
    if (!serialized || REMOTE_RE.test(serialized)) continue;
    const checked = validateCustomTheme(item, true);
    if (!checked.ok || seen.has(checked.theme.id)) continue;
    seen.add(checked.theme.id);
    out.push(checked.theme);
    if (out.length >= APPEARANCE_LIMITS.maxThemes) break;
  }
  return out;
}

export function saveCustomThemes(themes: readonly CustomTheme[]): void {
  if (typeof localStorage === "undefined") return;
  const trimmed = themes.slice(0, APPEARANCE_LIMITS.maxThemes);
  if (trimmed.length > 0) localStorage.setItem(THEMES_KEY, JSON.stringify(trimmed));
  else localStorage.removeItem(THEMES_KEY);
}

function findCustomTheme(themeValue: string, themes: readonly CustomTheme[] = loadCustomThemes()): CustomTheme | undefined {
  return themeValue.startsWith(CUSTOM_PREFIX) ? themes.find((item) => item.id === themeValue.slice(CUSTOM_PREFIX.length)) : undefined;
}

/** Drops theme-specific colors while preserving user typography overrides across theme switches. */
export function stripColorOverrides(overrides: AppearanceOverrides): AppearanceOverrides {
  const { font, fontSize, lineHeight, spacing } = overrides;
  return { ...(font !== undefined ? { font } : {}), ...(fontSize !== undefined ? { fontSize } : {}), ...(lineHeight !== undefined ? { lineHeight } : {}), ...(spacing !== undefined ? { spacing } : {}) };
}

/** Resolves a theme selection against installed packs, falling back cleanly to `default` when missing. */
export function resolveThemeSelection<T extends KnownThemeInfo>(
  themes: readonly T[], selectedTheme: string, worldTheme?: string, customThemes?: readonly CustomTheme[],
): ThemeResolution<T> {
  const own = worldTheme ?? DEFAULT_THEME_ID, find = (id: string) => themes.find((item) => item.id === id);
  const custom = findCustomTheme(selectedTheme, customThemes), fallback = find(DEFAULT_THEME_ID) ?? themes[0];
  const miss = (from: string | undefined, keep?: CustomTheme): ThemeResolution<T> => ({
    active: fallback?.id, own, meta: fallback, custom: keep, ...(fallback && from && from !== fallback.id ? { fellBackFrom: from } : {}),
  });
  if (selectedTheme === "follow") { const hit = find(own); return hit ? { active: hit.id, own, meta: hit, custom: undefined } : miss(own); }
  if (selectedTheme.startsWith(CUSTOM_PREFIX)) {
    if (!custom) return miss(selectedTheme);
    const hit = find(custom.base);
    return hit ? { active: hit.id, own, meta: hit, custom } : miss(custom.base, custom);
  }
  const hit = find(selectedTheme);
  return hit ? { active: hit.id, own, meta: hit, custom: undefined } : miss(selectedTheme);
}

function sanitizeThemeSettingValue(spec: ThemeSettingMeta, raw: unknown): ThemeSettingValue | undefined {
  if (spec.type === "boolean") return typeof raw === "boolean" ? raw : undefined;
  if (spec.type === "number") return typeof raw === "number" && Number.isFinite(raw) && raw >= spec.min && raw <= spec.max && (spec.step === undefined || isAlignedStep(raw, spec.step)) ? raw : undefined;
  if (spec.type === "enum") return typeof raw === "string" && ENUM_OPT_RE.test(raw) && spec.options.includes(raw) ? raw : undefined;
  return sanitizeColor(raw);
}

export function sanitizeThemeSettingValues(specs: Record<string, ThemeSettingMeta> | undefined, raw: unknown): ThemeSettingsMap {
  if (!specs || !isRecord(raw)) return {};
  const out: ThemeSettingsMap = {};
  for (const key of Object.keys(raw).slice(0, APPEARANCE_LIMITS.maxSettings)) {
    if (!hasOwn(specs, key) || isReservedKey(key)) continue;
    const val = sanitizeThemeSettingValue(specs[key]!, raw[key]);
    if (val !== undefined) out[key] = val;
  }
  return out;
}

function validateRawThemeSettings(raw: unknown, strict = false): { ok: true; value: ThemeSettingsMap } | { ok: false; reason: string } {
  if (!isRecord(raw)) return { ok: false, reason: "invalid_theme_settings" };
  const keys = Object.keys(raw);
  if (keys.length > APPEARANCE_LIMITS.maxSettings && strict) return { ok: false, reason: "invalid_theme_settings" };
  const out: ThemeSettingsMap = {};
  for (const key of keys.slice(0, APPEARANCE_LIMITS.maxSettings)) {
    if (!SETTING_KEY_RE.test(key) || isReservedKey(key)) { if (strict) return { ok: false, reason: "invalid_theme_settings" }; continue; }
    const v = raw[key];
    if (typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) out[key] = v;
    else if (typeof v === "string") {
      const color = sanitizeColor(v);
      if (color) out[key] = color;
      else if (ENUM_OPT_RE.test(v)) out[key] = v;
      else if (strict) return { ok: false, reason: "invalid_theme_settings" };
    } else if (strict) return { ok: false, reason: "invalid_theme_settings" };
  }
  return { ok: true, value: out };
}

export function validateThemeSettingsByTheme(raw: unknown, strict = false): { ok: true; value: ThemeSettingsByTheme } | { ok: false; reason: string } {
  if (!isRecord(raw)) return { ok: false, reason: "invalid_theme_settings" };
  const ids = Object.keys(raw);
  if (ids.length > APPEARANCE_LIMITS.maxThemes && strict) return { ok: false, reason: "invalid_theme_settings" };
  const out: ThemeSettingsByTheme = {};
  for (const id of ids.slice(0, APPEARANCE_LIMITS.maxThemes)) {
    if (!isValidThemeId(id)) { if (strict) return { ok: false, reason: "invalid_theme_settings" }; continue; }
    const checked = validateRawThemeSettings(raw[id], strict);
    if (!checked.ok) { if (strict) return checked; continue; }
    if (Object.keys(checked.value).length > 0) out[id] = checked.value;
  }
  return strict && JSON.stringify(out).length > APPEARANCE_LIMITS.maxJsonChars ? { ok: false, reason: "invalid_size" } : { ok: true, value: out };
}

export function resolveThemeSettings(
  specs: Record<string, ThemeSettingMeta> | undefined,
  layers: { worldDefaults?: ThemeSettingsMap; global?: ThemeSettingsMap; world?: ThemeSettingsMap; game?: ThemeSettingsMap } = {},
): ThemeSettingsMap {
  if (!specs) return {};
  const out: ThemeSettingsMap = {};
  for (const [key, spec] of Object.entries(specs)) {
    const def = sanitizeThemeSettingValue(spec, spec.default);
    if (def !== undefined) out[key] = def;
  }
  for (const layer of [layers.worldDefaults, layers.global, layers.world, layers.game]) if (layer) Object.assign(out, sanitizeThemeSettingValues(specs, layer));
  return out;
}

export type ThemeSettingTargetElement = {
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  getAttributeNames?: () => string[];
  style: StyleTarget["style"] & { length?: number; item?: (index: number) => string; [index: number]: string | undefined };
};

export function clearThemeSettingsFromElement(target: ThemeSettingTargetElement): void {
  for (const attr of (target.getAttributeNames?.() ?? []).filter((name) => THEME_ATTR_RE.test(name))) target.removeAttribute(attr);
  const vars: string[] = [];
  for (let i = 0, n = target.style.length ?? 0; i < n; i++) {
    const prop = target.style.item ? target.style.item(i) : target.style[i];
    if (prop && THEME_VAR_RE.test(prop)) vars.push(prop);
  }
  for (const prop of vars) target.style.removeProperty(prop);
}

export function applyThemeSettingsToElement(target: ThemeSettingTargetElement, specs: Record<string, ThemeSettingMeta> | undefined, values: ThemeSettingsMap): void {
  clearThemeSettingsFromElement(target);
  if (!specs) return;
  for (const [key, spec] of Object.entries(specs)) {
    const val = sanitizeThemeSettingValue(spec, values[key]) ?? sanitizeThemeSettingValue(spec, spec.default);
    if (val === undefined) continue;
    const formatted = spec.type === "number" ? `${val}${spec.unit && ALLOWED_UNITS.has(spec.unit) ? spec.unit : ""}` : spec.type === "boolean" ? (val ? "true" : "false") : String(val);
    if (hasDangerousCss(formatted)) continue;
    if (spec.cssVar && THEME_VAR_RE.test(spec.cssVar)) target.style.setProperty(spec.cssVar, formatted);
    else if (spec.attr && THEME_ATTR_RE.test(spec.attr)) target.setAttribute(spec.attr, formatted);
  }
}

export const isValidScopeId = (id: string): boolean => SCOPE_ID_RE.test(id) && !isReservedKey(id);
export const scopedAppearanceKey = (scope: "world" | "game", id: string): string => `${scope === "world" ? WORLD_APPEARANCE_PREFIX : GAME_APPEARANCE_PREFIX}${id}`;

export function validateScopedAppearance(raw: unknown, strict = false): { ok: true; value: ScopedAppearance } | { ok: false; reason: string } {
  if (!isRecord(raw)) return { ok: false, reason: "invalid_scoped_appearance" };
  if (strict) for (const k of Object.keys(raw)) if (!SCOPED_KEYS.has(k)) return { ok: false, reason: `unsupported_field:${k}` };
  const out: ScopedAppearance = {};
  if (raw.theme !== undefined) {
    const t = typeof raw.theme === "string" ? raw.theme.trim() : "";
    if (t && isValidThemeRef(t)) out.theme = t; else if (strict) return { ok: false, reason: "invalid_theme" };
  }
  if (raw.mode !== undefined) {
    if (raw.mode === "dark" || raw.mode === "light") out.mode = raw.mode; else if (strict) return { ok: false, reason: "invalid_mode" };
  }
  if (raw.overrides !== undefined) {
    const c = validateOverrides(raw.overrides, strict);
    if (!c.ok) { if (strict) return c; } else if (Object.keys(c.value).length > 0) out.overrides = c.value;
  }
  if (raw.themeSettings !== undefined) {
    const c = validateThemeSettingsByTheme(raw.themeSettings, strict);
    if (!c.ok) { if (strict) return c; } else if (Object.keys(c.value).length > 0) out.themeSettings = c.value;
  }
  return strict && JSON.stringify(out).length > APPEARANCE_LIMITS.maxJsonChars ? { ok: false, reason: "invalid_size" } : { ok: true, value: out };
}

export function loadThemeSettings(store?: StorageLike): ThemeSettingsByTheme {
  const raw = readStore(THEME_SETTINGS_KEY, APPEARANCE_LIMITS.maxJsonChars, true, store);
  const checked = raw !== undefined ? validateThemeSettingsByTheme(raw, true) : undefined;
  return checked?.ok ? checked.value : {};
}
export function saveThemeSettings(settings: ThemeSettingsByTheme, store?: StorageLike): boolean {
  const checked = validateThemeSettingsByTheme(settings, false);
  return writeJsonStore(THEME_SETTINGS_KEY, checked.ok ? checked.value : undefined, store);
}
export function loadScopedAppearance(scope: "world" | "game", id: string, store?: StorageLike): ScopedAppearance | undefined {
  if (!isValidScopeId(id)) return undefined;
  const raw = readStore(scopedAppearanceKey(scope, id), APPEARANCE_LIMITS.maxJsonChars, true, store);
  const checked = raw !== undefined ? validateScopedAppearance(raw, true) : undefined;
  return checked?.ok && Object.keys(checked.value).length > 0 ? checked.value : undefined;
}
export function saveScopedAppearance(scope: "world" | "game", id: string, value: ScopedAppearance | undefined, store?: StorageLike): boolean {
  if (!isValidScopeId(id)) return false;
  const checked = value ? validateScopedAppearance(value, false) : undefined;
  return writeJsonStore(scopedAppearanceKey(scope, id), checked?.ok ? checked.value : undefined, store);
}
export function listScopedAppearanceKeys(store?: StorageLike): string[] {
  const target = localStoreOf(store);
  if (!target?.key || typeof target.length !== "number") return [];
  const out: string[] = [];
  for (let i = 0; i < target.length; i++) {
    const k = target.key(i);
    if (k && (k.startsWith(WORLD_APPEARANCE_PREFIX) || k.startsWith(GAME_APPEARANCE_PREFIX))) out.push(k);
  }
  return out.sort();
}
export function migrateScopedAppearance(scope: "world" | "game", oldId: string, newId: string, store?: StorageLike): boolean {
  if (oldId === newId || !isValidScopeId(oldId) || !isValidScopeId(newId)) return false;
  const target = localStoreOf(store), existing = loadScopedAppearance(scope, oldId, target);
  if (!existing || loadScopedAppearance(scope, newId, target)) return false;
  try { target?.setItem(scopedAppearanceKey(scope, newId), JSON.stringify(existing)); target?.removeItem(scopedAppearanceKey(scope, oldId)); return true; } catch { return false; }
}
export function listScopedAppearances(scope: "world" | "game", store?: StorageLike, limit = APPEARANCE_LIMITS.maxScopes): Record<string, ScopedAppearance> {
  const target = localStoreOf(store), prefix = scope === "world" ? WORLD_APPEARANCE_PREFIX : GAME_APPEARANCE_PREFIX;
  const out: Record<string, ScopedAppearance> = {};
  for (const key of listScopedAppearanceKeys(target)) {
    if (!key.startsWith(prefix)) continue;
    const entry = loadScopedAppearance(scope, key.slice(prefix.length), target);
    if (entry) { out[key.slice(prefix.length)] = entry; if (limit > 0 && Object.keys(out).length >= limit) break; }
  }
  return out;
}

/** Resolves effective theme, mode, overrides, and declarative theme settings across Global/World/Game scopes. */
export function resolveEffectiveAppearance<T extends KnownThemeInfo>(input: {
  themes: readonly T[]; globalTheme: string; globalMode: "dark" | "light" | null;
  globalOverrides?: AppearanceOverrides; globalThemeSettings?: ThemeSettingsByTheme;
  worldTheme?: string; worldThemeSettings?: ThemeSettingsMap;
  worldScope?: ScopedAppearance; gameScope?: ScopedAppearance; customThemes?: readonly CustomTheme[];
}) {
  const selectedTheme = input.gameScope?.theme ?? input.worldScope?.theme ?? input.globalTheme;
  const resolution = resolveThemeSelection(input.themes, selectedTheme, input.worldTheme, input.customThemes);
  const preferredMode = input.gameScope?.mode ?? input.worldScope?.mode ?? input.globalMode;
  const modes = resolution.meta?.modes ?? ["dark"];
  const mode: "dark" | "light" = preferredMode && modes.includes(preferredMode) ? preferredMode : resolution.custom?.mode && modes.includes(resolution.custom.mode) ? resolution.custom.mode : modes[0]!;
  const overrides: AppearanceOverrides = { ...resolution.custom?.overrides, ...input.globalOverrides, ...input.worldScope?.overrides, ...input.gameScope?.overrides };
  const useWorldStyle = !resolution.custom && resolution.active === resolution.own, activeId = resolution.active;
  const themeSettings = resolveThemeSettings(resolution.meta?.settings, {
    worldDefaults: useWorldStyle ? input.worldThemeSettings : undefined,
    global: activeId ? input.globalThemeSettings?.[activeId] : undefined,
    world: activeId ? input.worldScope?.themeSettings?.[activeId] : undefined,
    game: activeId ? input.gameScope?.themeSettings?.[activeId] : undefined,
  });
  return { resolution, selectedTheme, mode, overrides, themeSettings, useWorldStyle };
}

/* Safe Mode helpers: detect ?safe=1 or session flag and physically unload theme/world stylesheets & overrides. */
const safeStoreOf = (store?: StorageLike): StorageLike | undefined => {
  if (store) return store;
  try { return typeof sessionStorage !== "undefined" ? sessionStorage : undefined; } catch { return undefined; }
};
export function isSafeModeUrl(search: string = typeof location !== "undefined" ? location.search : ""): boolean {
  const v = search ? new URLSearchParams(search).get("safe") : null;
  return v === "1" || v === "true";
}
export const isSafeMode = (options?: { search?: string; store?: StorageLike }): boolean =>
  isSafeModeUrl(options?.search) || safeStoreOf(options?.store)?.getItem(SAFE_MODE_KEY) === "1";
export function setSafeMode(enabled: boolean, store?: StorageLike): void {
  const target = safeStoreOf(store);
  if (!target) return;
  try { if (enabled) target.setItem(SAFE_MODE_KEY, "1"); else target.removeItem(SAFE_MODE_KEY); } catch {}
}
export type SafeModeDocumentLike = {
  documentElement: ThemeSettingTargetElement & { dataset: Record<string, string | undefined> };
  head: { querySelectorAll(selector: string): Iterable<{ remove(): void }> };
};
export function enforceSafeModeOnDocument(doc: SafeModeDocumentLike): void {
  for (const link of [...doc.head.querySelectorAll("link[data-theme]")]) link.remove();
  delete doc.documentElement.dataset.theme;
  doc.documentElement.dataset.safeMode = "1";
  if (doc.documentElement.dataset.mode !== "light" && doc.documentElement.dataset.mode !== "dark") doc.documentElement.dataset.mode = "dark";
  applyAppearanceToElement(doc.documentElement, {});
  clearThemeSettingsFromElement(doc.documentElement);
}
