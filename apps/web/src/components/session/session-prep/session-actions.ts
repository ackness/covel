import type * as api from "@/services/api.js";

export function removeSessionById(
  sessions: readonly api.SessionRecord[],
  sessionId: string,
): api.SessionRecord[] {
  return sessions.filter((session) => session.id !== sessionId);
}

export function startPluginsPayload(
  pluginIds: readonly string[],
): string[] | undefined {
  return pluginIds.length > 0 ? [...pluginIds] : undefined;
}
