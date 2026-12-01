import type { TFunction } from "i18next";
import type { SessionRecord } from "@/services/api.js";

const STATUS_KEYS = {
  active: "session.statusActive",
  paused: "session.statusPaused",
  ended: "session.statusEnded",
} as const;

export function sessionStatusLabel(
  t: TFunction,
  status: keyof typeof STATUS_KEYS,
): string {
  return t(STATUS_KEYS[status]);
}

export function sessionTurnLabel(t: TFunction, count: number): string {
  return t("session.turnCount", { count });
}

/** Label for resuming a session; one still in setup has no turn to name. */
export function sessionContinueLabel(t: TFunction, count: number): string {
  return count > 0 ? t("session.continueTurn", { count }) : t("session.resume");
}

export function formatSessionDate(value: string, locale: string): string {
  return new Date(value).toLocaleString(locale);
}

export function saveTitle(t: TFunction, session: SessionRecord): string {
  return (
    session.saveName ||
    t(session.forkOrigin ? "session.forkSave" : "session.originalSave", {
      id: session.id.slice(-8),
    })
  );
}

export function forkSourceLabel(
  t: TFunction,
  session: SessionRecord,
  saves: readonly SessionRecord[],
): string | undefined {
  const origin = session.forkOrigin;
  if (!origin) return;
  const parent = saves.find((save) => save.id === origin.parentSessionId);
  const turn = sessionTurnLabel(t, origin.completedPlayerTurns);
  return parent
    ? t("session.forkSource", { name: saveTitle(t, parent), turn })
    : t("session.forkSourceUnavailable", { turn });
}

export function sessionSaveLabel(
  t: TFunction,
  locale: string,
  session: SessionRecord,
  worldName?: string,
  name = session.saveName,
): string {
  return [
    worldName,
    name,
    sessionTurnLabel(t, session.completedPlayerTurns),
    formatSessionDate(session.createdAt, locale),
  ]
    .filter(Boolean)
    .join(" · ");
}
