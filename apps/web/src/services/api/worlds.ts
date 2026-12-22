import { z } from "zod";
import { parseJsonSseData, readSseStream } from "../sse.js";
import {
  i18nTextSchema,
  worldCreateRequestSchema,
  worldPatchRequestSchema,
  worldPluginPlanSchema,
  worldSummarySchema,
  worldWireRecordSchema,
  type WorldCreationBrief,
  type WorldCreateRequest,
  type WorldDataImportNotice,
  type WorldGenerationPart,
  type WorldPatchRequest,
  type WorldPluginPlan,
  type WorldWireRecord,
} from "@covel/shared";
import {
  worldPublicContentSchema,
  worldRevisionRecordSchema,
  type WorldHiddenContent,
  type WorldNarratorContent,
  type WorldPublicContent,
  type WorldRevisionRecord,
} from "@covel/shared/world-content";
import { request, requestResponse, type RequestOptions } from "./request.js";
import { getSettings } from "@/settings/store";
import { WORLD_AUTHORING_IDLE_TIMEOUT_SETTING } from "@/settings/registry/core.js";
import { pruneMissingSessionCredentials } from "./session-credential-cleanup.js";
import { ignoreError } from "../../lib/ignore-error.js";
import type {
  GeneratedWorldSaveTarget,
  WorldDataPreflightResponse,
  WorldRecord,
  WorldSummary,
} from "./types.js";

// -- World API ------------------------------------------------------

const reverseReferenceWarningSchema: z.ZodType<WorldDataImportNotice> =
  z.object({
    level: z.enum(["warning", "error"]),
    sourceId: z.string().optional(),
    publicLabel: z.string().optional(),
    code: z.string().optional(),
    message: z.string(),
  });

/** Map the shared wire contract into the frontend's local-domain shape. */
function mapWorldRecord(value: unknown): WorldRecord {
  const raw =
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  const {
    publicContent: rawPublicContent,
    reverseReferenceWarnings: rawReverseReferenceWarnings,
    ...wire
  } = raw ?? {};
  const w = worldWireRecordSchema.parse(raw ? wire : value) as WorldWireRecord;
  const publicContent =
    rawPublicContent !== undefined
      ? worldPublicContentSchema.safeParse(rawPublicContent)
      : undefined;
  const reverseReferenceWarnings =
    rawReverseReferenceWarnings !== undefined
      ? z
          .array(reverseReferenceWarningSchema)
          .safeParse(rawReverseReferenceWarnings)
      : undefined;
  const meta = w.metadata;
  return {
    ...w,
    ...(publicContent?.success ? { publicContent: publicContent.data } : {}),
    ...(reverseReferenceWarnings?.success
      ? { reverseReferenceWarnings: reverseReferenceWarnings.data }
      : {}),
    dimensions: (w.dimensions ?? meta?.dimensions) as WorldRecord["dimensions"],
    metadata: meta ? { ...meta } : undefined,
    tags: w.tags ? [...w.tags] : undefined,
  };
}

/** Every world as a summary; the full record is `getWorld`. */
type WorldReadOptions = Pick<
  RequestOptions,
  "silentErrors" | "retry" | "signal"
>;

export async function listWorlds(
  options?: WorldReadOptions,
): Promise<WorldSummary[]> {
  const res = await request<{ items: unknown[] }>("/api/worlds", options);
  return res.items.map((item) => {
    const w = worldSummarySchema.parse(item);
    return {
      ...w,
      metadata: w.metadata ? { ...w.metadata } : undefined,
      tags: w.tags ? [...w.tags] : undefined,
    };
  });
}

export async function getWorld(
  id: string,
  options?: WorldReadOptions,
): Promise<WorldRecord> {
  const raw = await request<unknown>(
    `/api/worlds/${encodeURIComponent(id)}`,
    options,
  );
  return mapWorldRecord(raw);
}

/**
 * Author-only raw current `WorldRevisionRecord` (including `publicContent`,
 * `narratorContent`, and `hiddenContent`). Requires `world.write`.
 */
export async function getWorldContent(
  id: string,
  options?: WorldReadOptions,
): Promise<WorldRevisionRecord> {
  return request(`/api/worlds/${encodeURIComponent(id)}/content`, {
    ...options,
    operatorAuth: true,
    schema: worldRevisionRecordSchema,
  });
}

