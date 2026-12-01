import type { TFunction } from "i18next";
import { MAX_SAVE_NAME_LENGTH } from "@covel/shared/session";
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

/** Cut a string to at most `limit` UTF-16 code units without splitting a surrogate pair. */
function truncateCodeUnits(value: string, limit: number): string {
  if (value.length <= limit) return value;
  let end = limit;
  if (end > 0) {
    const last = value.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  }
  return value.slice(0, end);
}

export function suggestForkName(
  t: TFunction,
  parent: SessionRecord,
  saves: readonly SessionRecord[],
): string {
  const taken = new Set(
    saves
      .filter((save) => save.forkOrigin?.parentSessionId === parent.id)
      .map((save) => saveTitle(t, save)),
  );
  const parentTitle = saveTitle(t, parent);
  for (let number = 1; ; number++) {
    const suffix = t("session.forkNameSuffix", { number });
    const candidate =
      truncateCodeUnits(parentTitle, MAX_SAVE_NAME_LENGTH - suffix.length) +
      suffix;
    if (!taken.has(candidate)) return candidate;
  }
}

export function orderedSaveHistory(saves: readonly SessionRecord[]) {
  const ids = new Set(saves.map((save) => save.id));
  const children = new Map<string | null, SessionRecord[]>();
  for (const save of saves) {
    const parent = save.forkOrigin?.parentSessionId;
    const key = parent && ids.has(parent) ? parent : null;
    const group = children.get(key);
    if (group) group.push(save);
    else children.set(key, [save]);
  }
  const ordered: { session: SessionRecord; depth: number }[] = [];
  const visited = new Set<string>();
  const visit = (root: SessionRecord) => {
    const pending = [{ session: root, depth: 0 }];
    while (pending.length) {
      const entry = pending.pop()!;
      if (visited.has(entry.session.id)) continue;
      visited.add(entry.session.id);
      ordered.push(entry);
      const descendants = children.get(entry.session.id) ?? [];
      for (let i = descendants.length - 1; i >= 0; i--) {
        pending.push({ session: descendants[i]!, depth: entry.depth + 1 });
      }
    }
  };
  for (const root of children.get(null) ?? []) visit(root);
  // Even an inconsistent parent link must not make a playable save disappear.
  for (const save of saves) if (!visited.has(save.id)) visit(save);
  return ordered;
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
