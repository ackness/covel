import type { DirectProviderType, ProviderCapability, ProviderType } from "../messages.ts";

export type ProviderPreset = {
  id: string;
  label: string;
  name: string;
  category: "cloud" | "local";
  type: DirectProviderType;
  url: string;
  model: string;
  models: readonly string[];
  decisionModels?: readonly string[];
  imageModels?: readonly string[];
  speechModels?: readonly string[];
  transcribeModels?: readonly string[];
  featured?: boolean;
  onboarding?: boolean;
  local?: boolean;
};

export const PROVIDER_CAPABILITIES: Readonly<Record<DirectProviderType, readonly ProviderCapability[]>> = {
  "openai-compatible": ["text", "image", "speech", "transcribe"],
  openai: ["text", "decision", "image", "speech", "transcribe"],
  anthropic: ["text", "decision"],
  google: ["text", "decision", "image", "speech", "transcribe"],
  vercel: ["text", "decision", "image", "speech", "transcribe"],
};

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  // Default cloud provider: DeepSeek
  {
    id: "deepseek",
    label: "DeepSeek",
    name: "deepseek",
    category: "cloud",
    type: "openai-compatible",
    url: "https://api.deepseek.com/v1",
    model: "deepseek-flash",
    models: ["deepseek-flash", "deepseek-v4-pro"],
    featured: true,
    onboarding: true,
  },
  {
    id: "openai",
    label: "OpenAI",
    name: "openai",
    category: "cloud",
    type: "openai",
    url: "",
    model: "gpt-6.2-sol",
    models: ["gpt-6.2-sol", "gpt-6.3-astra", "gpt-6-luna", "gpt-6.1-terra"],
    decisionModels: ["gpt-6-luna", "gpt-6.2-sol"],
    imageModels: ["gpt-image-2.5-sunburst", "gpt-image-2.5-flare", "gpt-image-2"],
    speechModels: ["gpt-4o-mini-tts", "tts-1-hd", "tts-1"],
    transcribeModels: ["gpt-4o-transcribe", "gpt-4o-mini-transcribe", "whisper-1"],
    featured: true,
    onboarding: true,
  },
  {
    id: "anthropic",
    label: "Anthropic",
    name: "anthropic",
    category: "cloud",
    type: "anthropic",
    url: "",
    model: "claude-sonnet-5-6",
    models: ["claude-sonnet-5-6", "claude-opus-5-6", "claude-haiku-5-5"],
    decisionModels: ["claude-haiku-5-5", "claude-sonnet-5-6"],
    featured: true,
    onboarding: true,
  },
  {
    id: "google",
    label: "Google Gemini",
    name: "google",
    category: "cloud",
    type: "google",
    url: "",
    model: "gemini-3.8-flash",
    models: ["gemini-3.8-flash", "gemini-4-neon", "gemini-4-argon"],
    decisionModels: ["gemini-3.8-flash", "gemini-3.5-flash-lite"],
    imageModels: ["gemini-3.1-flash-image", "gemini-nano-banana-2.1"],
    speechModels: ["gemini-3.8-flash-tts", "gemini-3.8-flash-lite-tts"],
    transcribeModels: ["gemini-3.5-transcribe"],
    featured: true,
    onboarding: true,
  },
  {
    id: "dashscope",
    label: "DashScope (Qwen)",
    name: "dashscope",
    category: "cloud",
    type: "openai-compatible",
    url: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    model: "qwen3.8-flash",
    models: ["qwen3.8-flash", "qwen3.8-max", "qwen3.8-omni-flash"],
    featured: true,
    onboarding: true,
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    name: "openrouter",
    category: "cloud",
    type: "openai-compatible",
    url: "https://openrouter.ai/api/v1",
    model: "deepseek/deepseek-v4.1-flash",
    models: ["deepseek/deepseek-v4.1-flash", "openai/gpt-6.2-sol", "anthropic/claude-sonnet-5.5", "google/gemini-3.8-flash"],
    featured: true,
    onboarding: true,
  },
  {
    id: "vercel",
    label: "Vercel AI Gateway",
    name: "vercel",
    category: "cloud",
    type: "vercel",
    url: "",
    model: "deepseek/deepseek-v4.1-flash",
    models: ["deepseek/deepseek-v4.1-flash", "openai/gpt-6.2-sol", "anthropic/claude-sonnet-5.5", "google/gemini-3.8-flash"],
    decisionModels: ["typesafe/jev-latest", "openai/gpt-6-luna"],
    imageModels: ["openai/gpt-image-2.5-sunburst", "google/gemini-3.1-flash-image"],
    speechModels: ["openai/gpt-4o-mini-tts", "google/gemini-3.8-flash-tts"],
    transcribeModels: ["openai/gpt-4o-transcribe", "google/gemini-3.5-transcribe"],
    featured: true,
  },
  {
    id: "moonshot",
    label: "Moonshot AI (Kimi)",
    name: "moonshot",
    category: "cloud",
    type: "openai-compatible",
    url: "https://api.moonshot.cn/v1",
    model: "kimi-k3.2-flash",
    models: ["kimi-k3.2-flash", "kimi-k3.1-pro"],
  },
  {
    id: "zhipu",
    label: "Zhipu AI (GLM)",
    name: "zhipu",
    category: "cloud",
    type: "openai-compatible",
    url: "https://open.bigmodel.cn/api/paas/v4",
    model: "glm-5.3-flash",
    models: ["glm-5.3-flash", "glm-5.4", "glm-5.3"],
    imageModels: ["glm-image"],
    transcribeModels: ["glm-asr-2512"],
  },
  {
    id: "volcengine",
    label: "Volcengine Ark (Doubao)",
    name: "volcengine",
    category: "cloud",
    type: "openai-compatible",
    url: "https://ark.cn-beijing.volces.com/api/v3",
    model: "doubao-seed-2-1-pro",
    models: ["doubao-seed-2-1-pro", "doubao-seed-evolving"],
  },
  {
    id: "siliconflow",
    label: "SiliconFlow",
    name: "siliconflow",
    category: "cloud",
    type: "openai-compatible",
    url: "https://api.siliconflow.cn/v1",
    model: "deepseek-ai/DeepSeek-V4-Flash",
    models: ["deepseek-ai/DeepSeek-V4-Flash", "deepseek-ai/DeepSeek-V4-Pro", "zai-org/glm-5.3-flash"],
  },
  {
    id: "xai",
    label: "xAI",
    name: "xai",
    category: "cloud",
    type: "openai-compatible",
    url: "https://api.x.ai/v1",
    model: "grok-4.7",
    models: ["grok-4.7", "grok-4.6"],
    imageModels: ["grok-imagine-image-2.0"],
    speechModels: ["grok-tts"],
    transcribeModels: ["grok-voice-transcribe-2.0"],
  },
  {
    id: "mistral",
    label: "Mistral AI",
    name: "mistral",
    category: "cloud",
    type: "openai-compatible",
    url: "https://api.mistral.ai/v1",
    model: "mistral-large-latest",
    models: ["mistral-large-latest", "mistral-5-flash", "mistral-small-latest"],
    speechModels: ["voxtral-mini-tts-latest"],
    transcribeModels: ["voxtral-mini-transcribe-realtime-2602"],
  },
  {
    id: "groq",
    label: "Groq",
    name: "groq",
    category: "cloud",
    type: "openai-compatible",
    url: "https://api.groq.com/openai/v1",
    model: "qwen/qwen3.8-27b",
    models: ["qwen/qwen3.8-27b", "openai/gpt-oss-120b"],
    transcribeModels: ["whisper-large-v3-turbo", "whisper-large-v3"],
  },
  {
    id: "together",
    label: "Together AI",
    name: "together",
    category: "cloud",
    type: "openai-compatible",
    url: "https://api.together.xyz/v1",
    model: "deepseek-ai/DeepSeek-V4.1-Flash",
    models: ["deepseek-ai/DeepSeek-V4.1-Flash", "zai-org/glm-5.3"],
    imageModels: ["black-forest-labs/FLUX.2-dev"],
  },
  {
    id: "fireworks",
    label: "Fireworks AI",
    name: "fireworks",
    category: "cloud",
    type: "openai-compatible",
    url: "https://api.fireworks.ai/inference/v1",
    model: "accounts/fireworks/models/deepseek-v4p1-flash-1017",
    models: ["accounts/fireworks/models/deepseek-v4p1-flash-1017", "accounts/fireworks/models/glm-5p3"],
  },
  // Local services (no API key required)
  {
    id: "ollama",
    label: "Ollama",
    name: "ollama",
    category: "local",
    type: "openai-compatible",
    url: "http://127.0.0.1:11434/v1",
    model: "qwen3",
    models: ["qwen3", "gemma4", "llama4"],
    featured: true,
    onboarding: true,
    local: true,
  },
  {
    id: "lmstudio",
    label: "LM Studio",
    name: "lmstudio",
    category: "local",
    type: "openai-compatible",
    url: "http://127.0.0.1:1234/v1",
    model: "qwen3",
    models: ["qwen3", "gemma4"],
    local: true,
  },
  {
    id: "llamacpp",
    label: "llama.cpp server",
    name: "llamacpp",
    category: "local",
    type: "openai-compatible",
    url: "http://127.0.0.1:8080/v1",
    model: "local-model",
    models: ["local-model"],
    local: true,
  },
  {
    id: "vllm",
    label: "vLLM",
    name: "vllm",
    category: "local",
    type: "openai-compatible",
    url: "http://127.0.0.1:8000/v1",
    model: "Qwen/Qwen3-8B",
    models: ["Qwen/Qwen3-8B"],
    local: true,
  },
  {
    id: "litellm",
    label: "LiteLLM Proxy",
    name: "litellm",
    category: "local",
    type: "openai-compatible",
    url: "http://127.0.0.1:4000/v1",
    model: "deepseek/deepseek-flash",
    models: ["deepseek/deepseek-flash"],
    local: true,
  },
  {
    id: "magpie",
    label: "Magpie",
    name: "magpie",
    category: "local",
    type: "openai-compatible",
    url: "http://127.0.0.1:3425/v1",
    model: "deepseek-flash",
    models: ["deepseek-flash"],
    local: true,
  },
];

