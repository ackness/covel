import type {
  LlmSlotInfo,
  PresetSummary,
  ProviderModelProfile,
  SlotConfigEntry,
} from "@/services/api.js";
import { z } from "zod";
import { providerModelProfilesSchema } from "../registry/llm.js";
import {
  DEFAULT_PROVIDER_PROTOCOL,
  providerKeyToId,
  getBuiltinProviderConnection,
  isProviderProtocolId,
  isReasoningEffort,
  protocolOutputModalities,
  type ReasoningEffort,
} from "@covel/shared";
import { parseQualifiedProviderSourceId } from "@covel/shared/platform";

export interface ProviderCatalogEntry {
  /** Stable connection identity shown in the catalogue. */
  id: string;
  /** Provider family used for capability and default lookups. */
  provider: string;
  source?: string;
  account?: string;
  baseUrl: string;
  protocol: string;
  serverModels: PresetSummary[];
  localProfile?: ProviderModelProfile;
}

export interface ProviderDraft {
  reasoningDefaults?: Record<string, ReasoningEffort | undefined>;
  providerId: string;
  source?: string;
  account?: string;
  baseUrl: string;
  protocol: string;
  modelIds: string;
}

export const EMPTY_PROVIDER_DRAFT: ProviderDraft = {
  providerId: "",
  baseUrl: "",
  protocol: "",
  modelIds: "",
};

/** Bind the first model only for core slots without an explicit assignment. */
export function bindFirstProviderModel(
  slotConfig: Record<string, SlotConfigEntry>,
  existingProfiles: readonly ProviderModelProfile[],
  modelRef: string | undefined,
  serverPresets: readonly PresetSummary[],
  serverSlots: Readonly<
    Record<string, Pick<LlmSlotInfo, "builtinDefault" | "serverKeyConfigured">>
  >,
): Record<string, SlotConfigEntry> {
  const alreadyHasTextModel = existingProfiles.some((profile) =>
    profile.models.some((model) =>
      protocolOutputModalities(model.protocol ?? profile.protocol).includes(
        "text",
      ),
    ),
  );
  if (!modelRef || alreadyHasTextModel) return slotConfig;

  const assignedServerSlots = new Set(Object.keys(serverSlots));
  for (const preset of serverPresets) {
    for (const slotId of preset.slotBindings ?? []) {
      assignedServerSlots.add(slotId);
    }
  }
  const binding = { modelRef };
  let nextSlots = slotConfig;
  for (const slotId of ["story", "plugin"] as const) {
    const serverSlot = serverSlots[slotId];
    const unkeyedBuiltinDefault =
      serverSlot?.builtinDefault === true &&
      serverSlot.serverKeyConfigured === false;
    if (
      slotConfig[slotId] ||
      (assignedServerSlots.has(slotId) && !unkeyedBuiltinDefault)
    )
      continue;
    if (nextSlots === slotConfig) nextSlots = { ...slotConfig };
    nextSlots[slotId] = binding;
  }
  return nextSlots;
}

/** Match the canonical provider namespace used by settings persistence. */
export function normalizeProviderId(value: string): string {
  return providerKeyToId(value) ?? "";
}

function sanitizeSourceBinding(
  rawSource: unknown,
  rawAccount: unknown,
  maxAccountLength?: number,
): { source?: string; account?: string } {
  const source =
    typeof rawSource === "string" && parseQualifiedProviderSourceId(rawSource)
      ? rawSource
      : undefined;
  if (!source || typeof rawAccount !== "string") {
    return source ? { source } : {};
  }
  const trimmed = rawAccount.trim();
  if (!trimmed) return { source };
  return {
    source,
    account: maxAccountLength ? trimmed.slice(0, maxAccountLength) : trimmed,
  };
}

/**
 * Canonicalize user-entered provider identities before UI operations and
 * merge matching connections without dropping model bindings.
 */
