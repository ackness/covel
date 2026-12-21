import { readBoundWorld, publicBoundWorld } from "@covel/context";
import type { Hono } from "hono";
import { DIMENSION_DATA_NAMESPACE } from "@covel/shared";
import { buildPlayerArchive } from "@covel/store/player-archive";
import { rateLimiter } from "../../../middleware/rate-limit.js";
import { withAbortableLock } from "../plugin-rpc/settled-session-lock.js";
import { readLockedSession } from "./locked-mutation.js";
import type { SessionRouteEnv } from "./route-env.js";
import { resolveSessionParam } from "./session-guard.js";

export function registerSessionArchiveRoute(
  routes: Hono<SessionRouteEnv>,
): void {
  routes.get("/:id/archive", rateLimiter({ max: 10 }), async (c) => {
    c.header("Cache-Control", "no-store");
    const guard = await resolveSessionParam(c);
    if (!guard.ok) return guard.response;
    const store = c.get("store");
    const id = guard.session.id;
    // 归档只观察已保存的状态，不触发等待结算的任务或读取请求的模型凭证。
    const result = await withAbortableLock(
      c.get("sessionLock"),
      id,
      c.req.raw.signal,
      async () => {
        const session = await readLockedSession({
          c,
          store,
          sessionId: id,
          expectedSession: guard.session,
          allowedStatuses: "any",
        });
        if (session instanceof Response) return session;
        const bound = await readBoundWorld(store, id);
        const provider = session.metadata?._dimensionProviderPluginId;
        const [
          world,
          characters,
          messages,
          playerInputs,
          logicalTurnLedger,
          cards,
          dimensions,
        ] = await Promise.all([
          bound
            ? publicBoundWorld(bound.binding, bound.revision)
            : session.worldId
              ? store.getWorld(session.worldId)
              : null,
          store.listCharacters(id),
          store.listMessages(id),
          store.listPlayerInputs(id),
          store.listLogicalTurnCompletions(id),
          store.listPluginDataByNamespace(id, "message"),
          typeof provider === "string"
            ? store.listPluginData(id, provider, DIMENSION_DATA_NAMESPACE)
            : [],
        ]);
        return buildPlayerArchive({
          session,
          world,
          characters,
          messages,
          playerInputs,
          logicalTurnLedger,
          pluginData: [...cards, ...dimensions],
        });
      },
    );
    return result instanceof Response ? result : c.json(result);
  });
}
