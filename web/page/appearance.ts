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
const RGB_SPACE = new RegExp(`^rgb\\(\\s*(?:(${NUM})\\s+(${NUM})\\s+(${NUM})|(${NUM})%\\s+(${NUM})%\\s+(${NUM})%)(?:\\s*\\/\\s*(${ALPHA}))?\\s*\\)$`, "i");
const HSL_COMMA = new RegExp(`^hsl\\(\\s*(${NUM})(?:deg)?\\s*,\\s*(${NUM})%\\s*,\\s*(${NUM})%\\s*\\)$`, "i");
const HSL_SPACE = new RegExp(`^hsl\\(\\s*(${NUM})(?:deg)?\\s+(${NUM})%\\s+(${NUM})%(?:\\s*\\/\\s*(${ALPHA}))?\\s*\\)$`, "i");
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const hasOwn = (obj: object, key: string) => Object.prototype.hasOwnProperty.call(obj, key);
const inRange = (s: string | undefined, max: number) => s !== undefined && Number(s) <= max;
const validAlpha = (a: string | undefined) => a === undefined || (a.endsWith("%") ? Number(a.slice(0, -1)) <= 100 : Number(a) <= 1);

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

/** Converts a hex or computed rgb() color into #rrggbb for <input type="color">. */
export function colorToHex(color: string | undefined, fallback: string): string {
  const safe = sanitizeColor(color);
  if (safe?.startsWith("#")) return safe;
  const rgb = /^rgba?\(\s*(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})/.exec(color?.trim() ?? "");
  if (!rgb) return fallback;
  const hex = (v: string) => Math.max(0, Math.min(255, Number(v))).toString(16).padStart(2, "0");
  return `#${hex(rgb[1]!)}${hex(rgb[2]!)}${hex(rgb[3]!)}`;
}

function parseColorRgb(color: string): [number, number, number] | undefined {
  if (color.startsWith("#") && color.length === 7) {
    return [1, 3, 5].map((i) => Number.parseInt(color.slice(i, i + 2), 16) / 255) as [number, number, number];
  }
  const rgb = RGB_COMMA.exec(color) ?? RGB_SPACE.exec(color);
  if (rgb) {
    return rgb[1]
      ? [Number(rgb[1]) / 255, Number(rgb[2]) / 255, Number(rgb[3]) / 255]
      : [Number(rgb[4]) / 100, Number(rgb[5]) / 100, Number(rgb[6]) / 100];
  }
  const hsl = HSL_COMMA.exec(color) ?? HSL_SPACE.exec(color);
  if (hsl) {
    const h = (Number(hsl[1]) % 360) / 60, s = Number(hsl[2]) / 100, l = Number(hsl[3]) / 100;
    const c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs((h % 2) - 1)), m = l - c / 2;
    const [r, g, b] = h < 1 ? [c, x, 0] : h < 2 ? [x, c, 0] : h < 3 ? [0, c, x] : h < 4 ? [0, x, c] : h < 5 ? [x, 0, c] : [c, 0, x];
    return [r + m, g + m, b + m];
  }
  return undefined;
}

function relativeLuminance(color: string): number | undefined {
  const rgb = parseColorRgb(color);
  if (!rgb) return undefined;
  const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
}

function contrastOnColor(color: string): string | undefined {
  const lum = relativeLuminance(color);
  return lum === undefined ? undefined : lum > 0.179 ? "#111318" : "#ffffff";
}

/** Computes the WCAG 2.2 contrast ratio between two safe hex/rgb/hsl colors (returns 1 if unparseable). */
export function contrastRatio(a: string, b: string): number {
  const l1 = relativeLuminance(sanitizeColor(a) ?? a);
  const l2 = relativeLuminance(sanitizeColor(b) ?? b);
  if (l1 === undefined || l2 === undefined) return 1;
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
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
export function appearanceCssVars(overrides: AppearanceOverrides): Record<string, string> {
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
    const onAccent = contrastOnColor(accent);
    if (onAccent) vars["--on-accent"] = onAccent;
  }
  return vars;
}

type StyleTarget = { style: { setProperty(name: string, value: string): void; removeProperty(name: string): string } };

export function applyAppearanceToElement(target: StyleTarget, overrides: AppearanceOverrides): void {
  const vars = appearanceCssVars(overrides);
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