export function normalizeProviderProfiles(
  profiles: readonly ProviderModelProfile[],
): ProviderModelProfile[] {
  const byId = new Map<string, ProviderModelProfile>();
  for (const profile of profiles) {
    const id = normalizeProviderId(profile.id);
    if (!id) continue;
    const provider = profile.provider
      ? normalizeProviderId(profile.provider)
      : "";
    const existing = byId.get(id);
    if (!existing) {
      const { source, account } = sanitizeSourceBinding(
        profile.source,
        profile.account,
      );
      const normalizedProfile: ProviderModelProfile = {
        ...profile,
        id,
        name: profile.name.trim() || id,
      };
      if (provider) normalizedProfile.provider = provider;
      else delete normalizedProfile.provider;
      if (source) normalizedProfile.source = source;
      else delete normalizedProfile.source;
      if (account) normalizedProfile.account = account;
      else delete normalizedProfile.account;
      byId.set(id, normalizedProfile);
      continue;
    }

    const refs = new Set(existing.models.map((model) => model.ref));
    const additionalModels = profile.models.filter(
      (model) => !refs.has(model.ref),
    );
    byId.set(id, {
      ...existing,
      ...(existing.provider || provider
        ? { provider: existing.provider || provider }
        : {}),
      ...(existing.source || profile.source
        ? { source: existing.source || profile.source }
        : {}),
      ...(existing.account || profile.account
        ? { account: existing.account || profile.account }
        : {}),
      baseUrl: existing.baseUrl || profile.baseUrl,
      protocol: existing.protocol ?? profile.protocol,
      models: [...existing.models, ...additionalModels],
    });
  }
  return [...byId.values()];
}

export function buildProviderCatalog(
  presets: readonly PresetSummary[],
  profiles: readonly ProviderModelProfile[],
): ProviderCatalogEntry[] {
  const byId = new Map<string, ProviderCatalogEntry>();
  for (const preset of presets) {
    const providerId = normalizeProviderId(preset.provider);
    if (!providerId) continue;
    const entry = byId.get(providerId) ?? {
      id: providerId,
      provider: providerId,
      ...(preset.source ? { source: preset.source } : {}),
      ...(preset.account ? { account: preset.account } : {}),
      baseUrl: preset.baseUrl ?? "",
      protocol:
        preset.protocol ??
        getBuiltinProviderConnection(providerId)?.protocol ??
        DEFAULT_PROVIDER_PROTOCOL,
      serverModels: [],
    };
    entry.serverModels.push(preset);
    if (!entry.source && preset.source) entry.source = preset.source;
    if (!entry.account && preset.account) entry.account = preset.account;
    if (!entry.baseUrl && preset.baseUrl) entry.baseUrl = preset.baseUrl;
    byId.set(providerId, entry);
  }
  for (const profile of normalizeProviderProfiles(profiles)) {
    const entry = byId.get(profile.id) ?? {
      id: profile.id,
      provider: profile.provider ?? profile.id,
      ...(profile.source ? { source: profile.source } : {}),
      ...(profile.account ? { account: profile.account } : {}),
      baseUrl: profile.baseUrl,
      protocol:
        profile.protocol ??
        getBuiltinProviderConnection(profile.provider ?? profile.id)
          ?.protocol ??
        DEFAULT_PROVIDER_PROTOCOL,
      serverModels: [],
    };
    entry.localProfile = profile;
    entry.provider = profile.provider ?? profile.id;
    if (profile.source) entry.source = profile.source;
    if (profile.account) entry.account = profile.account;
    if (profile.baseUrl) entry.baseUrl = profile.baseUrl;
    if (profile.protocol) entry.protocol = profile.protocol;
    byId.set(profile.id, entry);
  }
  return [...byId.values()].sort((left, right) =>
    left.id.localeCompare(right.id),
  );
}

export function parseModelIds(value: string): string[] {
  return [
    ...new Set(
      value
        .split(/\r?\n|,/)
        .map((id) => id.trim())
        .filter(Boolean),
    ),
  ];
}

