import type { Context, Hono } from "hono";
import { buildSessionSnapshot, createWorldModelView } from "@covel/runtime";
import { pluginRuntimeManifests } from "@covel/plugin-loader";
import { sessionWorldContextV1 } from "@covel/shared";
import { errorBody } from "../../../api-error.js";
import {
  resolveSessionParam,
  SESSION_NOT_FOUND_CODE,
} from "./session-guard.js";
import { buildSnapshotPluginList, runnablePluginIds } from "./plugins.js";
import { loadSessionPluginSettings } from "./hook-scope.js";
import type { SessionRouteEnv } from "./route-env.js";
import { getSessionExecutionStatus } from "../actions/execution-recovery.js";

export function registerSessionViewRoute(routes: Hono<SessionRouteEnv>): void {
  routes.get("/:id/view", async (c) => {
    const guard = await resolveSessionParam(c);
    if (!guard.ok) return guard.response;
    const id = guard.session.id;
    const view = await buildHydratedSessionView(c, id);
    return view ? c.json(view) : c.json(
      errorBody(`Session not found: ${id}`, { code: SESSION_NOT_FOUND_CODE }),
      404,
    );
  });
}

export async function buildHydratedSessionView(c: Context, id: string) {
  const store = c.get("store");
  const pluginRegistry = c.get("pluginRegistry");
    // Read before the snapshot: an event published while the snapshot is read
    // is then both in the snapshot and after the cursor, never in neither.
    const eventCursor = c.get("eventBus")?.headCursor(id) ?? null;
    const execution = await getSessionExecutionStatus(
      store,
      id,
      c.get("sessionLock"),
    );
    const snapshot = await buildSessionSnapshot(store, id);
    if (!snapshot) return null;
    const currentSession = await store.getSession(id);
    if (!currentSession) return null;
    const runnable = pluginRegistry ? runnablePluginIds(
      currentSession.activePlugins,
      pluginRegistry,
    ) : [];

    const extensionHost = c.get("pluginExtensions");
    // A bound provider that is not running only pauses the dimensions: the
    // view shows the values it left, and nothing edits or settles them until
    // it is back.
    const providerRunning =
      snapshot.dimensionProviderPluginId !== undefined &&
      runnable.includes(snapshot.dimensionProviderPluginId);
    const context =
      providerRunning && extensionHost
        ? await extensionHost
            .createExecution({
              sessionId: id,
              locale: currentSession.locale,
              settings: await loadSessionPluginSettings({
                store,
                pluginRegistry,
                session: currentSession,
              }),
              signal: c.req.raw.signal,
              runtimeIdentities: [...pluginRegistry.getAll()].flatMap(
                ([pluginId, entry]) =>
                  runnable.includes(pluginId)
                    ? pluginRuntimeManifests(entry).map(
                        (parsed) => parsed.manifest,
                      )
                    : [],
              ),
              world: await createWorldModelView(store, id),
              readPluginData: (pluginId, namespace) =>
                store.listPluginData(id, pluginId, namespace),
            })
            .run(sessionWorldContextV1, {})
        : undefined;
    if (
      providerRunning &&
      context?.dimensionProviderPluginId !== snapshot.dimensionProviderPluginId
    )
      throw new Error("Authoritative dimension context unavailable");
    const view = {
      ...snapshot,
      ...(context?.dimensionRecovery
        ? { dimensionRecovery: context.dimensionRecovery }
        : {}),
      execution,
      eventCursor,
      plugins: pluginRegistry ? buildSnapshotPluginList(
        pluginRegistry,
        new Set(runnable),
        c.get("pluginFaults")?.latched(id),
      ) : [],
    };
  return { ...view, characterSchema: await store.getCharacterSchema(id) };
}
