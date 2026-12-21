import { loadInitialBranches } from "./branch-projection.js";
import type { MutableRef } from "./runtime-refs.js";
import i18n from "i18next";
import * as api from "@/services/api";
import { worldPlayLocale } from "@/lib/world-locale.js";
import type { DataService, SessionWorkspace } from "@/services/data-service.js";
import { setActiveSession as setActivePluginDataSession } from "@/stores/plugin-data-store.js";
import {
  enrichGameStateFromSnapshot,
  publishSessionGameState,
  publishSessionViewMetadata,
} from "./game-state.js";
import { refreshSessionResource } from "./session-resource-reads.js";
import { hydratePluginDataForUiSpecs } from "./plugin-data-hydration.js";
import type { SessionDispatch } from "./types.js";

interface StartGameOptions {
  ds: DataService;
  workspace: SessionWorkspace;
  dispatch: SessionDispatch;
  sessionIdRef: MutableRef<string | null>;
  sessionGenerationRef: MutableRef<number>;
  world: api.WorldRecord;
  plugins?: string[];
  loreOverride?: string;
  excludedPlugins?: string[];
  seatRole?: import("@covel/shared").SeatRole;
  saveName?: string;
  packId?: string;
}

async function hydrateInitialSnapshot(
  ds: DataService,
  sessionId: string,
  isCurrent: () => boolean,
  dispatch: SessionDispatch,
): Promise<void> {
  let hasBoundWorld = false;
  await refreshSessionResource(dispatch, ["game-state", sessionId, "start"], {
    isCurrent,
    read: () => api.getSessionView(sessionId),
    apply: (snapshot) => {
      publishSessionGameState(
        dispatch,
        sessionId,
        enrichGameStateFromSnapshot(snapshot),
      );
      publishSessionViewMetadata(dispatch, sessionId, snapshot);
      hasBoundWorld = snapshot.boundWorld !== undefined;
    },
  });
  if (!hasBoundWorld && ds.getBoundWorld && isCurrent()) {
    const boundWorld = await ds.getBoundWorld(sessionId).catch(() => null);
    if (boundWorld && isCurrent()) {
      dispatch({
        type: "APPLY_SESSION_VIEW_METADATA",
        sessionId,
        worldRevisionId: boundWorld.worldRevisionId,
        boundWorld,
      });
    }
  }
}

async function persistPrepRuntimeBindings(
  ds: DataService,
  worldId: string,
  sessionId: string,
): Promise<Record<string, string> | null> {
  const prepBindings = api.getPrepRuntimeBindings(worldId);
  if (Object.keys(prepBindings).length === 0) return null;

  const overrides: Record<string, string> = {};
  for (const [runtimeId, slot] of Object.entries(prepBindings)) {
    if (typeof slot === "string" && slot.length > 0) {
      overrides[runtimeId] = slot;
    }
  }

  await ds.updateSession(sessionId, {
    runtimeModelOverrides: overrides,
  });
  return prepBindings;
}

export async function startGameSession({
  ds,
  workspace,
  dispatch,
  sessionIdRef,
  sessionGenerationRef,
  world,
  plugins,
  loreOverride,
  excludedPlugins,
  seatRole,
  saveName,
  packId,
}: StartGameOptions): Promise<void> {
  const generation = ++sessionGenerationRef.current;
  const previousSessionId = sessionIdRef.current;
  let createdSessionId: string | null = null;
  let published = false;
  const isCurrent = (): boolean =>
    generation === sessionGenerationRef.current &&
    sessionIdRef.current === (published ? createdSessionId : previousSessionId);
  dispatch({ type: "SET_EXECUTION_ERROR", error: null });
  try {
    const session = await ds.createSession(
      world.id,
      undefined,
      plugins,
      // The world's edition in the player's language, or its own language.
      worldPlayLocale(world, i18n.language) ?? i18n.language,
      loreOverride,
      excludedPlugins,
      { seatRole, saveName, ...(packId ? { packId } : {}) },
    );
    createdSessionId = session.id;
    if (!isCurrent()) return;

    // Hydrate the transient mirror before publishing an executable session or
    // issuing server-backed reads. Remote mode already has authoritative data.
    await workspace.hydrate(session.id);
    if (!isCurrent()) return;
    const prepBindings = await persistPrepRuntimeBindings(
      ds,
      world.id,
      session.id,
    );
    if (!isCurrent()) return;
    if (prepBindings) {
      // The first hydrate resolves the fresh session's setup clock. A local
      // binding edit then changes only its browser checkpoint; upload it before
      // publishing or reading the server view. Remote hydrate is a no-op.
      await workspace.hydrate(session.id);
      if (!isCurrent()) return;
    }
    const hydratedSession = (await ds.getSession(session.id)) ?? session;
    if (!isCurrent()) return;

    setActivePluginDataSession(session.id);
    sessionIdRef.current = session.id;
    published = true;
    dispatch({ type: "SET_SESSION", session: hydratedSession });
    dispatch({
      type: "SET_WORLD_DATA_NOTICES",
      notices: api.takeCreatedWorldDataNotices(session.id),
    });

    await hydrateInitialSnapshot(ds, session.id, isCurrent, dispatch);
    void loadInitialBranches(dispatch, session.id, isCurrent);
    if (!isCurrent()) return;

    try {
      await hydratePluginDataForUiSpecs(
        session.id,
        dispatch,
        isCurrent,
        [...(hydratedSession.activePlugins ?? [])].sort().join("\u001f"),
      );
    } catch {
      // Right-panel hydration will retry when its own ui-spec loader runs.
    }
    if (isCurrent() && prepBindings) {
      const currentBindings = api.getPrepRuntimeBindings(world.id);
      // A newer prep edit owns its saved selection while bootstrap is pending.
      if (
        Object.keys(currentBindings).length ===
          Object.keys(prepBindings).length &&
        Object.entries(prepBindings).every(
          ([runtimeId, slot]) => currentBindings[runtimeId] === slot,
        )
      ) {
        api.clearPrepRuntimeBindings(world.id);
      }
    }
  } catch (err) {
    const current = isCurrent();
    const error = err instanceof Error ? err : new Error(String(err));
    if (published && current) {
      try {
        sessionIdRef.current = null;
        setActivePluginDataSession(null);
        dispatch({ type: "RESET_SESSION" });
      } catch {
        // Recovery must not replace the bootstrap error reported to the caller.
      }
    }
    // Unpublished resources still need rollback after navigation. A published
    // session may have been reopened by a newer visit, so leave it intact.
    if (
      createdSessionId &&
      (current || (!published && sessionIdRef.current !== createdSessionId))
    ) {
      await ds.deleteSession(createdSessionId).catch(() => undefined);
    }
    if (!current || generation !== sessionGenerationRef.current) return;
    dispatch({
      type: "SET_EXECUTION_ERROR",
      error: error.message,
    });
    throw error;
  }
}