const MAX_PROVIDER_ID_LENGTH = 100;
const MAX_MODEL_ID_LENGTH = 200;
const MAX_BASE_URL_LENGTH = 500;

/**
 * Clamp an imported profile from an untrusted export file: only http(s)
 * base URLs survive (anything else is dropped, not kept), every field is
 * length-bounded, and models without a usable ref/modelId are discarded.
 * Returns null when nothing usable remains.
 */
export function sanitizeImportedProfile(
  value: unknown,
): ProviderModelProfile | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const profile = value as Record<string, unknown>;
  if (typeof profile.id !== "string" || !Array.isArray(profile.models)) {
    return null;
  }

  const id = normalizeProviderId(
    profile.id.trim().slice(0, MAX_PROVIDER_ID_LENGTH),
  );
  if (!id) return null;

  const models = profile.models.flatMap(
    (value): ProviderModelProfile["models"] => {
      if (!value || typeof value !== "object" || Array.isArray(value))
        return [];
      const model = value as Record<string, unknown>;
      if (typeof model.ref !== "string" || typeof model.modelId !== "string") {
        return [];
      }
      const ref = model.ref.trim().slice(0, MAX_PROVIDER_ID_LENGTH);
      const modelId = model.modelId.trim().slice(0, MAX_MODEL_ID_LENGTH);
      if (!ref || !modelId) {
        return [];
      }
      const name =
        typeof model.name === "string"
          ? model.name.trim().slice(0, MAX_PROVIDER_ID_LENGTH)
          : "";
      return [
        {
          ref,
          modelId,
          ...(name ? { name } : {}),
          ...(typeof model.protocol === "string" &&
          isProviderProtocolId(model.protocol)
            ? { protocol: model.protocol }
            : {}),
          ...(isReasoningEffort(model.reasoningEffort)
            ? { reasoningEffort: model.reasoningEffort }
            : {}),
        },
      ];
    },
  );
  if (profile.models.length > 0 && models.length === 0) return null;

  const name =
    typeof profile.name === "string"
      ? profile.name.trim().slice(0, MAX_PROVIDER_ID_LENGTH)
      : "";
  const provider =
    typeof profile.provider === "string"
      ? normalizeProviderId(profile.provider)
      : "";
  const rawBaseUrl =
    typeof profile.baseUrl === "string"
      ? profile.baseUrl.trim().slice(0, MAX_BASE_URL_LENGTH)
      : "";
  let baseUrl = "";
  try {
    const parsed = new URL(rawBaseUrl);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      baseUrl = rawBaseUrl;
    }
  } catch {
    // Invalid and non-http(s) URLs fall back to the provider default.
  }
  const protocol =
    typeof profile.protocol === "string" &&
    isProviderProtocolId(profile.protocol)
      ? profile.protocol
      : undefined;
  const { source, account } = sanitizeSourceBinding(
    profile.source,
    profile.account,
    MAX_PROVIDER_ID_LENGTH,
  );

  return {
    id,
    ...(provider && provider !== id ? { provider } : {}),
    ...(source ? { source } : {}),
    ...(account ? { account } : {}),
    name: name || id,
    baseUrl,
    ...(protocol ? { protocol } : {}),
    models,
  };
}

/** Sanitize each v2 profile independently so one malformed entry is isolated. */
export function sanitizeImportedProfiles(
  values: readonly unknown[],
): ProviderModelProfile[] {
  return values
    .map(sanitizeImportedProfile)
    .filter((profile): profile is ProviderModelProfile => profile !== null);
}

const providerImportSchema = z.object({
  version: z.literal(2),
  providers: z.array(z.unknown()).max(200),
});

/** Read only the envelope produced by the current provider export. */
export function parseProviderImport(value: unknown): ProviderModelProfile[] {
  const parsed = providerImportSchema.parse(value);
  const profiles = sanitizeImportedProfiles(parsed.providers);
  if (parsed.providers.length > 0 && profiles.length === 0) {
    throw new Error("No valid provider profiles");
  }
  return providerModelProfilesSchema.parse(profiles);
}
