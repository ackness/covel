import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { ModelCatalog, ModelCatalogEntry, ModelPrice, PriceTier } from "../cli/model-shared.ts";

export const MAX_CATALOG_BYTES = 50 * 1024;

const PROVIDER_MAP: Readonly<Record<string, string>> = {
  openai: "openai",
  anthropic: "anthropic",
  gemini: "google",
  google: "google",
  deepseek: "deepseek",
  dashscope: "dashscope",
  qwen: "dashscope",
  openrouter: "openrouter",
  vercel_ai_gateway: "vercel",
  vercel: "vercel",
  groq: "groq",
  moonshot: "moonshot",
  zhipu: "zhipu",
  zai: "zhipu",
  minimax: "minimax",
  xai: "xai",
  mistral: "mistral",
  volcengine: "volcengine",
  siliconflow: "siliconflow",
  together_ai: "together",
  together: "together",
  fireworks_ai: "fireworks",
  fireworks: "fireworks",
};
const KEEP_PREFIX_PROVIDERS = new Set(["openrouter", "vercel", "groq", "siliconflow", "together", "fireworks"]);
const IMPLICIT_CACHE_PROVIDERS = new Set(["openai", "google", "deepseek", "dashscope", "moonshot", "zhipu", "minimax", "xai", "volcengine"]);
const DATED_SUFFIX = /(?:-\d{4}-\d{2}-\d{2}|-\d{8}|@\d{8})$/;
const TIER_INPUT_RE = /^input_cost_per_token_above_(\d+)k_tokens$/;

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
const posInt = (v: unknown, min: number, max: number): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v >= min && v <= max ? Math.floor(v) : undefined;
const toPerMillion = (perToken: number): number => Math.round(perToken * 1e12) / 1e6;

function normalizeModelKey(rawKey: string, provider: string, rawProvider: string): string {
  let key = rawKey.trim();
  if (!KEEP_PREFIX_PROVIDERS.has(provider)) {
    for (const prefix of [`${provider}/`, `${rawProvider}/`]) {
      if (key.startsWith(prefix)) { key = key.slice(prefix.length); break; }
    }
  } else if (key.startsWith(`${provider}/`) && (provider === "openrouter" || provider === "vercel")) {
    key = key.slice(provider.length + 1);
  } else if (key.startsWith(`${rawProvider}/`) && (provider === "openrouter" || provider === "vercel" || provider === "together" || provider === "fireworks")) {
    key = key.slice(rawProvider.length + 1);
  }
  return key;
}

function extractPrice(rec: Record<string, unknown>): ModelPrice | undefined {
  const inRaw = num(rec.input_cost_per_token), outRaw = num(rec.output_cost_per_token);
  if (inRaw === undefined || outRaw === undefined) return undefined;
  const cachedRaw = num(rec.cache_read_input_token_cost);
  const writeRaw = num(rec.cache_creation_input_token_cost);
  const tiers: PriceTier[] = [];
  for (const [k, v] of Object.entries(rec)) {
    const match = TIER_INPUT_RE.exec(k);
    if (!match) continue;
    const tierIn = num(v);
    const suffix = `${match[1]}k_tokens`;
    const tierOut = num(rec[`output_cost_per_token_above_${suffix}`]) ?? outRaw;
    if (tierIn === undefined) continue;
    const tierCached = num(rec[`cache_read_input_token_cost_above_${suffix}`]);
    const tierWrite = num(rec[`cache_creation_input_token_cost_above_${suffix}`]);
    tiers.push({
      aboveTokens: Number(match[1]) * 1000,
      input: toPerMillion(tierIn),
      output: toPerMillion(tierOut),
      ...(tierCached !== undefined ? { cached: toPerMillion(tierCached) } : {}),
      ...(tierWrite !== undefined ? { cacheWrite: toPerMillion(tierWrite) } : {}),
    });
  }
  tiers.sort((a, b) => a.aboveTokens - b.aboveTokens);
  return {
    input: toPerMillion(inRaw),
    output: toPerMillion(outRaw),
    ...(cachedRaw !== undefined ? { cached: toPerMillion(cachedRaw) } : {}),
    ...(writeRaw !== undefined ? { cacheWrite: toPerMillion(writeRaw) } : {}),
    ...(tiers.length > 0 ? { tiers: tiers.slice(0, 6) } : {}),
  };
}