export const DEFAULT_PROVIDER_PRESET: ProviderPreset = PROVIDER_PRESETS[0]!;

const PRESET_ALIASES: Readonly<Record<string, string>> = {
  qwen: "dashscope",
  gemini: "google",
  claude: "anthropic",
  kimi: "moonshot",
  glm: "zhipu",
  doubao: "volcengine",
};

const normUrl = (raw?: string) => (raw ?? "").trim().replace(/\/+$/, "").toLowerCase();

export function findProviderPreset(target: { name?: string; type?: ProviderType; url?: string }): ProviderPreset | undefined {
  if (target.type === "plugin") return undefined;
  const u = normUrl(target.url);
  if (u) {
    const byUrl = PROVIDER_PRESETS.find((p) => p.url && normUrl(p.url) === u);
    if (byUrl) return byUrl;
  }
  const rawName = (target.name ?? "").trim().toLowerCase().replace(/-\d+$/, "");
  const key = PRESET_ALIASES[rawName] ?? rawName;
  if (key) {
    const byName = PROVIDER_PRESETS.find((p) => p.id === key || p.name === key);
    if (byName && (!target.type || byName.type === target.type)) return byName;
  }
  if (target.type && target.type !== "openai-compatible") {
    return PROVIDER_PRESETS.find((p) => p.type === target.type);
  }
  return undefined;
}

