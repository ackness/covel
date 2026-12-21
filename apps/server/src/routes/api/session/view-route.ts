import { publicBoundWorld, readBoundWorld } from "@covel/context";
import type { Context, Hono } from "hono";
import { buildSessionSnapshot, createWorldModelView } from "@covel/runtime";
import { pluginRuntimeManifests } from "@covel/plugin-loader";
import { sessionWorldContextV1 } from "@covel/shared";
import {
  errorBody,
  SESSION_BUSY_CODE,
  SESSION_BUSY_MESSAGE,
} from "../../../api-error.js";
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
    const live = await c.get("store").getSession(id);
    if (!view || !live)
      return c.json(
        errorBody(`Session not found: ${id}`, { code: SESSION_NOT_FOUND_CODE }),
        404,
      );
    // 普通视图仍可以观察执行中的回合；跨 checkout 的读取不得发布。
    if (
      view.session.branchEpoch !== (guard.session.branchEpoch ?? 0) ||
      view.session.branchEpoch !== (live.branchEpoch ?? 0)
    )
      return c.json(
        errorBody(SESSION_BUSY_MESSAGE, { code: SESSION_BUSY_CODE }),
        409,
      );
    return c.json(view);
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
  const runnable = pluginRegistry
    ? runnablePluginIds(currentSession.activePlugins, pluginRegistry)
    : [];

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
  const bound = await readBoundWorld(store, id);
  const world = bound && publicBoundWorld(bound.binding, bound.revision);
  const worldRevisionId = bound?.binding.worldRevisionId;
  const view = {
    ...snapshot,
    session: { ...snapshot.session, worldRevisionId },
    worldRevisionId,
    boundWorld:
      bound && world
        ? {
            id: world.id,
            worldRevisionId,
            name: world.name,
            description: world.description,
            lore: world.lore ?? "",
            tags: world.tags,
            locale: bound.binding.locale,
            cover: bound.revision.manifest.cover,
            accentColor: bound.revision.manifest.accentColor,
            themeMusic: bound.revision.manifest.themeMusic,
          }
        : undefined,
    ...(context?.dimensionRecovery
      ? { dimensionRecovery: context.dimensionRecovery }
      : {}),
    execution,
    eventCursor,
    plugins: pluginRegistry
      ? buildSnapshotPluginList(
          pluginRegistry,
          new Set(runnable),
          c.get("pluginFaults")?.latched(id),
        )
      : [],
  };
  const characterSchema = await store.getCharacterSchema(id);
  return {
    ...view,
    characterSchema: characterSchema ? { ...characterSchema } : null,
  };
}
