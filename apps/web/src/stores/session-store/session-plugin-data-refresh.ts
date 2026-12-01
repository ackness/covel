/**
 * Refresh the session's plugin list, plugin data, action kinds and
 * suspensions in one pass. Shared by the subscription rehydration path and
 * branch checkouts: both need the exact same side slices after the committed
 * state they describe changed wholesale.
 */
import * as api from "@/services/api";
import {
  replaceSessionPluginData,
  type PluginData,
} from "@/stores/plugin-data-store.js";
import { refreshSessionActionKinds } from "./action-kinds-refresh.js";
import { refreshSessionResource } from "./session-resource-reads.js";
import type { SessionDispatch } from "./types.js";

async function readPluginsAndData(
  sessionId: string,
  dispatch: SessionDispatch,
  isCurrent: () => boolean,
): Promise<void> {
  const loaded: { plugins?: api.SessionPlugin[] } = {};
  await refreshSessionResource(dispatch, ["plugins", sessionId], {
    isCurrent,
    read: () => api.listSessionPlugins(sessionId),
    apply: (res) => {
      loaded.plugins = [...res.items];
      dispatch({
        type: "LOAD_SESSION_PLUGINS",
        plugins: loaded.plugins,
        commands: [...res.commands],
        unavailable: res.unavailable,
      });
    },
  });
  if (!loaded.plugins || !isCurrent()) return;
  const activePlugins = loaded.plugins.filter((plugin) => plugin.active);
  await refreshSessionResource(dispatch, ["plugin-data", sessionId], {
    isCurrent,
    read: () => api.listSessionPluginData(sessionId),
    apply: (rows) => {
      const pluginData: PluginData = Object.create(null);
      for (const { id } of activePlugins) pluginData[id] = Object.create(null);
      for (const row of rows) {
        // The server lists active plugins only; a row for another plugin
        // would be a stale answer to an older plugin set.
        const namespaces = pluginData[row.pluginId];
        if (!namespaces) continue;
        (namespaces[row.namespace] ??= Object.create(null))[row.key] =
          row.value;
      }
      replaceSessionPluginData(sessionId, pluginData);
      dispatch({ type: "REPLACE_PLUGIN_DATA", pluginData });
    },
  });
}

/** Plugins + data, action kinds and suspensions — everything keyed to a tree position. */
export async function refreshSessionSideSlices(
  sessionId: string,
  dispatch: SessionDispatch,
  isCurrent: () => boolean,
): Promise<void> {
  await Promise.all([
    readPluginsAndData(sessionId, dispatch, isCurrent),
    refreshSessionActionKinds(dispatch, sessionId, isCurrent),
    refreshSessionResource(dispatch, ["suspensions", sessionId], {
      isCurrent,
      read: () => api.listSuspensions(sessionId),
      apply: (suspensions) =>
        dispatch({ type: "SET_SUSPENSIONS", suspensions }),
    }),
  ]);
}
