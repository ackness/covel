/**
 * API Plugin Data routes — CRUD for plugin-scoped persistent data.
 *
 * Data is session-scoped and isolated by (sessionId, pluginId, namespace, key).
 *
 * Security: Write operations (PUT/DELETE) are restricted to plugins that are
 * currently active in the session. Read operations allow any registered plugin
 * to support cross-plugin data consumption (e.g. reading world schema from
 * the world-data-provider plugin). At T3 deployment, this entire route group
 * should be placed behind authentication middleware.
 */

import { Hono, type Context } from "hono";
import { z } from "zod";
import type { DataStore, PluginDataRecord, SessionRecord } from "@covel/store";
import type { PluginRegistry } from "@covel/plugin-loader";
import {
  MAX_PLUGIN_DATA_VALUE_BYTES,
  pluginDataSizeBytes,
  reservedPluginDataNamespaceError,
} from "@covel/shared";
import { errorBody, okBody, readJsonBody } from "../../api-error.js";
import { buildPluginDataIndex } from "./discovery.js";
import {
  isPublicPluginDataRecord,
  publicPluginDataValue,
} from "./plugin-rpc/runtime-job-public.js";
import { resolveSessionParam } from "./session/session-guard.js";
import { runnablePluginIds } from "./session/plugins.js";
import { withLockedSessionMutation } from "./session/locked-mutation.js";

type Env = {
  Variables: {
    store: DataStore;
    pluginRegistry: PluginRegistry;
  };
};

export const pluginDataRoutes = new Hono<Env>();

/**
 * Validate that the pluginId is a registered plugin and (for writes) active in the session.
 * Returns an error response if validation fails, or null if OK.
 */
function validatePluginAccess(
  registry: PluginRegistry,
  pluginId: string,
  requireActive: boolean,
  activePluginIds: readonly string[] = [],
): { error: string; status: 403 | 404 } | null {
  const entry = registry.get(pluginId);
  if (!entry) {
    return { error: `Unknown plugin: ${pluginId}`, status: 404 };
  }
  if (requireActive && !activePluginIds.includes(pluginId)) {
    return {
      error: `Plugin "${pluginId}" is not active in this session`,
      status: 403,
    };
  }
  return null;
}

function publicItem(record: PluginDataRecord) {
  return {
    namespace: record.namespace,
    key: record.key,
    value: publicPluginDataValue(record),
    updatedAt: record.updatedAt,
  };
}

async function resolvePluginRead(c: Context) {
  const guard = await resolveSessionParam(c);
  if (!guard.ok) return guard.response;
  const pluginId = c.req.param("pluginId") ?? "";
  const accessErr = validatePluginAccess(
    c.get("pluginRegistry"),
    pluginId,
    false,
  );
  if (accessErr) return c.json(errorBody(accessErr.error), accessErr.status);
  return { store: c.get("store"), sessionId: guard.session.id, pluginId };
}

function withPluginWrite(
  c: Context,
  session: SessionRecord,
  pluginId: string,
  mutate: () => Promise<Response>,
): Promise<Response> {
  const registry = c.get("pluginRegistry");
  const bridgeDenied = c
    .get("permissionService")
    ?.requireCapabilityForPlugin(c, "session.bridgeWrite", pluginId);
  if (bridgeDenied) return Promise.resolve(bridgeDenied);
  return withLockedSessionMutation({
    c,
    store: c.get("store"),
    sessionLock: c.get("sessionLock"),
    sessionId: session.id,
    expectedSession: session,
    allowedStatuses: ["active"],
    mutate: async (live) => {
      const accessErr = validatePluginAccess(
        registry,
        pluginId,
        true,
        runnablePluginIds(live.activePlugins, registry),
      );
      if (accessErr)
        return c.json(errorBody(accessErr.error), accessErr.status);
      return mutate();
    },
  });
}

// GET /session/:id/plugin-data — every readable row of the session's active plugins
// in one response (the client's full restore). Same row filter and value
// projection as the per-plugin and per-namespace reads; plugins that are
// unknown to the registry or inactive in the session are left out.
pluginDataRoutes.get("/:id/plugin-data", async (c) => {
  const store = c.get("store");
  const registry = c.get("pluginRegistry");
  const sessionId = c.req.param("id");
  const guard = await resolveSessionParam(c);
  if (!guard.ok) return guard.response;
  const active = new Set(
    runnablePluginIds(guard.session.activePlugins, registry),
  );

  const binding = await store.getSessionWorldBinding(sessionId);
  const virtual = new Set(
    binding?.receiverBindings
      .filter(
        (r) =>
          r.readMode === "readonly" &&
          r.visibility === "public" &&
          active.has(r.pluginId),
      )
      .map((r) => r.pluginId),
  );
  const records = (await store.listPluginDataSessionScope(sessionId)).filter(
    (row) => !virtual.has(row.pluginId),
  );
  for (const pluginId of virtual)
    records.push(...(await store.listPluginData(sessionId, pluginId)));
  return c.json({
    items: records
      .filter((r) => active.has(r.pluginId) && isPublicPluginDataRecord(r))
      .map((r) => ({
        pluginId: r.pluginId,
        ...publicItem(r),
      })),
  });
});

