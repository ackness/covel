import type { DirectProviderType, ProviderCapability, ProviderType } from "../messages.ts";

export type ProviderPreset = {
  id: string;
  label: string;
  name: string;
  category: "cloud" | "subscription" | "local";
  noticeKey?: string;
  requiresAuthorization?: boolean;
  type: DirectProviderType;
  url: string;
  model: string;
  models: readonly [string, ...string[]];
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

const openaiModels = ["gpt-6-luna", "gpt-6.1-terra", "gpt-6.2-sol", "gpt-6.3-astra"] as const;
const claudeModels = ["claude-haiku-5-5", "claude-sonnet-5-6", "claude-opus-5-6", "claude-fable-5-2"] as const;
const geminiModels = ["gemini-helium", "gemini-4-hydrogen", "gemini-4-neon", "gemini-4-carbon", "gemini-3.8-flash"] as const;
const gatewayModels = [
  "deepseek/deepseek-v4.1-flash",
  ...openaiModels.map((id) => "openai/" + id),
  ...claudeModels.map((id) => "anthropic/" + id.replace(/-(\d+)$/, ".$1")),
  ...geminiModels.map((id) => "google/" + id),
] as const;

const presets: Omit<ProviderPreset, "name" | "model" | "local">[] = [
  // Default cloud provider: DeepSeek
  {
    id: "deepseek",
    label: "DeepSeek",
    category: "cloud",
    type: "openai-compatible",
    url: "https://api.deepseek.com/v1",
    models: ["deepseek-flash", "deepseek-v4-pro"],
    featured: true,
    onboarding: true,
  },
  {
    id: "openai",
    label: "OpenAI",
    category: "cloud",
    type: "openai",
    url: "",
    models: openaiModels,
    decisionModels: openaiModels,
    imageModels: ["gpt-image-2.5-sunburst", "gpt-image-2.5-flare", "gpt-image-2"],
    speechModels: ["gpt-4o-mini-tts", "tts-1-hd", "tts-1"],
    transcribeModels: ["gpt-4o-transcribe", "gpt-4o-mini-transcribe", "whisper-1"],
    featured: true,
    onboarding: true,
  },
  {
    id: "anthropic",
    label: "Anthropic",
    category: "cloud",
    type: "anthropic",
    url: "",
    models: claudeModels,
    decisionModels: claudeModels,
    featured: true,
    onboarding: true,
  },
  {
    id: "google",
    label: "Google Gemini",
    category: "cloud",
    type: "google",
    url: "",
    models: geminiModels,
    decisionModels: geminiModels,
    imageModels: ["gemini-3.1-flash-image", "gemini-nano-banana-2.1"],
    speechModels: ["gemini-3.8-flash-tts", "gemini-3.8-flash-lite-tts"],
    transcribeModels: ["gemini-3.5-transcribe"],
    featured: true,
    onboarding: true,
  },
  {
    id: "dashscope",
    label: "DashScope (Qwen)",
    category: "cloud",
    type: "openai-compatible",
    url: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    models: ["qwen3.8-flash", "qwen4-max", "qwen3.8-max", "qwen3.8-omni-flash"],
    featured: true,
    onboarding: true,
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    category: "cloud",
    type: "openai-compatible",
    url: "https://openrouter.ai/api/v1",
    models: gatewayModels,
    featured: true,
    onboarding: true,
  },
  {
    id: "groq",
    label: "Groq",
    category: "cloud",
    type: "openai-compatible",
    url: "https://api.groq.com/openai/v1",
    models: ["openai/gpt-oss-20b", "openai/gpt-oss-120b", "qwen/qwen3.8-27b"],
    transcribeModels: ["whisper-large-v3-turbo", "whisper-large-v3"],
  },
  {
    id: "qwen-coding-plan",
    label: "Qwen Coding Plan",
    category: "subscription",
    type: "openai-compatible",
    url: "https://coding.dashscope.aliyuncs.com/v1",
    models: ["qwen3.7-plus", "qwen3.6-plus"],
    noticeKey: "provider_qwen_plan",
    requiresAuthorization: true,
  },
  {
    id: "qwen-token-plan",
    label: "Qwen Token Plan",
    category: "subscription",
    type: "openai-compatible",
    url: "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
    models: ["qwen3.8-flash", "qwen4-max", "qwen3.8-max", "qwen3.7-plus"],
    noticeKey: "provider_qwen_plan",
    requiresAuthorization: true,
  },
  {
    id: "glm-coding-plan",
    label: "GLM Coding Plan",
    category: "subscription",
    type: "openai-compatible",
    url: "https://open.bigmodel.cn/api/coding/paas/v4",
    models: ["glm-5.3-flash", "glm-5.4"],
    noticeKey: "provider_glm_plan",
    requiresAuthorization: true,
  },
  {
    id: "minimax-m-plan",
    label: "MiniMax M Plan",
    category: "subscription",
    type: "openai-compatible",
    url: "https://api.minimax.cn/v1",
    models: ["MiniMax-M3.1-Flash", "MiniMax-M4"],
    noticeKey: "provider_minimax_plan",
  },
  {
    id: "vercel",
    label: "Vercel AI Gateway",
    category: "cloud",
    type: "vercel",
    url: "",
    models: gatewayModels,
    decisionModels: ["typesafe/jev-latest", "openai/gpt-6-luna"],
    imageModels: ["openai/gpt-image-2.5-sunburst", "google/gemini-3.1-flash-image"],
    speechModels: ["openai/gpt-4o-mini-tts", "google/gemini-3.8-flash-tts"],
    transcribeModels: ["openai/gpt-4o-transcribe", "google/gemini-3.5-transcribe"],
    featured: true,
  },
  {
    id: "moonshot",
    label: "Moonshot AI (Kimi)",
    category: "cloud",
    type: "openai-compatible",
    url: "https://api.moonshot.cn/v1",
    models: ["kimi-k3.2-flash", "kimi-k3.1-pro"],
  },
  {
    id: "zhipu",
    label: "Zhipu AI (GLM)",
    category: "cloud",
    type: "openai-compatible",
    url: "https://open.bigmodel.cn/api/paas/v4",
    models: ["glm-5.3-flash", "glm-5.4", "glm-5.3"],
    imageModels: ["glm-image"],
    transcribeModels: ["glm-asr-2512"],
  },
  {
    id: "volcengine",
    label: "Volcengine Ark (Doubao)",
    category: "cloud",
    type: "openai-compatible",
    url: "https://ark.cn-beijing.volces.com/api/v3",
    models: ["doubao-seed-2-1-pro", "doubao-seed-evolving"],
  },
  {
    id: "siliconflow",
    label: "SiliconFlow",
    category: "cloud",
    type: "openai-compatible",
    url: "https://api.siliconflow.cn/v1",
    models: ["deepseek-ai/DeepSeek-V4-Flash", "deepseek-ai/DeepSeek-V4-Pro", "zai-org/glm-5.3-flash"],
  },
  {
    id: "xai",
    label: "xAI",
    category: "cloud",
    type: "openai-compatible",
    url: "https://api.x.ai/v1",
    models: ["grok-4.7", "grok-4.6"],
    imageModels: ["grok-imagine-image-2.0"],
    speechModels: ["grok-tts"],
    transcribeModels: ["grok-voice-transcribe-2.0"],
  },
  {
    id: "mistral",
    label: "Mistral AI",
    category: "cloud",
    type: "openai-compatible",
    url: "https://api.mistral.ai/v1",
    models: ["mistral-large-latest", "mistral-5-flash", "mistral-small-latest"],
    speechModels: ["voxtral-mini-tts-latest"],
    transcribeModels: ["voxtral-mini-transcribe-realtime-2602"],
  },
  {
    id: "together",
    label: "Together AI",
    category: "cloud",
    type: "openai-compatible",
    url: "https://api.together.xyz/v1",
    models: ["deepseek-ai/DeepSeek-V4.1-Flash", "zai-org/glm-5.3"],
    imageModels: ["black-forest-labs/FLUX.2-dev"],
  },
  {
    id: "fireworks",
    label: "Fireworks AI",
    category: "cloud",
    type: "openai-compatible",
    url: "https://api.fireworks.ai/inference/v1",
    models: ["accounts/fireworks/models/deepseek-v4p1-flash-1017", "accounts/fireworks/models/glm-5p3"],
  },
  // Local services (no API key required)
  {
    id: "ollama",
    label: "Ollama",
    category: "local",
    type: "openai-compatible",
    url: "http://127.0.0.1:11434/v1",
    models: ["qwen3", "gemma4", "llama4"],
    featured: true,
    onboarding: true,
  },
  {
    id: "lmstudio",
    label: "LM Studio",
    category: "local",
    type: "openai-compatible",
    url: "http://127.0.0.1:1234/v1",
    models: ["qwen3", "gemma4"],
  },
  {
    id: "llamacpp",
    label: "llama.cpp server",
    category: "local",
    type: "openai-compatible",
    url: "http://127.0.0.1:8080/v1",
    models: ["local-model"],
  },
  {
    id: "vllm",
    label: "vLLM",
    category: "local",
    type: "openai-compatible",
    url: "http://127.0.0.1:8000/v1",
    models: ["Qwen/Qwen3-8B"],
  },
  {
    id: "litellm",
    label: "LiteLLM Proxy",
    category: "local",
    type: "openai-compatible",
    url: "http://127.0.0.1:4000/v1",
    models: ["deepseek/deepseek-flash"],
  },
  {
    id: "magpie",
    label: "Magpie",
    category: "local",
    type: "openai-compatible",
    url: "http://127.0.0.1:3425/v1",
    models: ["deepseek-flash"],
  },
];

// A preset starts with its ID as the connection name and its first example as the selected model.
export const PROVIDER_PRESETS: readonly ProviderPreset[] = presets.map((preset) => ({
  ...preset, name: preset.id, model: preset.models[0], local: preset.category === "local",
}));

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

const plans = PROVIDER_PRESETS.filter((p) => p.category === "subscription");
export function providerPlanFor(url: string) {
  const base = normUrl(URL.parse(url)?.href);
  return plans.find((p) => base === p.url || base.startsWith(p.url + "/"));
}

export function findProviderPreset(target: { name?: string; type?: ProviderType; url?: string }): ProviderPreset | undefined {
  if (target.type === "plugin") return undefined;
  const u = normUrl(target.url);
  const byUrl = u && PROVIDER_PRESETS.find((p) => normUrl(p.url) === u);
  if (byUrl) return byUrl;
  const rawName = (target.name ?? "").trim().toLowerCase().replace(/-\d+$/, "");
  const key = PRESET_ALIASES[rawName] ?? rawName;
  if (key) {
    const byName = PROVIDER_PRESETS.find((p) => p.id === key);
    if (byName && (!target.type || byName.type === target.type)) return byName;
  }
  if (!target.type || target.type === "openai-compatible") return;
  return PROVIDER_PRESETS.find((p) => p.type === target.type);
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
