import {
  approvalVerdictResponse,
  hasServerCodeGrant,
} from "../approval-verdict.js";
import type { Context } from "hono";
import { z } from "zod";
import { COMMUNITY_SERVER_CODE_ACTION } from "@covel/approval";
import { getPluginTrustInfo } from "@covel/plugin-loader";
import { findCommittedInteraction } from "@covel/runtime";
import type { SessionRecord } from "@covel/store";
import { errorBody } from "../../../api-error.js";
import { runnablePluginIds } from "../session/plugins.js";
import { sessionApprovalScope } from "../session/session-guard.js";
import { requireAccess } from "../../../host-profile.js";

const submissionTargets = z.object({
  turnId: z.string().min(1),
  submissions: z.array(z.object({ interactionId: z.string().min(1) })).min(1),
});

/**
 * Only persisted form provenance can request code access. The action route
 * calls it before the stream opens and again under the session lock.
 */
export async function preflightFormApprovals(
  c: Context,
  session: SessionRecord,
  payload: unknown,
  reader: Pick<import("@covel/store").DataStore, "listTurnMessages"> = c.get(
    "store",
  ),
  options?: { readonly allowPrompt?: boolean },
): Promise<Response | undefined> {
  const parsed = submissionTargets.safeParse(payload);
  // The interaction submitter owns input validation and its error messages.
  if (!parsed.success) return;
  const messages = await reader.listTurnMessages(session.id, {
    turnId: parsed.data.turnId,
  });
  const registry = c.get("pluginRegistry");
  const providers = new Set<string>();
  for (const { interactionId } of parsed.data.submissions) {
    const located = findCommittedInteraction(
      messages,
      parsed.data.turnId,
      interactionId,
    );
    if (!located || located.interaction.validation === undefined) continue;
    const pluginId = located.message.sourcePluginId;
    if (!pluginId) continue;
    if (!runnablePluginIds(session.activePlugins, registry).includes(pluginId))
      return c.json(
        errorBody("Form provider is not active", {
          code: "form_provider_inactive",
        }),
        400,
      );
    const entry = registry.get(pluginId);
    if (!entry)
      return c.json(
        errorBody("Form provider is unavailable", {
          code: "form_provider_unavailable",
        }),
        400,
      );
    const validation = located.interaction.validation;
    if (
      validation &&
      typeof validation === "object" &&
      !Array.isArray(validation)
    ) {
      const name = (validation as Record<string, unknown>).name;
      // Permission cannot restore a validator the provider never declared.
      if (
        typeof name === "string" &&
        name &&
        !entry.packageManifest?.plugin.contributes?.forms?.includes(name)
      )
        return c.json(
          errorBody(
            `Form validator "${name}" is not declared by plugin "${pluginId}"; regenerate the form`,
            {
              code: "form_validator_undeclared",
              details: { pluginId, validator: name },
            },
          ),
          400,
        );
    }
    providers.add(pluginId);
  }
  const gate = c.get("rpcApprovalGate");
  for (const pluginId of providers) {
    const entry = registry.get(pluginId)!;
    const trust = getPluginTrustInfo(pluginId, entry.source);
    if (trust.autoLoad) continue;
    const denied = requireAccess(c, "plugin.community");
    if (denied) return denied;
    await c.get("trustedSources")?.ensureFresh(pluginId);
    const scope = sessionApprovalScope(session, pluginId);
    if (hasServerCodeGrant(gate, session, pluginId)) continue;
    if (options?.allowPrompt === false)
      return c.json(
        errorBody("Plugin approval is required", { code: "approval_required" }),
        409,
      );
    const verdict = gate.evaluate({
      sessionId: session.id,
      sessionScope: scope,
      pluginId,
      action: COMMUNITY_SERVER_CODE_ACTION,
      payload: { operation: "submit-interaction" },
      trustLevel: trust.source,
      description: `Load form validation for community plugin ${pluginId}`,
    });
    const verdictResponse = approvalVerdictResponse(c, verdict, {
      message: "Resolve pending approvals before submitting this form",
      code: "approval_queue_full",
    });
    if (verdictResponse) return verdictResponse;
  }
}
