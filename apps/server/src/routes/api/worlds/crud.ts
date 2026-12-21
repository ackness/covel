/**
 * World CRUD routes — list, get, create, partial update, delete.
 */

import {
  worldPublicContentSchema,
  worldNarratorContentSchema,
  worldHiddenContentSchema,
} from "@covel/shared/world-content";
import { z } from "zod";
import {
  publicWorldMetadata,
  currentRevision,
  editedPublication,
  savePublication,
} from "../../../world-data/v2-publisher.js";
import { worldDataImportNotices } from "../../../world-data/notices.js";
import { worldOperationLockId } from "../../../world-lifecycle.js";
import { Hono, type Context } from "hono";
import {
  summarizeWorld,
  worldCreateRequestSchema,
  worldPatchRequestSchema,
} from "@covel/shared";
import type { WorldRecord } from "@covel/store";
import { errorBody, readJsonBody } from "../../../api-error.js";
import { deleteWorldWithLifecycle } from "./delete-route.js";
import { withWritableWorld } from "./mutation-guard.js";
import {
  type WorldEnv,
  editedWorldMetadata,
  resolveWorldMetadata,
} from "./shared.js";
import { allowsAccess, requireAccess } from "../../../host-profile.js";
import { withWorldPackageUpdate } from "./package-update.js";

export const worldCrudRoutes = new Hono<WorldEnv>();

function redactWorldForResponse(
  c: Context<WorldEnv>,
  world: WorldRecord,
): WorldRecord {
  world = { ...world, metadata: publicWorldMetadata(world) };
  if (allowsAccess(c, "server.diagnostics")) return world;
  const storage = world.metadata?.storage;
  if (
    !storage ||
    typeof storage !== "object" ||
    Array.isArray(storage) ||
    !("path" in storage)
  ) {
    return world;
  }
  const { path: _omitted, ...publicStorage } = storage as Record<
    string,
    unknown
  >;
  return {
    ...world,
    metadata: {
      ...world.metadata,
      storage: publicStorage,
    },
  };
}

// GET /worlds — summaries; GET /worlds/:id returns the full record. The store
// reads whole rows (lore and metadata share them with the list fields), so the
// saving is the response, not the query.
worldCrudRoutes.get("/", async (c) => {
  const store = c.get("store");
  const worlds = await store.listWorlds();
  const items = [];
  for (const world of worlds) {
    items.push(
      summarizeWorld(
        redactWorldForResponse(
          c,
          await withWorldPackageUpdate(world, c.get("worldsDirs") ?? []),
        ),
      ),
    );
  }
  return c.json({ items });
});

const contentFields = z.strictObject({
  publicContent: worldPublicContentSchema.optional(),
  hiddenContent: worldHiddenContentSchema.optional(),
  narratorContent: worldNarratorContentSchema.optional(),
});
function splitContent(body: Record<string, unknown>) {
  const { publicContent, hiddenContent, narratorContent, ...fields } = body;
  return {
    fields,
    content: contentFields.safeParse({
      publicContent,
      hiddenContent,
      narratorContent,
    }),
  };
}
worldCrudRoutes.get("/:id/content", async (c) => {
  const denied = requireAccess(c, "world.write");
  if (denied) return denied;
  const store = c.get("store"),
    world = await store.getWorld(c.req.param("id"));
  if (!world) return c.json(errorBody("World not found"), 404);
  c.header("Cache-Control", "no-store");
  return c.json(await currentRevision(store, world, c.get("pluginRegistry")));
});

// GET /worlds/:id
worldCrudRoutes.get("/:id", async (c) => {
  const store = c.get("store");
  const id = c.req.param("id");
  const world = await store.getWorld(id);
  if (!world) {
    return c.json(errorBody("World not found"), 404);
  }
  return c.json(
    redactWorldForResponse(
      c,
      await withWorldPackageUpdate(world, c.get("worldsDirs") ?? []),
    ),
  );
});

