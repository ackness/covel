import type { Json } from "#kernel";
import type { Proposal } from "#contracts/propose";

export type NarrationPhase = "generating_story" | "settling";

export type SchemaNode = {
  type?: string | string[];
  title?: string;
  description?: string;
  default?: Json;
  enum?: Json[];
  const?: Json;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  multipleOf?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  items?: SchemaNode;
  properties?: Record<string, SchemaNode>;
  required?: string[];
  anyOf?: SchemaNode[];
  oneOf?: SchemaNode[];
  additionalProperties?: boolean | SchemaNode;
  player?: boolean;
  grows?: boolean;
};

export type WorldEditorState = {
  slug: string;
  version: string;
  language: string;
  languages: string[];
  title: string;
  summary: string;
  main: string;
  first?: string;
  theme?: string;
  plugins: string[];
  settings: Record<string, Record<string, Json>>;
  schemas: Record<string, SchemaNode>;
};

export type DirectProviderType = "openai-compatible" | "openai" | "anthropic" | "google" | "vercel";
export type ProviderType = DirectProviderType | "plugin";
export type ProviderCapability = "text" | "decision" | "image" | "speech" | "transcribe";
export type ProviderPluginProtocol = "openai-responses" | "openai-chat" | "anthropic" | "google";

export type PermissionStatus = "trusted" | "untrusted" | "changed";
export type PluginSlot = "main" | "combat";

export type HostPluginHttpPermission = { origin: string; methods: string[] };
export type HostPluginPermissionsView = {
  secrets?: boolean;
  http?: HostPluginHttpPermission[];
  loopback?: { path: string; ports: number[] };
};
export type HostPluginProviderView = {
  id: string;
  label: string;
  protocol: ProviderPluginProtocol;
  baseUrl: string;
  capabilities: ProviderCapability[];
  defaultModels: string[];
};

export type ExternalPluginPermission = {
  id: string;
  title: string;
  summary: string;
  pack: string;
  scope?: "game" | "host";
  slot?: PluginSlot;
  uses: string[];
  sensitive: string[];
  hostPermissions?: HostPluginPermissionsView;
  provider?: HostPluginProviderView;
  status: PermissionStatus;
  digest?: string;
  problem?: string;
  editable?: boolean;
};

export type ProviderAuthMethodView = {
  id: string;
  kind: "oauth" | "device" | "import";
  label: string;
  description?: string;
  inputPlaceholder?: string;
};

export type ProviderAccountView = {
  id: string;
  label: string;
  status: "ready" | "expiring" | "needs_reauth";
  isDefault: boolean;
  email?: string;
  plan?: string;
  expiresAt?: string;
  updatedAt?: string;
};

export type ProviderUsageWindowView = {
  name: string;
  usedPercent?: number;
  remainingPercent?: number;
  resetAt?: string;
};

export type ProviderUsageView = {
  summary: string;
  plan?: string;
  limitReached?: boolean;
  windows: ProviderUsageWindowView[];
};

export type ProviderPluginView = {
  pluginId: string;
  sourceId: string;
  providerId: string;
  title: string;
  label: string;
  protocol: ProviderPluginProtocol;
  baseUrl: string;
  capabilities: ProviderCapability[];
  defaultModels: string[];
  authMethods: ProviderAuthMethodView[];
  accounts: ProviderAccountView[];
  ready: boolean;
  problem?: string;
};

export type ModelProviderView = {
  name: string;
  type: ProviderType;
  url: string;
  hasKey: boolean;
  keySource: "env" | "file" | "plugin" | "none";
  plugin?: string;
  account?: string;
};

export type ReasoningEffort = "provider-default" | "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type ModelParamsView = {
  reasoningEffort?: ReasoningEffort;
  maxOutputTokens?: number;
  temperature?: number;
  topP?: number;
  topK?: number;
  presencePenalty?: number;
  frequencyPenalty?: number;
  seed?: number;
  stopSequences?: string[];
};

export type CacheMode = "auto" | "implicit" | "anthropic" | "none";

export type PriceTierView = {
  aboveTokens: number;
  input: number;
  output: number;
  cached?: number;
  cacheWrite?: number;
};

export type ModelPriceView = {
  input: number;
  output: number;
  cached?: number;
  cacheWrite?: number;
  tiers?: PriceTierView[];
};

export type ModelSpecView = {
  contextTokens?: number;
  maxOutputTokens?: number;
  compactCapTokens?: number;
  cacheMode?: CacheMode;
};

