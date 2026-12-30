import type { DirectProviderType } from "../../../web/messages.ts";
export * from "../../../web/shared/model-presets.ts";

export const DIRECT_PROVIDER_TYPES: readonly [DirectProviderType, string, string][] = [
  ["openai-compatible", "provider_openai_compatible", "https://api.example.com/v1"],
  ["openai", "provider_openai", "https://api.openai.com/v1"],
  ["anthropic", "provider_anthropic", "https://api.anthropic.com/v1"],
  ["google", "provider_google", "https://generativelanguage.googleapis.com/v1beta"],
  ["vercel", "provider_vercel", "https://ai-gateway.vercel.sh/v4/ai"],
];

/** Yields one macrotask after React commits refreshed `info` before notifying live `covel:models` listeners. */
export async function emitModelsUpdated(hasModel: boolean, cleared = false): Promise<void> {
  await new Promise<void>((r) => setTimeout(r, 0));
  dispatchEvent(new CustomEvent("covel:models", { detail: { hasModel, cleared } }));
}
