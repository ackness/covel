import type { DebugView } from "./-debug-page-model.js";

interface DebugSearchParams {
  sid?: string;
  view?: DebugView;
  pluginId?: string;
}

export function validateDebugSearch(
  search: Record<string, unknown>,
): DebugSearchParams {
  const view =
    search.view === "traces" ||
    search.view === "data" ||
    search.view === "cost" ||
    search.view === "plugins"
      ? search.view
      : undefined;
  return {
    sid: typeof search.sid === "string" ? search.sid : undefined,
    view,
    pluginId:
      view === "plugins" && typeof search.pluginId === "string"
        ? search.pluginId
        : undefined,
  };
}
