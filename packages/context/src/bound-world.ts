import { resolveI18nText } from "@covel/shared";
import {
  WORLD_PUBLIC_METADATA_ALLOWLIST,
  type SessionWorldBindingRecord,
  type WorldRevisionRecord,
} from "@covel/shared/world-content";
import type { WorldRecord } from "./store-records.js";

export interface BoundWorldReader {
  getSessionWorldBinding?(
    sessionId: string,
  ): Promise<SessionWorldBindingRecord | null>;
  getWorldRevision?(id: string): Promise<WorldRevisionRecord | null>;
}
export async function readBoundWorld(
  store: BoundWorldReader,
  sessionId: string,
) {
  const binding = await store.getSessionWorldBinding?.(sessionId);
  if (!binding) return null;
  const revision = await store.getWorldRevision?.(binding.worldRevisionId);
  if (!revision || revision.worldId !== binding.worldId)
    throw new Error("Session world revision unavailable");
  return { binding, revision };
}

export function boundNarratorLore(
  bound: NonNullable<Awaited<ReturnType<typeof readBoundWorld>>>,
) {
  const narrator = bound.revision.narratorContent;
  return narrator.localeOverlays[bound.binding.locale] ?? narrator.lore;
}

export function publicBoundWorld(
  binding: SessionWorldBindingRecord,
  revision: WorldRevisionRecord,
): WorldRecord {
  const { manifest, publicContent } = revision;
  const { locale } = binding;
  const overlay = publicContent.localeOverlays[locale];
  const metadata = Object.fromEntries(
    WORLD_PUBLIC_METADATA_ALLOWLIST.flatMap((key) =>
      Object.hasOwn(manifest, key)
        ? [[key, manifest[key as keyof typeof manifest]]]
        : [],
    ),
  );
  return {
    id: binding.worldId,
    name:
      overlay?.manifest?.name ?? resolveI18nText(manifest.name, locale) ?? "",
    description:
      overlay?.manifest?.summary ??
      resolveI18nText(manifest.summary, locale) ??
      "",
    lore: binding.loreOverride ?? overlay?.lore ?? publicContent.lore,
    tags: manifest.tags,
    locale,
    createdAt: revision.createdAt,
    metadata: {
      ...metadata,
      availableLocales: revision.availableLocales,
      pluginPitch: overlay?.manifest?.pluginPitch ?? manifest.pluginPitch,
    },
  };
}
