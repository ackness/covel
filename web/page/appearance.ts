export const FONT_PRESETS = ["default", "sans", "serif", "classic", "mono"] as const;
export type FontPreset = (typeof FONT_PRESETS)[number];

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
export const APPEARANCE_LIMITS = {
  fontSize: [14, 22] as const,
  lineHeight: [1.4, 2.0] as const,
  spacing: [0.75, 1.5] as const,
  maxThemes: 32,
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
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

type Rgba = [number, number, number, number];
const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const hasOwn = (obj: object, key: string) => Object.prototype.hasOwnProperty.call(obj, key);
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
  const taken = new Set(existing);
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) || "theme";
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base.slice(0, 20)}-${n}`;
  return id;
}

export function validateCustomTheme(raw: unknown, strict = false): { ok: true; theme: CustomTheme } | { ok: false; reason: string } {
  if (!isRecord(raw)) return { ok: false, reason: "invalid_theme" };
  for (const key of Object.keys(raw)) if (!TOP_KEYS.has(key) && strict) return { ok: false, reason: `unsupported_field:${key}` };
  if (hasOwn(raw, "covelTheme") && raw.covelTheme !== 1) return { ok: false, reason: "unsupported_version" };
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name || name.length > 40 || hasDangerousCss(name)) return { ok: false, reason: "invalid_name" };
  const base = typeof raw.base === "string" && SLUG_RE.test(raw.base) ? raw.base : raw.base === undefined ? "panel" : "";
  if (!base) return { ok: false, reason: "invalid_base" };
  const mode = raw.mode === undefined ? undefined : raw.mode === "dark" || raw.mode === "light" ? raw.mode : "bad";
  if (mode === "bad") return { ok: false, reason: "invalid_mode" };
  const parsed = validateOverrides(raw.overrides ?? {}, strict);
  if (!parsed.ok) return parsed;
  const rawId = typeof raw.id === "string" ? raw.id.trim().toLowerCase() : "";
  return { ok: true, theme: { id: rawId && SLUG_RE.test(rawId) ? rawId : slugThemeId(name), name, base, ...(mode ? { mode } : {}), overrides: parsed.value } };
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

const readStore = (key: string, maxChars: number, checkWhole = true): unknown => {
  if (typeof localStorage === "undefined") return undefined;
  const raw = localStorage.getItem(key);
  if (!raw || raw.length > maxChars || (checkWhole && REMOTE_RE.test(raw))) return undefined;
  try { return JSON.parse(raw); } catch { return undefined; }
};

export function loadAppearance(): AppearanceOverrides {
  const raw = readStore(APPEARANCE_KEY, APPEARANCE_LIMITS.maxJsonChars, true);
  if (raw === undefined) return {};
  const checked = validateOverrides(raw, true);
  return checked.ok ? checked.value : {};
}

export function saveAppearance(overrides: AppearanceOverrides): void {
  if (typeof localStorage === "undefined") return;
  const checked = validateOverrides(overrides, false);
  const value = checked.ok ? checked.value : {};
  if (Object.keys(value).length > 0) localStorage.setItem(APPEARANCE_KEY, JSON.stringify(value));
  else localStorage.removeItem(APPEARANCE_KEY);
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

export function findCustomTheme(themeValue: string, themes: readonly CustomTheme[] = loadCustomThemes()): CustomTheme | undefined {
  return themeValue.startsWith(CUSTOM_PREFIX) ? themes.find((item) => item.id === themeValue.slice(CUSTOM_PREFIX.length)) : undefined;
}
