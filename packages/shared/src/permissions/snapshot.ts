import type { ServerSettingSource } from "../env/server-setting.js";
import type { PluginCapabilities } from "../schemas/trusted-sources.js";
import type { I18nText } from "../types/world.js";
import type {
  CapabilityCeiling,
  CapabilityDefinition,
  CapabilityKey,
} from "./catalog.js";
import type { EffectiveCapabilityState } from "./evaluator.js";
import type { PluginGrantRecord, PluginGrantStatus } from "./grants.js";
import type { PermissionsPolicyOverrides } from "./policy.js";

export type HostForm = "personal" | "browser-private" | "hosted";

export interface PermissionsSnapshot {
  readonly deploymentForm: HostForm;
  readonly capabilities: Readonly<Record<CapabilityKey, CapabilityCeiling>>;
  readonly policy: {
    readonly overrides: PermissionsPolicyOverrides;
    readonly effective: Readonly<
      Record<CapabilityKey, EffectiveCapabilityState>
    >;
    readonly source: ServerSettingSource;
    readonly settable: boolean;
  };
  readonly catalog: Readonly<Record<CapabilityKey, CapabilityDefinition>>;
}

export interface PermissionPluginSummary {
  readonly pluginId: string;
  readonly name: I18nText;
  readonly version: string;
  readonly source: "builtin" | "community";
  readonly executionMode: "declarative" | "code" | "unknown";
  readonly tier: 0 | 3;
  readonly contentDigest: string | null;
  readonly integrity:
    "builtin" | "verified" | "modified" | "no-receipt" | "unreadable";
  readonly trustedSource: boolean;
  readonly sourceAutoApproved: boolean;
  readonly capabilities: PluginCapabilities | null;
  readonly grantStatus: PluginGrantStatus | "builtin";
  readonly grant: PluginGrantRecord | null;
  readonly effectiveCapabilities: Readonly<
    Record<CapabilityKey, EffectiveCapabilityState>
  >;
}