const KNOWN_CLOUD_HOSTS: Readonly<Record<string, DirectProviderType>> = Object.freeze({
  "api.openai.com": "openai",
  "api.anthropic.com": "anthropic",
  "generativelanguage.googleapis.com": "google",
  "ai-gateway.vercel.sh": "vercel",
  ...Object.fromEntries(
    PROVIDER_PRESETS
      .filter((p) => !p.local && p.url)
      .map((p) => [URL.parse(p.url)?.hostname.toLowerCase(), p.type] as const)
      .filter((entry): entry is readonly [string, DirectProviderType] => Boolean(entry[0])),
  ),
});

export function isPresetUrlForOtherType(url: string, nextType: ProviderType): boolean {
  const target = normUrl(url);
  if (!target) return false;
  const host = URL.parse(target)?.hostname.toLowerCase();
  if (host && Object.hasOwn(KNOWN_CLOUD_HOSTS, host)) {
    return KNOWN_CLOUD_HOSTS[host] !== nextType;
  }
  return PROVIDER_PRESETS.some((p) => p.url && normUrl(p.url) === target && p.type !== nextType);
}

export function capabilitiesForProvider(type: ProviderType, pluginCapabilities?: readonly ProviderCapability[]): readonly ProviderCapability[] {
  if (type === "plugin") return pluginCapabilities?.length ? pluginCapabilities : ["text"];
  return PROVIDER_CAPABILITIES[type];
}

export function taskCapability(taskKey: string): ProviderCapability {
  if (taskKey === "decision" || taskKey === "image" || taskKey === "speech" || taskKey === "transcribe") return taskKey;
  return "text";
}

export function presetModelsForCapability(preset: ProviderPreset | undefined, capability: ProviderCapability): readonly string[] {
  if (!preset) return [];
  if (capability === "decision") return preset.decisionModels ?? [];
  if (capability === "image") return preset.imageModels ?? [];
  if (capability === "speech") return preset.speechModels ?? [];
  if (capability === "transcribe") return preset.transcribeModels ?? [];
  return preset.models;
}