// POST /worlds
worldCrudRoutes.post("/", async (c) => {
  const denied = requireAccess(c, "world.write");
  if (denied) return denied;
  const store = c.get("store");
  const parsed = await readJsonBody<Record<string, unknown>>(c);
  if (parsed instanceof Response) return parsed;
  const { fields, content } = splitContent(parsed.body);
  if (!content.success) return c.json(errorBody("Invalid world content"), 422);
  const validated = worldCreateRequestSchema.safeParse(fields);
  if (!validated.success) {
    return c.json(
      errorBody(validated.error.issues[0]?.message ?? "Invalid world request", {
        details: validated.error.issues,
      }),
      400,
    );
  }
  const body = { ...validated.data };
  const id = body.id ?? `world-${globalThis.crypto.randomUUID().slice(0, 8)}`;

  const now = new Date().toISOString();
  const metadataResult = resolveWorldMetadata(body);
  if (metadataResult.error) {
    return c.json(metadataResult.error.body, metadataResult.error.status);
  }
  const record: WorldRecord = {
    id,
    name: body.name,
    description: body.description ?? "",
    lore: body.lore,
    tags: body.tags,
    locale: body.locale,
    metadata: metadataResult.metadata,
    createdAt: body.createdAt ?? now,
    updatedAt: now,
  };

  const publication = await editedPublication(
    record,
    null,
    c.get("pluginRegistry"),
    content.data,
  ).catch(() => null);
  if (!publication) return c.json(errorBody("Invalid world content"), 422);
  if (
    !(await c
      .get("sessionLock")
      .withLock(worldOperationLockId(id), () =>
        savePublication(store, publication, true),
      ))
  ) {
    return c.json(
      errorBody("World already exists", { code: "world_already_exists" }),
      409,
    );
  }
  void c.get("appEvents")?.emit("WorldInstalled", {
    worldId: id,
    source: "api",
  });
  return c.json(redactWorldForResponse(c, publication.record), 201);
});

// PATCH /worlds/:id — partial update (overlay lore, tags, etc.)
worldCrudRoutes.patch("/:id", async (c) => {
  const denied = requireAccess(c, "world.write");
  if (denied) return denied;
  const store = c.get("store");
  const id = c.req.param("id");
  const parsed = await readJsonBody<Record<string, unknown>>(c);
  if (parsed instanceof Response) return parsed;
  const { fields, content } = splitContent(parsed.body);
  if (!content.success) return c.json(errorBody("Invalid world content"), 422);
  const validated = worldPatchRequestSchema.safeParse(fields);
  if (!validated.success) {
    return c.json(
      errorBody(validated.error.issues[0]?.message ?? "Invalid world patch", {
        details: validated.error.issues,
      }),
      400,
    );
  }
  const body = { ...validated.data };
  return withWritableWorld(c, id, async (existing) => {
    const now = new Date().toISOString();
    const metadataResult = resolveWorldMetadata(body, existing.metadata ?? {});
    if (metadataResult.error) {
      return c.json(metadataResult.error.body, metadataResult.error.status);
    }

    const updated: WorldRecord = {
      ...existing,
      name: body.name ?? existing.name,
      description: body.description ?? existing.description,
      lore: body.lore ?? existing.lore,
      tags: body.tags ?? existing.tags,
      locale: body.locale ?? existing.locale,
      metadata: editedWorldMetadata(existing, metadataResult.metadata),
      dimensions: metadataResult.metadata
        ?.dimensions as WorldRecord["dimensions"],
      updatedAt: now,
    };

    const previous = existing.currentRevisionId
      ? await store.getWorldRevision(existing.currentRevisionId)
      : null;
    if (existing.currentRevisionId && !previous)
      return c.json(errorBody("Missing world revision"), 409);
    const publication = await editedPublication(
      updated,
      previous,
      c.get("pluginRegistry"),
      content.data,
    ).catch(() => null);
    if (!publication) return c.json(errorBody("Invalid world content"), 422);
    await savePublication(store, publication);
    return c.json({
      ...redactWorldForResponse(
        c,
        await withWorldPackageUpdate(
          publication.record,
          c.get("worldsDirs") ?? [],
        ),
      ),
      reverseReferenceWarnings: worldDataImportNotices(publication.diagnostics),
    });
  });
});

// DELETE /worlds/:id
worldCrudRoutes.delete("/:id", deleteWorldWithLifecycle);
