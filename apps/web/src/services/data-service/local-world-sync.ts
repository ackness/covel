import {
  DEFAULT_LOCALE,
  DIMENSION_CONTRACT,
  WORLD_LOCALIZED_TEXT_KEY,
  resolveI18nText,
  type I18nText,
  type WorldCreateRequest,
  type WorldDimensions,
  type WorldPatchRequest,
} from "@covel/shared";
import type {
  WorldPublicContent,
  WorldPublicLocaleOverlay,
} from "@covel/shared/world-content";
import type { WorldRecord } from "@covel/store/browser-sync";
import i18n from "i18next";
import * as api from "../api.js";
import { ApiError, isNotFound } from "../api/request.js";
import { getSharedServerInfo } from "../api/health.js";
import { getOperatorToken } from "../session-credentials.js";

type WorldWithPublicContent = WorldRecord & {
  publicContent?: WorldPublicContent;
};

export interface WorldPublicContentSyncInput {
  readonly locale?: string;
  readonly name?: I18nText;
  readonly description?: I18nText;
  readonly lore?: I18nText;
  /** When defined (including `{}`), replaces `world.dimensions@1` records. */
  readonly dimensions?: WorldDimensions;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Reconcile a browser world's `publicContent` payload with top-level edits so
 * local storage and server sync share one authoritative content state.
 */
export function syncWorldPublicContent(
  current: WorldPublicContent,
  input: WorldPublicContentSyncInput,
): WorldPublicContent {
  const next: WorldPublicContent = structuredClone(current);
  const defaultLocale = input.locale ?? DEFAULT_LOCALE;
  delete next.localeOverlays[defaultLocale];

  const ensureOverlay = (locale: string): WorldPublicLocaleOverlay => {
    const existing = next.localeOverlays[locale];
    if (existing) return existing;
    const created: WorldPublicLocaleOverlay = { locale };
    next.localeOverlays[locale] = created;
    return created;
  };

  if (input.lore !== undefined) {
    if (typeof input.lore === "string") {
      next.lore = input.lore;
    } else {
      const resolved = resolveI18nText(input.lore, defaultLocale);
      if (resolved !== undefined) next.lore = resolved;
      for (const [loc, text] of Object.entries(input.lore)) {
        if (loc !== defaultLocale && typeof text === "string") {
          ensureOverlay(loc).lore = text;
        }
      }
    }
  }

  if (isPlainRecord(input.name)) {
    for (const [loc, text] of Object.entries(input.name)) {
      if (loc !== defaultLocale && typeof text === "string") {
        const overlay = ensureOverlay(loc);
        overlay.manifest = { ...overlay.manifest, name: text };
      }
    }
  }

  if (isPlainRecord(input.description)) {
    for (const [loc, text] of Object.entries(input.description)) {
      if (loc !== defaultLocale && typeof text === "string") {
        const overlay = ensureOverlay(loc);
        overlay.manifest = { ...overlay.manifest, summary: text };
      }
    }
  }

  const localized = input.metadata?.[WORLD_LOCALIZED_TEXT_KEY];
  if (isPlainRecord(localized)) {
    for (const field of ["name", "description", "lore"] as const) {
      const map = localized[field];
      if (!isPlainRecord(map)) continue;
      for (const [loc, text] of Object.entries(map)) {
        if (typeof text !== "string") continue;
        if (loc === defaultLocale) {
          if (field === "lore" && input.lore === undefined) next.lore = text;
        } else {
          const overlay = ensureOverlay(loc);
          if (field === "lore") overlay.lore = text;
          else if (field === "name")
            overlay.manifest = { ...overlay.manifest, name: text };
          else overlay.manifest = { ...overlay.manifest, summary: text };
        }
      }
    }
  }

  if (input.dimensions !== undefined) {
    const remaining = new Map(Object.entries(input.dimensions));
    next.records = next.records.filter((record) => {
      if (record.contract !== DIMENSION_CONTRACT) return true;
      const value = remaining.get(record.key);
      if (!value) return false;
      remaining.delete(record.key);
      record.value = structuredClone(
        value,
      ) as unknown as WorldPublicContent["records"][number]["value"];
      return true;
    });
    for (const [key, value] of remaining) {
      next.records.push({
        contract: DIMENSION_CONTRACT,
        key,
        value: structuredClone(
          value,
        ) as unknown as WorldPublicContent["records"][number]["value"],
        visibility: "public",
      });
    }
    for (const overlay of Object.values(next.localeOverlays)) {
      const group = overlay.records?.[DIMENSION_CONTRACT];
      if (!group) continue;
      for (const key of Object.keys(group)) {
        if (!Object.hasOwn(input.dimensions, key)) delete group[key];
      }
      if (Object.keys(group).length === 0) {
        delete overlay.records![DIMENSION_CONTRACT];
        if (Object.keys(overlay.records!).length === 0) {
          delete overlay.records;
        }
      }
    }
  }

  return next;
}

export function usesReadOnlyCatalog(): boolean {
  return getSharedServerInfo() !== null && !getOperatorToken();
}

export const BROWSER_WORLD_STORAGE = {
  scope: "browser",
  backend: "indexeddb",
  durable: true,
} as const;

export function isBrowserWorldMirror(world: {
  metadata?: Readonly<Record<string, unknown>>;
}): boolean {
  const { source, storage } = world.metadata ?? {};
  return (
    source === "browser-indexeddb" ||
    (typeof storage === "object" &&
      storage !== null &&
      "scope" in storage &&
      storage.scope === BROWSER_WORLD_STORAGE.scope)
  );
}

function serverWorldRequest(
  world: WorldWithPublicContent,
): WorldCreateRequest & { publicContent?: WorldPublicContent } {
  const hasDimensions =
    world.dimensions !== undefined ||
    Object.hasOwn(world.metadata ?? {}, "dimensions");
  const dimensions = hasDimensions
    ? ((world.dimensions ?? world.metadata?.dimensions) as
        | WorldDimensions
        | undefined)
    : undefined;
  const publicContent = world.publicContent
    ? syncWorldPublicContent(world.publicContent, {
        locale: world.locale,
        name: world.name as I18nText,
        description: world.description as I18nText,
        lore: world.lore as I18nText | undefined,
        dimensions,
        metadata: world.metadata,
      })
    : undefined;
  return {
    id: world.id,
    name: resolveI18nText(world.name, i18n.language) || world.id,
    description: resolveI18nText(world.description, i18n.language) ?? undefined,
    lore: world.lore
      ? (resolveI18nText(world.lore, i18n.language) ?? undefined)
      : undefined,
    tags: world.tags ? [...world.tags] : undefined,
    locale: world.locale,
    dimensions: world.dimensions,
    metadata: world.metadata ? { ...world.metadata } : undefined,
    ...(publicContent !== undefined ? { publicContent } : {}),
    createdAt: world.createdAt,
  };
}

function serverWorldPatch(
  world: WorldWithPublicContent,
): WorldPatchRequest & { publicContent?: WorldPublicContent } {
  const {
    id: _id,
    createdAt: _createdAt,
    ...patch
  } = serverWorldRequest(world);
  return patch;
}

/** Keep browser locale maps intact while using resolved strings on the wire. */
export function serverCheckpointWorld(world: WorldRecord): WorldRecord {
  const input = serverWorldRequest(world);
  return {
    id: input.id ?? world.id,
    name: input.name,
    description: input.description ?? "",
    lore: input.lore,
    tags: input.tags,
    locale: input.locale,
    dimensions: input.dimensions as WorldRecord["dimensions"],
    metadata: input.metadata,
    createdAt: input.createdAt ?? world.createdAt,
    updatedAt: world.updatedAt,
  };
}

async function createServerWorldMirror(world: WorldRecord): Promise<void> {
  const input = serverWorldRequest(world);
  await api.createWorld({
    ...input,
    metadata: { ...input.metadata, storage: BROWSER_WORLD_STORAGE },
  });
}

/** Prepare the world for planning or restoring a browser session. */
export async function syncWorldToServer(world: WorldRecord): Promise<void> {
  try {
    await api.getWorld(world.id, { silentErrors: true });
  } catch (error) {
    if (!isNotFound(error)) throw error;
    await createServerWorldMirror(world);
    return;
  }

  if (usesReadOnlyCatalog()) return;
  try {
    await api.updateWorld(world.id, serverWorldPatch(world), {
      silentStatuses: [401],
    });
  } catch (error) {
    // Shared deployments let session owners use an existing catalog world.
    // Only an operator may change it; checkpoint hydration preserves that row.
    if (
      error instanceof ApiError &&
      error.status === 401 &&
      error.code === "operator_token_required"
    ) {
      return;
    }
    if (isNotFound(error)) {
      await createServerWorldMirror(world);
      return;
    }
    throw error;
  }
}
