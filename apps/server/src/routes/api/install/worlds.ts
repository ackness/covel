/**
 * World install route.
 *
 * POST /api/install/world — multipart (field `file`), accepts a .zip containing
 *   world.yaml + WORLD.md at the root. Extracts to the user worlds dir and
 *   returns `{ ok, id, restartRequired: false }` after activating the world.
 */

import { worldOperationLockId } from "../../../world-lifecycle.js";
import path from "node:path";
import { rm } from "node:fs/promises";
import { loadWorldForPublication } from "../../../world-seed-loader.js";
import { savePublication } from "../../../world-data/v2-publisher.js";
import { Hono, type Context } from "hono";
import { resolveUserResourceDirs } from "../../../lib/user-resource-dirs.js";
import { parse as parseYaml } from "yaml";
import { errorBody } from "../../../api-error.js";
import {
  formatValidationErrors,
  validateWorldManifest,
  type WorldManifest,
} from "@covel/shared";
import {
  SAFE_WORLD_ID_RE,
  SAFE_WORLD_ID_DESC,
} from "../../../lib/validators.js";
import {
  assertNoReservedInstallFiles,
  collectUpload,
  errorResponse,
  httpError,
  isBlobLike,
  materializeEntries,
  readAllEntries,
  rejectByContentLength,
  type ExtractedEntry,
} from "./shared.js";
import { requireAccess } from "../../../host-profile.js";

export const worldInstallRoutes = new Hono();

interface WorldManifestSummary {
  readonly worldId: string;
  /** `world.yaml` as the loader reads it: fields it does not know left out. */
  readonly manifest: WorldManifest;
}

function findWorldYaml(
  entries: readonly ExtractedEntry[],
): ExtractedEntry | null {
  return entries.find((e) => e.relativePath === "world.yaml") ?? null;
}

/**
 * Check a world package and name it. A `world.yaml` without `id` takes
 * `packageName`: the directory or file the package came in, as a world in a
 * worlds directory takes the name of its directory.
 */
export function validateWorldBundle(
  entries: readonly ExtractedEntry[],
  packageName?: string,
): WorldManifestSummary {
  assertNoReservedInstallFiles(entries);
  const yamlEntry = findWorldYaml(entries);
  if (!yamlEntry) {
    throw httpError(400, "world.yaml not found at zip root");
  }

  let raw: unknown;
  try {
    raw = parseYaml(yamlEntry.content.toString("utf-8"));
  } catch (parseErr) {
    throw httpError(
      400,
      `world.yaml parse error: ${(parseErr as Error).message}`,
    );
  }

  const result = validateWorldManifest(raw, { ignoreUnknownRootFields: true });
  if (!result.valid) {
    throw httpError(
      400,
      `invalid world.yaml:\n${formatValidationErrors(result.errors ?? [])}`,
    );
  }

  const manifest = result.data as WorldManifest;
  if (manifest.id === undefined) {
    if (!packageName || !SAFE_WORLD_ID_RE.test(packageName))
      throw httpError(
        400,
        `world.yaml has no \`id\`, and the package name "${packageName ?? ""}" cannot be one: add an \`id\` that matches ${SAFE_WORLD_ID_DESC}`,
      );
    return { worldId: packageName, manifest };
  }
  if (typeof manifest.id !== "string" || !SAFE_WORLD_ID_RE.test(manifest.id)) {
    throw httpError(400, `world.yaml \`id\` must match ${SAFE_WORLD_ID_DESC}`);
  }

  return { worldId: manifest.id, manifest };
}

worldInstallRoutes.post("/world", async (c) => {
  const denied = requireAccess(c, "world.write");
  if (denied) return denied;
  try {
    const tooLarge = rejectByContentLength(c.req.header("content-length"));
    if (tooLarge) throw tooLarge;

    const form = await c.req.formData();
    const file = form.get("file");
    if (!isBlobLike(file)) {
      return c.json(errorBody('multipart field "file" is required'), 400);
    }

    const buffer = await collectUpload(file);
    const entries = await readAllEntries(
      buffer,
      "/covel-world-install-sentinel",
    );
    // A world without `id` is named by its file: `my-world.zip` → `my-world`.
    const fileName =
      "name" in file && typeof file.name === "string"
        ? path.parse(file.name).name
        : undefined;
    const summary = validateWorldBundle(entries, fileName);

    await activateWorldPackage(c, summary.worldId, entries);
    void c.get("appEvents")?.emit("WorldInstalled", {
      worldId: summary.worldId,
      source: "upload",
    });

    return c.json(
      {
        ok: true,
        kind: "world",
        id: summary.worldId,
        restartRequired: false,
      },
      201,
    );
  } catch (err) {
    const { status, body } = errorResponse(err);
    return c.json(body, status as 400 | 409 | 413 | 500);
  }
});

/** Install files and the database record under the world's existing write lock. */
export async function activateWorldPackage(
  c: Context,
  id: string,
  entries: readonly ExtractedEntry[],
) {
  const root = resolveUserResourceDirs().worlds;
  const finalDir = path.join(root, id);
  await c.get("sessionLock").withLock(worldOperationLockId(id), async () => {
    if (await c.get("store").getWorld(id))
      throw httpError(409, "World already exists");
    await materializeEntries(finalDir, entries);
    try {
      const publication = await loadWorldForPublication(finalDir, {
        registry: c.get("pluginRegistry"),
        source: "generated-file",
        storage: {
          scope: "server",
          backend: "file",
          path: root,
          durable: true,
        },
      }).catch((error: unknown) => {
        throw httpError(
          400,
          error instanceof Error ? error.message : String(error),
        );
      });
      if (
        !(await savePublication(c.get("store"), publication, true).catch(() => {
          throw httpError(
            500,
            "World activation failed; please retry the upload",
          );
        }))
      )
        throw httpError(409, "World already exists");
    } catch (error) {
      await rm(finalDir, { recursive: true, force: true });
      throw error;
    }
  });
}
