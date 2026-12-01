import {
  admitCommunityRoutePlugin,
  refreshDeclarativeEligibility,
} from "../../../trust/plugin-admission.js";
import { errorBody } from "../../../api-error.js";
import { approvalVerdictResponse } from "../approval-verdict.js";
import {
  pluginRuntimeManifests,
  getPluginTrustInfo,
  resolveRuntimeProviders,
} from "@covel/plugin-loader";
import type { Context } from "hono";
import { COMMUNITY_SERVER_CODE_ACTION } from "@covel/approval";
import type { SessionRecord } from "@covel/store";
import type { RuntimeManifest, ValidatedActionRequest } from "@covel/shared";
import { sessionApprovalScope } from "../session/session-guard.js";
import { runnablePluginIds } from "../session/plugins.js";
import { requireAccess } from "../../../host-profile.js";

/** Ask before opening the stream or making any turn/domain writes. */
export async function preflightActionApprovals(
  c: Context,
  session: SessionRecord,
  request: ValidatedActionRequest,
  options?: { readonly allowPrompt?: boolean },
): Promise<Response | undefined> {
  // Manual runtimes need their own RPC grant unless explicitly retried.
  const retryTargets =
    request.type === "retry_runtime"
      ? [request.payload.runtimeId]
      : request.type === "retry_failed_runtimes"
        ? request.payload.runtimeIds
        : undefined;
  return preflightApprovals(
    c,
    session,
    (manifest) =>
      isSubagentProvider(manifest) ||
      (retryTargets
        ? retryTargets.includes(manifest.name)
        : manifest.trigger?.type !== "manual"),
    "session-action",
    options?.allowPrompt,
  );
}

/**
 * Check only the requested continuations, including manual runtimes, and the
 * sub-agent providers they can delegate to.
 */
export async function preflightRuntimeApprovals(
  c: Context,
  session: SessionRecord,
  runtimeIds: readonly string[],
): Promise<Response | undefined> {
  return preflightApprovals(
    c,
    session,
    (manifest) =>
      runtimeIds.includes(manifest.name) || isSubagentProvider(manifest),
    "resume",
  );
}

/**
 * Check the sub-agent providers a manual runtime run can delegate to. The
 * route asks for its explicit target's grants itself.
 */
export async function preflightSubagentApprovals(
  c: Context,
  session: SessionRecord,
): Promise<Response | undefined> {
  return preflightApprovals(c, session, isSubagentProvider, "manual-runtime");
}

/**
 * A sub-agent provider runs inside any execution of the session, whichever
 * runtime its caller is, so every execution admits it up front. The runtime
 * loader still refuses it without both grants.
 */
function isSubagentProvider(manifest: RuntimeManifest): boolean {
  return manifest.subagentOnly === true;
}

/**
 * Whether the host may run one runtime now without asking the player: the
 * same grants an action preflight requires, but never opening a prompt.
 * Bundled, freshly verified declarative, trusted-source and already granted
 * packages all qualify; package source alone never decides it.
 */
export async function runtimeRunsWithoutPrompt(
  c: Context,
  session: SessionRecord,
  pluginId: string,
  runtimeName: string,
): Promise<boolean> {
  const trust = getPluginTrustInfo(
    pluginId,
    c.get("pluginRegistry").get(pluginId)?.source,
  );
  if (trust.autoLoad) return true;
  if (
    await refreshDeclarativeEligibility(
      c.get("trustedSources"),
      pluginId,
      c.get("permissionService"),
    )
  )
    return true;
  if (requireAccess(c, "plugin.community")) return false;
  const gate = c.get("rpcApprovalGate");
  const scope = sessionApprovalScope(session, pluginId);
  return [COMMUNITY_SERVER_CODE_ACTION, `runtime:${runtimeName}`].every(
    (action) => gate.hasGrant(session.id, pluginId, action, scope),
  );
}

async function preflightApprovals(
  c: Context,
  session: SessionRecord,
  selected: (manifest: RuntimeManifest) => boolean,
  operation: string,
  allowPrompt = true,
): Promise<Response | undefined> {
  const registry = c.get("pluginRegistry");
  const gate = c.get("rpcApprovalGate");
  const manifests = resolveRuntimeProviders(
    runnablePluginIds(session.activePlugins, registry).flatMap((id) => {
      const entry = registry.get(id);
      return entry
        ? pluginRuntimeManifests(entry).map((record) => record.manifest)
        : [];
    }),
  );
  const refreshed = new Set<string>();
  for (const manifest of manifests) {
    if (!selected(manifest)) continue;
    const admission = await admitCommunityRoutePlugin(
      c,
      manifest.pluginId,
      registry.get(manifest.pluginId)?.source,
    );
    if (!admission.ok) return admission.response;
    if (!admission.trust.requiresApproval || admission.declarative) continue;
    const { trust } = admission;
    if (!refreshed.has(manifest.pluginId)) {
      await c.get("trustedSources")?.ensureFresh(manifest.pluginId);
      refreshed.add(manifest.pluginId);
    }
    const scope = sessionApprovalScope(session, manifest.pluginId);
    for (const action of [
      COMMUNITY_SERVER_CODE_ACTION,
      `runtime:${manifest.name}`,
    ]) {
      if (gate.hasGrant(session.id, manifest.pluginId, action, scope)) continue;
      if (!allowPrompt)
        return c.json(
          errorBody("Plugin approval is required", {
            code: "approval_required",
          }),
          409,
        );
      const verdict = gate.evaluate({
        sessionId: session.id,
        sessionScope: scope,
        pluginId: manifest.pluginId,
        action,
        payload: { operation },
        trustLevel: trust.source,
        description: `Authorize ${action} for this session`,
      });
      const verdictResponse = approvalVerdictResponse(c, verdict, {
        message: "Resolve pending approvals before starting another action",
        code: "approval_queue_full",
      });
      if (verdictResponse) return verdictResponse;
    }
  }
}