export type ModelCatalogHintView = {
  contextTokens?: number;
  maxOutputTokens?: number;
  compactCapTokens?: number;
  cacheMode?: CacheMode;
  autoCompactAtChars?: number;
  price?: ModelPriceView;
  specSource?: "manual" | "catalog";
  priceSource?: "manual" | "catalog";
};

export type DiscoveredModelDetailView = {
  contextTokens?: number;
  maxOutputTokens?: number;
  price?: ModelPriceView;
};

export type ConnectionDiagnosticsView = {
  protocol: DirectProviderType;
  cacheMode: Exclude<CacheMode, "auto">;
  usageReported: boolean;
  cacheReported: boolean;
  catalogMatch?: boolean;
  contextTokens?: number;
};

export type ModelsView = {
  providers: ModelProviderView[];
  text: Record<string, string>;
  params?: Record<string, ModelParamsView>;
  specs?: Record<string, ModelSpecView>;
  prices?: Record<string, ModelPriceView>;
  catalogHints?: Record<string, ModelCatalogHintView>;
};

export type ThemeSettingTarget = { cssVar: string; attr?: undefined } | { attr: string; cssVar?: undefined };

export type ThemeSettingUnit = "" | "px" | "rem" | "em" | "%";

export type ThemeSettingMeta = (
  | { type: "boolean"; default: boolean }
  | { type: "number"; default: number; min: number; max: number; step?: number; unit?: ThemeSettingUnit }
  | { type: "enum"; options: string[]; default: string; optionLabels?: Record<string, string> }
  | { type: "color"; default: string }
) & {
  label: string;
  description?: string;
} & ThemeSettingTarget;

const DANGEROUS_RE = /url\s*\(|@import|https?:|data:|javascript:|expression\s*\(|[;{}<>\\]|\/\*|\*\/|[\x00-\x1f\x7f]/i;
const HEX_RE = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;
const NUM = "\\d{1,3}(?:\\.\\d+)?";
const ALPHA = "(?:0|1|0?\\.\\d+|\\d{1,3}%)";
const RGB_COMMA = new RegExp(`^rgb\\(\\s*(?:(${NUM})\\s*,\\s*(${NUM})\\s*,\\s*(${NUM})|(${NUM})%\\s*,\\s*(${NUM})%\\s*,\\s*(${NUM})%)\\s*\\)$`, "i");
const RGB_SPACE = new RegExp(`^rgb\\(\\s*(?:(${NUM})\\s+(${NUM})\\s+(${NUM})|(${NUM})%\\s+(${NUM})%\\s+(${NUM})%)(?:\\s*\\/\\s*(${ALPHA}))?\\s*\\)$`, "i");
const HSL_COMMA = new RegExp(`^hsl\\(\\s*(${NUM})(?:deg)?\\s*,\\s*(${NUM})%\\s*,\\s*(${NUM})%\\s*\\)$`, "i");
const HSL_SPACE = new RegExp(`^hsl\\(\\s*(${NUM})(?:deg)?\\s+(${NUM})%\\s+(${NUM})%(?:\\s*\\/\\s*(${ALPHA}))?\\s*\\)$`, "i");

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

/** Draw the same entries both clients will send, including nested fields and lists. */
export function proposalCards(
  add: Proposal["add"],
  plugins: readonly { id: string; title: string; labels: Record<string, string> }[],
  language: string,
) {
  const words = new Intl.ListFormat(language);
  return Object.entries(add).flatMap(([id, lists]) => {
    const plugin = plugins.find((p) => p.id === id);
    return Object.entries(lists).flatMap(([list, entries]) => {
      function rows(value: Json, name = ""): { name: string; value: string }[] {
        if (value === false || (Array.isArray(value) && !value.length)) return [];
        if (Array.isArray(value) && value.every((v) => typeof v === "string")) value = words.format(value);
        if (!value || typeof value !== "object") return [{ name, value: value === true ? "\u2713" : String(value) }];
        return Object.entries(value).flatMap(([key, item]) => {
          const label = plugin?.labels[`settings.${list}.${key}`] ?? key;
          return key === "id" ? [] : rows(item, name ? `${name} / ${label}` : label);
        });
      }
      return entries.map((entry) => ({ type: "card" as const, title: plugin?.title ?? id, rows: rows(entry) }));
    });
  });
}
