import {
  projectStoryOperationFailures,
  resolveAutoAdvanceLimit,
  resolveI18nText,
} from "@covel/shared";
import type { I18nText } from "@covel/shared";
import { sessionSaveName } from "@covel/shared/session";
import type {
  BrowserCheckpoint,
  MessageRecord as StoreMessageRecord,
  SessionRecord as StoreSessionRecord,
  WorldRecord as StoreWorldRecord,
} from "@covel/store/browser-sync";
import type {
  BoundWorldProjection,
  MessageRecord,
  SessionRecord,
  WorldRecord,
} from "../api.js";

export function toFrontendWorld(
  w: StoreWorldRecord & {
    publicContent?: WorldRecord["publicContent"];
  },
): WorldRecord {
  return {
    id: w.id,
    name: w.name as I18nText,
    description: w.description as I18nText,
    lore: w.lore as I18nText | undefined,
    locale: w.locale,
    tags: w.tags ? [...w.tags] : undefined,
    ...(w.currentRevisionId ? { currentRevisionId: w.currentRevisionId } : {}),
    ...(w.publicContent !== undefined
      ? { publicContent: w.publicContent }
      : {}),
    dimensions:
      w.dimensions ?? (w.metadata?.dimensions as WorldRecord["dimensions"]),
    metadata: w.metadata as WorldRecord["metadata"],
    createdAt: w.createdAt,
    updatedAt: w.updatedAt,
  };
}

export function toFrontendSession(
  s: StoreSessionRecord,
  worldRevisionId?: string,
): SessionRecord {
  return {
    id: s.id,
    ...sessionSaveName(s.metadata),
    autoAdvanceLimit: resolveAutoAdvanceLimit(s.metadata?.autoAdvanceLimit),
    worldId: s.worldId ?? "",
    ...(worldRevisionId ? { worldRevisionId } : {}),
    status: s.status,
    locale: s.locale,
    phase: s.phase,
    completedPlayerTurns: s.completedPlayerTurns,
    setupRuntimes: { ...s.setupRuntimes },
    seats: s.seats,
    activePlugins: s.activePlugins,
    runtimeModelOverrides: s.runtimeModelOverrides
      ? { ...s.runtimeModelOverrides }
      : undefined,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}

/**
 * Synthesize the strictly public bound-world projection from a local browser
 * checkpoint (`worldRevision` + `worldBinding`). Never reads `narratorContent`
 * or `hiddenContent`.
 */
export function boundWorldFromCheckpoint(
  checkpoint: Pick<BrowserCheckpoint, "worldRevision" | "worldBinding">,
): BoundWorldProjection | null {
  const { worldRevision: revision, worldBinding: binding } = checkpoint;
  if (!revision || !binding || revision.id !== binding.worldRevisionId) {
    return null;
  }
  const locale = binding.locale;
  const overlay =
    locale !== revision.defaultLocale
      ? revision.publicContent.localeOverlays[locale]
      : undefined;
  const { manifest, publicContent } = revision;
  return {
    id: binding.worldId,
    worldRevisionId: binding.worldRevisionId,
    name:
      overlay?.manifest?.name ??
      resolveI18nText(manifest.name, locale) ??
      revision.worldId,
    description:
      overlay?.manifest?.summary ??
      resolveI18nText(manifest.summary, locale) ??
      "",
    lore:
      binding.loreOverride !== undefined
        ? binding.loreOverride
        : (overlay?.lore ?? publicContent.lore),
    ...(manifest.tags ? { tags: [...manifest.tags] } : {}),
    locale,
    ...(manifest.cover ? { cover: manifest.cover } : {}),
    ...(manifest.accentColor ? { accentColor: manifest.accentColor } : {}),
    ...(manifest.themeMusic ? { themeMusic: manifest.themeMusic } : {}),
  };
}

export function toFrontendMessage(m: StoreMessageRecord): MessageRecord {
  const meta = (m.metadata ?? {}) as Record<string, unknown>;
  return {
    id: m.id,
    sessionId: m.sessionId,
    role: m.role as MessageRecord["role"],
    content: m.content,
    turnId: meta.turnId as string | undefined,
    runtimeId: meta.runtimeId as string | undefined,
    kind: meta.kind as string | undefined,
    block: meta.block as Record<string, unknown> | undefined,
    ...(Array.isArray(meta.segments)
      ? { segments: meta.segments as MessageRecord["segments"] }
      : {}),
    ...(Array.isArray(meta.actions)
      ? { actions: meta.actions as MessageRecord["actions"] }
      : {}),
    ...projectStoryOperationFailures({
      role: m.role,
      kind: meta.kind,
      operationFailures: meta.operationFailures,
    }),
    createdAt: m.createdAt,
  };
}