// GET /session/:id/plugin-data/:pluginId/_index — list namespaces/keys without values
pluginDataRoutes.get("/:id/plugin-data/:pluginId/_index", async (c) => {
  const read = await resolvePluginRead(c);
  if (read instanceof Response) return read;
  const { store, sessionId, pluginId } = read;

  const records = await store.listPluginData(sessionId, pluginId);
  return c.json({
    sessionId,
    pluginId,
    namespaces: buildPluginDataIndex(records.filter(isPublicPluginDataRecord)),
  });
});

// GET /session/:id/plugin-data/:pluginId/:namespace
pluginDataRoutes.get("/:id/plugin-data/:pluginId/:namespace", async (c) => {
  const read = await resolvePluginRead(c);
  if (read instanceof Response) return read;
  const { store, sessionId, pluginId } = read;
  const namespace = c.req.param("namespace");

  const records = await store.listPluginData(sessionId, pluginId, namespace);
  return c.json({
    items: records.filter(isPublicPluginDataRecord).map(publicItem),
  });
});

// GET /session/:id/plugin-data/:pluginId/:namespace/:key
pluginDataRoutes.get(
  "/:id/plugin-data/:pluginId/:namespace/:key",
  async (c) => {
    const read = await resolvePluginRead(c);
    if (read instanceof Response) return read;
    const { store, sessionId, pluginId } = read;
    const namespace = c.req.param("namespace");
    const key = c.req.param("key");

    const record = await store.getPluginData(
      sessionId,
      pluginId,
      namespace,
      key,
    );
    if (!record || !isPublicPluginDataRecord(record)) {
      return c.json(errorBody("Not found"), 404);
    }
    return c.json(publicItem(record));
  },
);

// PUT /session/:id/plugin-data/:pluginId/:namespace/:key
pluginDataRoutes.put(
  "/:id/plugin-data/:pluginId/:namespace/:key",
  async (c) => {
    const store = c.get("store");
    const sessionId = c.req.param("id");
    const guard = await resolveSessionParam(c);
    if (!guard.ok) return guard.response;
    const pluginId = c.req.param("pluginId");
    const namespace = c.req.param("namespace");
    const key = c.req.param("key");

    const reservedErr = reservedPluginDataNamespaceError(namespace);
    if (reservedErr) return c.json(errorBody(reservedErr), 403);

    const jsonBody = await readJsonBody(c);
    if (jsonBody instanceof Response) return jsonBody;
    const raw = jsonBody.body;
    // zod 4.4: bare z.unknown() is required; .optional() keeps 4.3 behaviour.
    const bodySchema = z.object({ value: z.unknown().optional() });
    const parsed = bodySchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(errorBody("Invalid body: value field is required"), 400);
    }
    if (parsed.data.value === undefined) {
      return c.json(errorBody("Invalid body: value field is required"), 400);
    }
    // Same per-value limit as the proposal and handler write paths.
    const bytes = pluginDataSizeBytes(parsed.data.value);
    if (bytes > MAX_PLUGIN_DATA_VALUE_BYTES) {
      return c.json(
        errorBody(
          `Value too large: ${bytes} bytes, over the ${MAX_PLUGIN_DATA_VALUE_BYTES}-byte limit for one plugin-data value`,
        ),
        413,
      );
    }
    const body = parsed.data;
    const now = new Date().toISOString();

    return withPluginWrite(c, guard.session, pluginId, async () => {
      await store.setPluginData({
        id: crypto.randomUUID(),
        sessionId,
        pluginId,
        namespace,
        key,
        value: body.value,
        createdAt: now,
        updatedAt: now,
      });
      return c.json(okBody({ namespace, key }));
    });
  },
);

// DELETE /session/:id/plugin-data/:pluginId/:namespace/:key
pluginDataRoutes.delete(
  "/:id/plugin-data/:pluginId/:namespace/:key",
  async (c) => {
    const store = c.get("store");
    const sessionId = c.req.param("id");
    const guard = await resolveSessionParam(c);
    if (!guard.ok) return guard.response;
    const pluginId = c.req.param("pluginId");
    const namespace = c.req.param("namespace");
    const key = c.req.param("key");

    const reservedErr = reservedPluginDataNamespaceError(namespace);
    if (reservedErr) return c.json(errorBody(reservedErr), 403);

    return withPluginWrite(c, guard.session, pluginId, async () => {
      await store.deletePluginData(sessionId, pluginId, namespace, key);
      return c.json(okBody());
    });
  },
);

// GET /session/:id/plugin-data/:pluginId — list all namespaces
pluginDataRoutes.get("/:id/plugin-data/:pluginId", async (c) => {
  const read = await resolvePluginRead(c);
  if (read instanceof Response) return read;
  const { store, sessionId, pluginId } = read;

  const records = await store.listPluginData(sessionId, pluginId);
  return c.json({
    items: records.filter(isPublicPluginDataRecord).map(publicItem),
  });
});
