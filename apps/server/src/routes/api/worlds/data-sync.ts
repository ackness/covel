import { DEFAULT_LOCALE } from "@covel/shared";
import {
  inventoryWorldData,
  worldDataRequirementNotices,
} from "../../../world-data/requirements.js";
import { planBinding } from "../../../world-data/v2-binder.js";
import {
  authorizedSessionPluginIds,
  packPolicy,
  packRequests,
  globalDefaultSessionPluginIds,
  readSessionPluginSelection,
  worldRequiredContracts,
} from "../session/plugins.js";
import { sessionContentLocale, resolveSessionPlugins } from "@covel/shared";
import { pluginContractFacts } from "../../../lib/plugin-descriptor.js";

import {
  allowsAccess,
  hostProfileOf,
  isOperatorRequest,
} from "../../../host-profile.js";
import { Hono } from "hono";
import type { PluginRegistryEntry } from "@covel/plugin-loader";
import { z } from "zod";
import { errorBody } from "../../../api-error.js";
import { checkSessionOwner } from "../session/session-guard.js";
import type { WorldEnv } from "./shared.js";

export const worldDataSyncRoutes = new Hono<WorldEnv>();

function eligibleCandidates(
  entries: Iterable<PluginRegistryEntry>,
  authorized: readonly string[],
  paused: ReadonlySet<string>,
) {
  return [...entries]
    .filter((entry) => entry.status !== "error" && !paused.has(entry.id))
    .map((entry) => ({
      ...pluginContractFacts(entry),
      authorized: authorized.includes(entry.id),
    }));
}

// POST /worlds/:id/world-data/preflight — build a read-only import plan for a
// proposed or existing session. The caller may pass either sessionId or plugins.
worldDataSyncRoutes.post("/:id/world-data/preflight", async (c) => {
  const store = c.get("store");
  const pluginRegistry = c.get("pluginRegistry");
  const worldsDirs = c.get("worldsDirs");
  const covelHome = c.get("covelHome");
  const worldId = c.req.param("id");
  const parsedBody = z
    .record(z.string(), z.unknown())
    .safeParse(await c.req.json().catch(() => ({})));
  if (!parsedBody.success) {
    return c.json(errorBody("Body must be a JSON object"), 400);
  }
  const body = parsedBody.data;
  const sessionId =
    typeof body.sessionId === "string" ? body.sessionId : "preflight";
  const session =
    typeof body.sessionId === "string"
      ? await store.getSession(body.sessionId)
      : null;
  if (typeof body.sessionId === "string" && !session) {
    return c.json(errorBody("Session not found"), 404);
  }
  // Owner guard: the plan leaks session-scoped import state.
  // Hosted tiers only; no-op on self.
  if (session) {
    const denied = checkSessionOwner(c, session);
    if (denied) return denied;
  }
  if (session && session.worldId !== worldId) {
    return c.json(errorBody("Session world mismatch"), 400);
  }
  // An existing session's plan must describe its persisted active set. Letting
  // a request body replace it produced a plausible-but-false plan and could be
  // used to probe code/contracts for plugins that were never activated.
  const plugins = session
    ? session.activePlugins
    : Array.isArray(body.plugins)
      ? body.plugins.filter(
          (pluginId): pluginId is string => typeof pluginId === "string",
        )
      : [];

  const world = await store.getWorld(worldId);
  await c.get("trustedSources")?.verifyAll();
  const entries = new Map(pluginRegistry.getAll());
  const catalogue = {
    get: (id: string) => entries.get(id),
    getAll: () => entries,
  };
  const paused = new Set(
    session
      ? c
          .get("pluginFaults")
          ?.latched(sessionId)
          .map((fault) => fault.pluginId)
      : [],
  );
  const binding = session
    ? await store.getSessionWorldBinding(session.id)
    : null;
  const boundRevision = binding
    ? await store.getWorldRevision(binding.worldRevisionId)
    : null;
  if (binding && !boundRevision)
    return c.json(errorBody("Missing world revision"), 409);
  const inventory = await inventoryWorldData({
    store,
    revision: boundRevision,
    world,
    worldId,
    worldsDirs,
    covelHome,
    registry: catalogue,
    locale:
      session?.locale ??
      sessionContentLocale(
        world ?? undefined,
        typeof body.locale === "string" ? body.locale : DEFAULT_LOCALE,
      ).locale,
  });
  const excluded = session
    ? readSessionPluginSelection(session).excluded
    : Array.isArray(body.excludedPlugins)
      ? body.excludedPlugins.filter(
          (id): id is string => typeof id === "string",
        )
      : [];
  const profile = hostProfileOf(c);
  const authorized = authorizedSessionPluginIds(
    pluginRegistry,
    c.get("rpcApprovalGate"),
    session ?? undefined,
    c.get("trustedSources"),
    {
      permissionService: c.get("permissionService"),
      allowCommunityCode: allowsAccess(c, "plugin.community"),
    },
  );
  const globalDefaults = session
    ? undefined
    : globalDefaultSessionPluginIds(catalogue, {
        permissionService: c.get("permissionService"),
        profile,
        isOperator: isOperatorRequest(c, profile),
      });
  const selection = session
    ? readSessionPluginSelection(session)
    : {
        requiredContracts: [
          ...new Set([
            ...worldRequiredContracts(world),
            ...inventory.requiredContracts,
          ]),
        ],
        requiredDataContracts: inventory.requiredDataContracts,
      };
  const resolution = resolveSessionPlugins({
    requested: session
      ? plugins
      : packRequests(plugins, excluded, body.packId, world),
    selectionPolicy: packPolicy(plugins, excluded, body.packId),
    excluded,
    fixed: Boolean(session),
    requiredContracts: selection.requiredContracts,
    requiredDataContracts: selection.requiredDataContracts,
    globalDefaults,
    plugins: eligibleCandidates(entries.values(), authorized, paused),
  });
  const revision = inventory.revision;
  if (!revision) return c.json(errorBody("World not found"), 404);
  const locale =
    binding?.locale ??
    sessionContentLocale(
      world ?? undefined,
      typeof body.locale === "string" ? body.locale : DEFAULT_LOCALE,
    ).locale;
  const plan = await planBinding(
    revision,
    locale,
    catalogue,
    resolution.active,
    binding,
  );
  const targets = plan.targets
    .filter((t) => t.binding.visibility === "public")
    .map(({ binding: b }) => ({
      target: "contract:" + b.contract,
      pluginId: b.pluginId,
      namespace: b.namespace,
      readMode: b.readMode,
    }));
  return c.json({
    imported: true,
    targets,
    planned: targets.length,
    worldRevisionId: revision.id,
    diagnostics: worldDataRequirementNotices(
      inventory,
      resolution.unmetData,
      plan.diagnostics,
    ),
  });
});
