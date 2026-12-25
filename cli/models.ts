import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { generateText } from "ai";
import { z } from "zod";
import { fail } from "#kernel";
import { modelsSchema, scrubKey, type ModelsConfig, type SavedKey } from "../plugins/models/index.ts";

const savedKeysSchema = z.record(z.string(), z.strictObject({ url: z.url(), key: z.string().min(1) }));

export type ModelProviderView = {
  name: string;
  url: string;
  hasKey: boolean;
  keySource: "env" | "file" | "none";
};

export type ModelsView = {
  providers: ModelProviderView[];
  text: Record<string, string>;
};

export const saveModelsSchema = z.strictObject({
  providers: z.array(
    z.strictObject({
      name: z.string().trim().min(1).max(64).regex(/^[\w.-]+$/),
      url: z.url(),
      apiKey: z.string().max(512).optional(),
    }),
  ),
  text: z.record(z.string().trim().min(1), z.string().trim()),
});

export const testModelSchema = z.strictObject({
  provider: z.string().trim().min(1).max(64),
  model: z.string().trim().min(1).max(200),
  url: z.url().optional(),
  apiKey: z.string().max(512).optional(),
});

export function keysPathOf(modelsPath: string): string {
  const base = basename(modelsPath);
  if (base === "models.json") return join(dirname(modelsPath), "keys.json");
  const stem = base.endsWith(".json") ? base.slice(0, -5) : base;
  return join(dirname(modelsPath), `${stem}.keys.json`);
}

export function readSavedKeys(modelsPath: string): Record<string, SavedKey> {
  const path = keysPathOf(modelsPath);
  if (!existsSync(path)) return {};
  try {
    return savedKeysSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    throw fail("internal", "Saved keys file is invalid");
  }
}

export function readModelsConfig(modelsPath?: string): ModelsConfig | undefined {
  if (!modelsPath || !existsSync(modelsPath)) return undefined;
  return modelsSchema.parse(JSON.parse(readFileSync(modelsPath, "utf8")));
}

export function resolveProviderKey(
  name: string,
  provider: { url: string; key?: string },
  saved: Record<string, SavedKey>,
): { apiKey?: string; source: "env" | "file" | "none" } {
  const fromEnv = provider.key ? process.env[provider.key] : undefined;
  if (fromEnv) return { apiKey: fromEnv, source: "env" };
  const fromFile = saved[name];
  if (fromFile && fromFile.url === provider.url) return { apiKey: fromFile.key, source: "file" };
  return { apiKey: undefined, source: "none" };
}

export function describeModels(modelsPath?: string): ModelsView {
  const config = readModelsConfig(modelsPath);
  if (!config) return { providers: [], text: {} };
  const saved = modelsPath ? readSavedKeys(modelsPath) : {};
  const providers = Object.entries(config.providers).map(([name, provider]) => {
    const { apiKey, source } = resolveProviderKey(name, provider, saved);
    return {
      name,
      url: provider.url,
      hasKey: Boolean(apiKey),
      keySource: source,
    };
  });
  return { providers, text: { ...config.text } };
}

function writeAtomic(path: string, content: string, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, content, mode === undefined ? "utf8" : { encoding: "utf8", mode });
  if (mode !== undefined) chmodSync(tmp, mode);
  renameSync(tmp, path);
}

export function saveModels(modelsPath: string, raw: z.infer<typeof saveModelsSchema>): ModelsView {
  const input = saveModelsSchema.parse(raw);
  const oldConfig = readModelsConfig(modelsPath);
  const oldKeys = readSavedKeys(modelsPath);

  if (input.providers.length === 0 && Object.values(input.text).every((v) => !v)) {
    rmSync(modelsPath, { force: true });
    rmSync(keysPathOf(modelsPath), { force: true });
    return { providers: [], text: {} };
  }

  const providers: ModelsConfig["providers"] = {};
  const nextKeys: Record<string, SavedKey> = {};
  for (const item of input.providers) {
    if (item.name in providers) throw fail("invalid_input", `Duplicate provider "${item.name}"`);
    const prev = oldConfig?.providers[item.name];
    // Preserve env var reference only when the provider name and URL are unchanged.
    const keepEnv = prev && prev.url === item.url && prev.key ? prev.key : undefined;
    providers[item.name] = { url: item.url, ...(keepEnv ? { key: keepEnv } : {}) };
    const entered = item.apiKey?.trim();
    if (entered) nextKeys[item.name] = { url: item.url, key: entered };
    else if (oldKeys[item.name] && oldKeys[item.name]!.url === item.url) nextKeys[item.name] = oldKeys[item.name]!;
  }

  // Merge with existing extra roles (e.g. author) not present in the submitted form.
  const mergedText: Record<string, string> = { ...(oldConfig?.text ?? {}) };
  for (const [purpose, value] of Object.entries(input.text)) {
    if (value) mergedText[purpose] = value;
    else delete mergedText[purpose];
  }

  const text: Record<string, string> = {};
  for (const [purpose, value] of Object.entries(mergedText)) {
    const slash = value.indexOf("/");
    const providerName = slash > 0 ? value.slice(0, slash) : "";
    if (!providerName || !(providerName in providers) || !value.slice(slash + 1))
      throw fail("invalid_input", `"${value}" for "${purpose}" must be provider/model`);
    text[purpose] = value;
  }
  if (!text.default) throw fail("invalid_input", 'A "default" model is required');

  const config = modelsSchema.parse({ providers, text });
  writeAtomic(modelsPath, `${JSON.stringify(config, null, 2)}\n`);
  writeAtomic(keysPathOf(modelsPath), `${JSON.stringify(nextKeys, null, 2)}\n`, 0o600);
  return describeModels(modelsPath);
}

export async function testModelConnection(
  modelsPath: string | undefined,
  raw: z.infer<typeof testModelSchema>,
  options: { fetch?: typeof fetch; timeout?: number } = {},
): Promise<{ ok: true } | { ok: false; error: string }> {
  const input = testModelSchema.parse(raw);
  const config = readModelsConfig(modelsPath);
  const saved = modelsPath ? readSavedKeys(modelsPath) : {};
  const existing = config?.providers[input.provider];
  const url = input.url ?? existing?.url;
  if (!url) return { ok: false, error: `Unknown provider "${input.provider}"` };
  // Match game runtime key precedence: env wins for matching URL, then entered key, then saved file key for matching URL.
  const sameUrl = Boolean(existing && existing.url === url);
  const resolved = sameUrl && existing ? resolveProviderKey(input.provider, existing, saved) : { apiKey: undefined, source: "none" as const };
  const apiKey = resolved.source === "env" ? resolved.apiKey : input.apiKey?.trim() || resolved.apiKey;
  try {
    const client = createOpenAICompatible({ name: input.provider, baseURL: url, apiKey, fetch: options.fetch });
    await generateText({
      model: client(input.model),
      prompt: "Reply with OK.",
      maxOutputTokens: 8,
      maxRetries: 0,
      abortSignal: AbortSignal.timeout(options.timeout ?? 20_000),
    });
    return { ok: true };
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error);
    return { ok: false, error: scrubKey(rawMessage, apiKey) };
  }
}
