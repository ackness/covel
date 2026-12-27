import type { ProviderType } from "../../../web/messages.ts";

export type ProviderPreset = { label: string; name: string; type: ProviderType; url: string; model: string; onboarding?: boolean };

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  { label: "OpenAI", name: "openai", type: "openai", url: "", model: "gpt-4o-mini", onboarding: true },
  { label: "Anthropic", name: "anthropic", type: "anthropic", url: "", model: "claude-sonnet-4-5", onboarding: true },
  { label: "Google", name: "google", type: "google", url: "", model: "gemini-2.5-flash", onboarding: true },
  { label: "DeepSeek", name: "deepseek", type: "openai-compatible", url: "https://api.deepseek.com/v1", model: "deepseek-chat", onboarding: true },
  { label: "Qwen (DashScope)", name: "qwen", type: "openai-compatible", url: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-plus", onboarding: true },
  { label: "Vercel AI Gateway", name: "vercel", type: "vercel", url: "", model: "openai/gpt-4o-mini" },
  { label: "OpenRouter", name: "openrouter", type: "openai-compatible", url: "https://openrouter.ai/api/v1", model: "openai/gpt-4o-mini", onboarding: true },
  { label: "Ollama", name: "ollama", type: "openai-compatible", url: "http://127.0.0.1:11434/v1", model: "llama3.2", onboarding: true },
];

/** Yields one macrotask after React commits refreshed `info` before notifying live `covel:models` listeners. */
export async function emitModelsUpdated(hasModel: boolean, cleared = false): Promise<void> {
  await new Promise<void>((r) => setTimeout(r, 0));
  dispatchEvent(new CustomEvent("covel:models", { detail: { hasModel, cleared } }));
}
