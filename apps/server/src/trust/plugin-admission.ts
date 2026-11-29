import type { Context } from "hono";
import {
  getPluginTrustInfo,
  packageFileSignature,
  type PluginExecutionProof,
  type PluginSource,
  type PluginTrustInfo,
} from "@covel/plugin-loader";
import {
  hostProfileOf,
  isOperatorRequest,
  requireAccess,
  type HostProfile,
} from "../host-profile.js";
import type { PermissionService } from "./permission-service.js";
import type { TrustedSourceService } from "./trusted-source-service.js";

export type DeclarativeAdmissionDecision = "allow" | "ask" | "deny";

/**
 * Sync decision for a statically declarative package:
 * - `null` when the package is not verified declarative
 * - `"allow"` when waived automatically by `plugin.declarative`
 * - `"ask"` when player approval is required
 * - `"deny"` when hard-blocked by L1/L2/L3 `plugin.declarative`
 */
export function declarativeAdmissionDecision(
  trust: TrustedSourceService | undefined,
  permissionService: PermissionService | undefined,
  pluginId: string,
  profile?: HostProfile,
  isOperator = false,
): DeclarativeAdmissionDecision | null {
  if (!trust?.isDeclarative(pluginId)) return null;
  if (!permissionService) return "allow";
  return permissionService.evaluateCapabilityForPlugin(
    "plugin.declarative",
    pluginId,
    profile,
    isOperator,
  ).effective;
}

/** Sync check: package is verified declarative AND allowed by `plugin.declarative` policy. */
export function isDeclarativeAdmitted(
  trust: TrustedSourceService | undefined,
  permissionService: PermissionService | undefined,
  pluginId: string,
  profile?: HostProfile,
  isOperator = false,
): boolean {
  return (
    declarativeAdmissionDecision(
      trust,
      permissionService,
      pluginId,
      profile,
      isOperator,
    ) === "allow"
  );
}

/** Eligibility waives only package activation and runtime approvals, never a grant. */
export async function refreshDeclarativeEligibility(
  trust: TrustedSourceService | undefined,
  pluginId: string,
  permissionService?: PermissionService,
  options?: {
    readonly profile?: HostProfile;
    readonly isOperator?: boolean;
  },
): Promise<boolean> {
  await trust?.ensureFresh(pluginId);
  return isDeclarativeAdmitted(
    trust,
    permissionService,
    pluginId,
    options?.profile,
    options?.isOperator ?? false,
  );
}

/**
 * Route-level declarative admission check:
 * - Refreshes package integrity first unless `options.refresh === false`.
 * - Returns `{ admitted: false, denied }` with 403/401 when a statically
 *   declarative package is explicitly denied by L1/L2/L3 `plugin.declarative`.
 * - Returns `{ admitted: false }` without `denied` when `plugin.declarative`
 *   is `"ask"` (requiring approval) or the package is not declarative.
 */
async function evaluateDeclarativeRouteAdmission(
  c: Context,
  trust: TrustedSourceService | undefined,
  permissionService: PermissionService | undefined,
  pluginId: string,
  options?: { readonly refresh?: boolean },
): Promise<
  | { readonly admitted: true }
  | { readonly admitted: false; readonly denied?: Response }
> {
  if (options?.refresh !== false) {
    await trust?.ensureFresh(pluginId);
  }
  if (!trust?.isDeclarative(pluginId)) {
    return { admitted: false };
  }
  const denied = permissionService?.requireCapabilityForPlugin(
    c,
    "plugin.declarative",
    pluginId,
  );
  if (denied) {
    return { admitted: false, denied };
  }
  const profile = hostProfileOf(c);
  return {
    admitted: permissionService
      ? permissionService.isCapabilityAllowedForPlugin(
          "plugin.declarative",
          pluginId,
          profile,
          isOperatorRequest(c, profile),
        )
      : true,
  };
}

export type CommunityRouteAdmission =
  | { readonly ok: false; readonly response: Response }
  | {
      readonly ok: true;
      readonly trust: PluginTrustInfo;
      readonly declarative: boolean;
    };

/**
 * Shared route-level admission chain for community plugins:
 * discovery trust -> declarative `plugin.declarative` check -> `plugin.community` access.
 * Builtin plugins pass directly with `declarative: false`.
 */
export async function admitCommunityRoutePlugin(
  c: Context,
  pluginId: string,
  source: PluginSource | undefined,
  options?: { readonly refresh?: boolean },
): Promise<CommunityRouteAdmission> {
  const trust = getPluginTrustInfo(pluginId, source);
  if (!trust.requiresApproval) {
    return { ok: true, trust, declarative: false };
  }
  const declAdmission = await evaluateDeclarativeRouteAdmission(
    c,
    c.get("trustedSources"),
    c.get("permissionService"),
    pluginId,
    options,
  );
  if (declAdmission.admitted) {
    return { ok: true, trust, declarative: true };
  }
  if (declAdmission.denied) {
    return { ok: false, response: declAdmission.denied };
  }
  const operatorDenied = requireAccess(c, "plugin.community");
  if (operatorDenied) {
    return { ok: false, response: operatorDenied };
  }
  return { ok: true, trust, declarative: false };
}

/** Reload candidates have not been published in the registry yet. */
export async function hasFreshDeclarativeProof(
  root: string,
  proof: PluginExecutionProof | undefined,
): Promise<boolean> {
  if (proof?.mode !== "declarative" || !proof.signature || !proof.digest)
    return false;
  return (
    proof.signature ===
    (await packageFileSignature(root).catch(() => undefined))
  );
}