/** A path on this server; never a URL that names another host. */
const serverPathSchema = z
  .string()
  .refine((value) => value.startsWith("/") && !value.startsWith("//"));

const worldGallerySchema = z.object({
  // The music `world.yaml` names for the world list, when it can be played.
  themeMusic: z.object({ url: serverPathSchema, mime: z.string() }).optional(),
  items: z.array(
    z.object({
      id: z.string(),
      source: z.string(),
      url: serverPathSchema,
      width: z.number().positive(),
      height: z.number().positive(),
      // From the package's gallery file; absent for a package without one.
      kind: z
        .enum(["hero", "map", "scene", "still", "portrait"])
        .optional()
        .catch(undefined),
      name: i18nTextSchema.optional(),
      description: i18nTextSchema.optional(),
      background: i18nTextSchema.optional(),
      location: i18nTextSchema.optional(),
    }),
  ),
});

/** What a world package shows before a session exists: its images, its theme. */
export type WorldGallery = z.infer<typeof worldGallerySchema>;
/** One image a world package ships. */
export type WorldGalleryItem = WorldGallery["items"][number];

/** A world kept only in this browser has no package: it answers with no images. */
export async function getWorldGallery(
  worldId: string,
  signal?: AbortSignal,
): Promise<WorldGallery> {
  return request(`/api/worlds/${encodeURIComponent(worldId)}/gallery`, {
    signal,
    silentErrors: true,
    schema: worldGallerySchema,
  });
}

export async function getWorldPluginPlan(
  worldId: string,
  options?: { silentErrors?: boolean },
): Promise<WorldPluginPlan> {
  return request(`/api/worlds/${encodeURIComponent(worldId)}/plugin-plan`, {
    ...options,
    schema: worldPluginPlanSchema,
  });
}

export type WorldContentDomainsPatch = {
  publicContent?: WorldPublicContent;
  hiddenContent?: WorldHiddenContent;
  narratorContent?: WorldNarratorContent;
};

export async function createWorld(
  input: WorldCreateRequest & WorldContentDomainsPatch,
): Promise<WorldRecord> {
  const { publicContent, hiddenContent, narratorContent, ...fields } = input;
  const body = {
    ...worldCreateRequestSchema.parse(fields),
    ...(publicContent !== undefined ? { publicContent } : {}),
    ...(hiddenContent !== undefined ? { hiddenContent } : {}),
    ...(narratorContent !== undefined ? { narratorContent } : {}),
  };
  const raw = await request<unknown>("/api/worlds", {
    method: "POST",
    body: JSON.stringify(body),
    operatorAuth: true,
  });
  return mapWorldRecord(raw);
}