/** Prunes and deduplicates a raw LiteLLM model_prices_and_context_window.json payload into Covel's compact offline catalog. */
export function pruneLitellmCatalog(raw: Record<string, unknown>): ModelCatalog {
  const buckets = new Map<string, Map<string, ModelCatalogEntry>>();
  const dated: { provider: string; key: string; base: string; entry: ModelCatalogEntry }[] = [];

  for (const [rawKey, value] of Object.entries(raw)) {
    if (rawKey === "sample_spec" || !value || typeof value !== "object" || Array.isArray(value)) continue;
    const rec = value as Record<string, unknown>;
    const mode = typeof rec.mode === "string" ? rec.mode : "chat";
    if (mode !== "chat" && mode !== "responses") continue;
    const rawProvider = typeof rec.litellm_provider === "string" ? rec.litellm_provider.trim().toLowerCase() : "";
    const provider = Object.hasOwn(PROVIDER_MAP, rawProvider) ? PROVIDER_MAP[rawProvider]! : "";
    if (!provider) continue;
    const contextTokens = posInt(rec.max_input_tokens ?? rec.max_tokens, 1024, 10_000_000);
    if (!contextTokens) continue;
    const maxOutputTokens = posInt(rec.max_output_tokens, 1, 1_000_000);
    const price = extractPrice(rec);
    const hasCacheFields = price?.cached !== undefined || price?.cacheWrite !== undefined;
    const cacheMode: ModelCatalogEntry["cacheMode"] =
      provider === "anthropic" ? "anthropic" : (hasCacheFields || IMPLICIT_CACHE_PROVIDERS.has(provider) ? "implicit" : "none");
    const key = normalizeModelKey(rawKey, provider, rawProvider);
    if (!key || key.length > 160) continue;
    const entry: ModelCatalogEntry = {
      contextTokens,
      ...(maxOutputTokens ? { maxOutputTokens } : {}),
      cacheMode,
      ...(price ? { price } : {}),
    };
    const base = key.replace(DATED_SUFFIX, "");
    if (base !== key) {
      dated.push({ provider, key, base, entry });
      continue;
    }
    let map = buckets.get(provider);
    if (!map) buckets.set(provider, (map = new Map()));
    if (!map.has(key)) map.set(key, entry);
  }

  for (const item of dated) {
    let map = buckets.get(item.provider);
    if (!map) buckets.set(item.provider, (map = new Map()));
    if (!map.has(item.base) && !map.has(item.key)) map.set(item.key, item.entry);
  }

  const providers: Record<string, Record<string, ModelCatalogEntry>> = {};
  for (const slug of [...buckets.keys()].sort()) {
    const entries = buckets.get(slug)!;
    providers[slug] = Object.fromEntries([...entries.entries()].sort(([a], [b]) => a.localeCompare(b)));
  }
  const catalog: ModelCatalog = { version: 1, providers };
  const bytes = Buffer.byteLength(`${JSON.stringify(catalog, null, 2)}\n`, "utf8");
  if (bytes >= MAX_CATALOG_BYTES) {
    throw new Error(`Pruned model catalog is ${bytes} bytes, exceeding the ${MAX_CATALOG_BYTES}-byte limit`);
  }
  return catalog;
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  const defaultOut = resolve(dirname(fileURLToPath(import.meta.url)), "../cli/model-catalog.json");
  const { values } = parseArgs({
    options: {
      input: { type: "string" },
      output: { type: "string", default: defaultOut },
      check: { type: "boolean", default: false },
    },
  });
  if (values.check) {
    const raw = readFileSync(values.output!, "utf8");
    const bytes = Buffer.byteLength(raw, "utf8");
    const parsed = JSON.parse(raw) as ModelCatalog;
    if (parsed.version !== 1 || !parsed.providers || typeof parsed.providers !== "object") {
      throw new Error("Invalid model catalog structure");
    }
    if (bytes >= MAX_CATALOG_BYTES) throw new Error(`Model catalog is ${bytes} bytes (limit ${MAX_CATALOG_BYTES})`);
    const count = Object.values(parsed.providers).reduce((sum, p) => sum + Object.keys(p).length, 0);
    console.log(`model-catalog.json OK: ${Object.keys(parsed.providers).length} providers, ${count} models, ${bytes} bytes`);
  } else if (values.input) {
    const raw = JSON.parse(readFileSync(values.input, "utf8")) as Record<string, unknown>;
    const pruned = pruneLitellmCatalog(raw);
    const out = `${JSON.stringify(pruned, null, 2)}\n`;
    writeFileSync(values.output!, out, "utf8");
    console.log(`Wrote ${values.output} (${Buffer.byteLength(out, "utf8")} bytes)`);
  } else {
    throw new Error("Usage: node scripts/update-model-catalog.ts (--input <litellm.json> [--output <path>] | --check)");
  }
}