export async function updateWorld(
  id: string,
  patch: WorldPatchRequest & WorldContentDomainsPatch,
  options?: { silentStatuses?: readonly number[] },
): Promise<WorldRecord> {
  const { publicContent, hiddenContent, narratorContent, ...fields } = patch;
  const body = {
    ...worldPatchRequestSchema.parse(fields),
    ...(publicContent !== undefined ? { publicContent } : {}),
    ...(hiddenContent !== undefined ? { hiddenContent } : {}),
    ...(narratorContent !== undefined ? { narratorContent } : {}),
  };
  const raw = await request<unknown>(`/api/worlds/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(body),
    operatorAuth: true,
    silentStatuses: options?.silentStatuses,
  });
  return mapWorldRecord(raw);
}

/**
 * Replace a world edited in the app with what its package files hold now.
 * The edits are gone; package reloads follow the files again.
 */
export async function restoreWorldPackage(id: string): Promise<WorldRecord> {
  const raw = await request<unknown>(
    `/api/worlds/${encodeURIComponent(id)}/restore-package`,
    { method: "POST", body: "{}", operatorAuth: true },
  );
  return mapWorldRecord(raw);
}

export async function deleteWorld(id: string): Promise<void> {
  try {
    await request<unknown>(`/api/worlds/${encodeURIComponent(id)}`, {
      method: "DELETE",
      operatorAuth: true,
    });
  } finally {
    await pruneMissingSessionCredentials().catch(
      ignoreError("clean session credentials after world deletion"),
    );
  }
}

export async function preflightWorldData(
  worldId: string,
  body: {
    plugins?: string[];
    sessionId?: string;
    excludedPlugins?: string[];
    packId?: string;
    locale?: string;
  },
): Promise<WorldDataPreflightResponse> {
  return request<WorldDataPreflightResponse>(
    `/api/worlds/${encodeURIComponent(worldId)}/world-data/preflight`,
    {
      method: "POST",
      body: JSON.stringify(body),
      silentErrors: true,
      sessionId: body.sessionId,
    },
  );
}

// -- Dimension Import/Export ------------------------------------------

/** Export world dimensions as a downloadable YAML file. */
export function exportDimensionsUrl(
  worldId: string,
  format: "yaml" | "json" = "yaml",
): string {
  return `/api/worlds/${encodeURIComponent(worldId)}/dimensions/export?format=${format}`;
}

/** Import dimensions into a world (full replace). */
export async function importDimensions(
  worldId: string,
  dimensions: Record<string, unknown>,
): Promise<WorldRecord> {
  const raw = await request<unknown>(
    `/api/worlds/${encodeURIComponent(worldId)}/dimensions/import`,
    {
      method: "POST",
      body: JSON.stringify({ dimensions }),
      operatorAuth: true,
    },
  );
  return mapWorldRecord(raw);
}

// -- AI World Generation -------------------------------------------

export interface GenerateWorldProgress {
  type: "progress";
  phase: "generating" | "validating" | "saving";
  /** While generating: every part of the world and how far each one is. */
  parts?: readonly WorldGenerationPart[];
}

export interface GenerateWorldDone {
  type: "done";
  world: WorldRecord;
  /** How the world falls short of the brief; absent when it does not. */
  warnings?: readonly string[];
}

export interface GenerateWorldError {
  type: "error";
  message: string;
  /** The model stayed silent for the whole wait the player has set. */
  code?: "model_idle_timeout";
}

/**
 * How long the server waits for the next output of the model, as the player
 * set it. It goes with every request that has a model write a world.
 */
function authoringIdleTimeoutMs(): number {
  return getSettings().get<number>(WORLD_AUTHORING_IDLE_TIMEOUT_SETTING) * 1000;
}

/** Plugin-owned content the world generator can produce for the loaded plugins. */
export interface GeneratableWorldContent {
  readonly contract: string;
  readonly title: string;
  readonly description?: string;
  readonly selectedByDefault: boolean;
}

/** A plugin pack of the server's catalogue that a world can be made for. */
export interface WorldGenerationPack {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
}

/** What the world generator offers for the server's plugins and packs. */
export interface WorldGenerationChoices {
  /** Plugin content a generated world may include. */
  readonly content: GeneratableWorldContent[];
  /** The packs a world can be made for, in the catalogue's order. */
  readonly packs: WorldGenerationPack[];
}

/**
 * List what a generated world may be made for and include. Both lists come
 * from the server: the content from the plugins' own authoring declarations,
 * the packs from its pack catalogue, so they change with what is installed.
 */
export async function listWorldGenerationChoices(
  locale: string,
): Promise<WorldGenerationChoices> {
  const surface = await request<{ contracts?: unknown; packs?: unknown }>(
    `/api/framework/authoring?locale=${encodeURIComponent(locale)}`,
    { silentErrors: true },
  );
  return {
    content: generatableContent(surface.contracts),
    packs: generationPacks(surface.packs),
  };
}

function generationPacks(value: unknown): WorldGenerationPack[] {
  if (!Array.isArray(value)) return [];
  const result: WorldGenerationPack[] = [];
  for (const item of value as Record<string, unknown>[]) {
    if (
      !item ||
      typeof item.id !== "string" ||
      typeof item.label !== "string" ||
      result.some((known) => known.id === item.id)
    )
      continue;
    result.push({
      id: item.id,
      label: item.label,
      ...(typeof item.description === "string"
        ? { description: item.description }
        : {}),
    });
  }
  return result;
}

function generatableContent(value: unknown): GeneratableWorldContent[] {
  if (!Array.isArray(value)) return [];
  const result: GeneratableWorldContent[] = [];
  for (const item of value as Record<string, unknown>[]) {
    if (
      !item ||
      typeof item.contract !== "string" ||
      typeof item.title !== "string" ||
      (item.generate !== "offer" && item.generate !== "default") ||
      result.some((known) => known.contract === item.contract)
    )
      continue;
    result.push({
      contract: item.contract,
      title: item.title,
      // `summary` is written for players and localized; the namespace's
      // technical description is not shown here.
      ...(typeof item.summary === "string"
        ? { description: item.summary }
        : {}),
      selectedByDefault: item.generate === "default",
    });
  }
  return result;
}

export type GenerateWorldEvent =
  GenerateWorldProgress | GenerateWorldDone | GenerateWorldError;

/**
 * Generate a world via AI from a text prompt.
 * Returns an AbortController to cancel the stream.
 */
export function generateWorld(
  prompt: string,
  locale: string,
  onEvent: (event: GenerateWorldEvent) => void,
  onError?: (err: Error) => void,
  onDone?: () => void,
  options?: {
    saveTarget?: GeneratedWorldSaveTarget;
    brief?: WorldCreationBrief;
  },
): AbortController {
  const controller = new AbortController();

  (async () => {
    try {
      const res = await requestResponse("/api/ai/generate-world", {
        method: "POST",
        body: JSON.stringify({
          concept: prompt,
          locale,
          saveTarget: options?.saveTarget,
          brief: options?.brief,
          idleTimeoutMs: authoringIdleTimeoutMs(),
        }),
        signal: controller.signal,
        operatorAuth: true,
      });

      await readSseStream({
        response: res,
        signal: controller.signal,
        parse: parseJsonSseData<GenerateWorldEvent>,
        onMessage: onEvent,
      });

      onDone?.();
    } catch (err) {
      if ((err as Error).name !== "AbortError") {
        onError?.(err instanceof Error ? err : new Error(String(err)));
      }
    }
  })();

  return controller;
}

/**
 * Change a world that was created in the app, by a request in the player's
 * words. The server streams the same events as `generateWorld`.
 *
 * `world` is the record of a world that only this browser holds: the server
 * revises it and stores nothing.
 */
export function reviseWorld(
  worldId: string,
  instruction: string,
  onEvent: (event: GenerateWorldEvent) => void,
  onError?: (err: Error) => void,
  options?: { world?: WorldRecord },
): AbortController {
  const controller = new AbortController();

  (async () => {
    try {
      const res = await requestResponse("/api/ai/revise-world", {
        method: "POST",
        body: JSON.stringify({
          worldId,
          instruction,
          ...(options?.world ? { world: options.world } : {}),
          idleTimeoutMs: authoringIdleTimeoutMs(),
        }),
        signal: controller.signal,
        operatorAuth: true,
      });
      await readSseStream({
        response: res,
        signal: controller.signal,
        parse: parseJsonSseData<GenerateWorldEvent>,
        onMessage: onEvent,
      });
    } catch (err) {
      if ((err as Error).name !== "AbortError") {
        onError?.(err instanceof Error ? err : new Error(String(err)));
      }
    }
  })();

  return controller;
}

export type TranslateWorldEvent =
  | {
      type: "progress";
      step: "glossary" | "names" | "texts" | "long texts";
      done: number;
      total: number;
    }
  | {
      type: "done";
      world: WorldRecord;
      total: number;
      translated: number;
      failed: number;
    }
  | { type: "error"; message: string };

/**
 * Add an edition of a world in `locale`, written by the configured model.
 * The server writes locale files beside the world's own and streams progress.
 */
export function translateWorld(
  worldId: string,
  locale: string,
  onEvent: (event: TranslateWorldEvent) => void,
  onError?: (err: Error) => void,
): AbortController {
  const controller = new AbortController();

  (async () => {
    try {
      const res = await requestResponse(
        `/api/worlds/${encodeURIComponent(worldId)}/translate`,
        {
          method: "POST",
          body: JSON.stringify({
            locale,
            idleTimeoutMs: authoringIdleTimeoutMs(),
          }),
          signal: controller.signal,
          operatorAuth: true,
        },
      );
      await readSseStream({
        response: res,
        signal: controller.signal,
        parse: parseJsonSseData<TranslateWorldEvent>,
        onMessage: onEvent,
      });
    } catch (err) {
      if ((err as Error).name !== "AbortError") {
        onError?.(err instanceof Error ? err : new Error(String(err)));
      }
    }
  })();

  return controller;
}
