import { readGeneratedWorldMarker } from "@covel/create";
import { worldPackageDigest } from "./world-data/package-digest.js";
import { readReceipt } from "./routes/api/install/package-files.js";
import type { SessionLock } from "./lib/session-lock.js";
import { isWorldDeleting, worldOperationLockId } from "./world-lifecycle.js";
import { access, readdir } from "node:fs/promises";
import path from "node:path";
import type { DataStore, WorldRecord } from "@covel/store";
import { resolveContainedPath } from "./world-data/safe-path.js";
import { readWorldManifest } from "./world-data/session-import/utils.js";
import {
  buildPublication,
  savePublication,
} from "./world-data/v2-publisher.js";
import { readWorldPackage } from "./world-data/v2-reader.js";
import type { PluginCatalogue } from "./world-data/validate-world-package.js";

export async function loadWorldForPublication(
  worldDir: string,
  options: {
    tolerateAccent?: boolean;
    registry?: PluginCatalogue;
    source?: string;
    storage?: Record<string, unknown>;
    covelHome?: string;
  } = {},
) {
  const publication = await buildPublication(
    await readWorldPackage(worldDir, options.tolerateAccent),
    options.registry,
  );
  const packageDigest = await worldPackageDigest(worldDir);
  const packageReceipt = await readReceipt(worldDir).catch(() => null);
  const metadata = {
    ...publication.record.metadata,
    ...(packageReceipt
      ? {
          packageManaged: true,
          storage: {
            scope: "server",
            backend: "file",
            path: path.dirname(worldDir),
            durable: true,
          },
        }
      : {}),
    source: options.source ?? (packageReceipt ? "generated-file" : "file"),
    ...(packageDigest ? { packageDigest } : {}),
    ...(options.storage ? { storage: options.storage } : {}),
    ...((await readGeneratedWorldMarker(worldDir)) ? { generated: true } : {}),
  };
  return { ...publication, record: { ...publication.record, metadata } };
}

export async function loadSingleWorld(
  worldDir: string,
  options?: Parameters<typeof loadWorldForPublication>[1],
): Promise<WorldRecord | null> {
  try {
    return (
      await loadWorldForPublication(worldDir, {
        ...options,
        tolerateAccent: true,
      })
    ).record;
  } catch {
    return null;
  }
}
/**
 * Discover and load all world packages from a directory.
 * Validates each world.yaml against worldManifestSchema.
 * Inventories package identities; content is loaded after world-lock admission.
 */
async function loadWorldPackages(worldsDir: string): Promise<{
  packages: { id: string; directory: string }[];
  worldIds: string[];
  complete: boolean;
}> {
  const entries = await readdir(worldsDir, { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      // A fresh installation need not have a user worlds directory yet.
      if (error.code === "ENOENT") return [];
      throw error;
    },
  );
  const packages: { id: string; directory: string }[] = [];
  const identityCounts = new Map<string, number>();
  let complete = true;

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;

    const worldDir = path.join(worldsDir, entry.name);

    try {
      // A directory without world.yaml is not a world package. Other access
      // errors must propagate so a failed inventory cannot authorize deletion.
      try {
        await access(path.join(worldDir, "world.yaml"));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      const manifestPath = await resolveContainedPath(worldDir, "world.yaml", {
        rejectSymlinks: true,
      });
      if (!manifestPath) {
        complete = false;
        continue;
      }
      const { id } = await readWorldManifest(worldDir);
      if (id) {
        identityCounts.set(id, (identityCounts.get(id) ?? 0) + 1);
        packages.push({ id, directory: worldDir });
      } else complete = false;
    } catch (err) {
      complete = false;
      console.warn(`[world-seed] Failed to load world ${entry.name}:`, err);
    }
  }

  const uniquePackages = packages.filter((record) => {
    if (identityCounts.get(record.id) === 1) return true;
    complete = false;
    console.warn(
      `[world-seed] Duplicate world id "${record.id}"; keeping stored state.`,
    );
    return false;
  });
  return {
    packages: uniquePackages,
    worldIds: [...identityCounts.keys()],
    complete,
  };
}

/**
 * Seed all world packages into the DataStore (idempotent via upsert).
 * Reports whether every discovered package loaded successfully. Only a complete
 * inventory across all roots can authorize reconciliation of stale DB records.
 */
export async function seedWorlds(
  store: DataStore,
  worldsDir: string,
  sessionLock: SessionLock,
  excludedWorldIds: ReadonlySet<string> = new Set(),
  registry?: PluginCatalogue,
): Promise<{ worldIds: string[]; complete: boolean }> {
  const inventory = await loadWorldPackages(worldsDir);
  let complete = inventory.complete;
  const loaded: string[] = [];
  for (const entry of inventory.packages) {
    if (excludedWorldIds.has(entry.id)) continue;
    try {
      await sessionLock.withLock(worldOperationLockId(entry.id), async () => {
        const existing = await store.getWorld(entry.id);
        if (existing && isWorldDeleting(existing)) return;
        // Read content only after admission. A package removed while this seed
        // waited cannot be reconstructed from a stale inventory record.
        const publication = await loadWorldForPublication(entry.directory, {
          registry,
          tolerateAccent: true,
        });
        const { record } = publication;
        if (!record || record.id !== entry.id) {
          complete = false;
          return;
        }
        if (!existing?.metadata?.packageModified)
          await savePublication(store, {
            ...publication,
            record: preserveWorldProvenance(record, existing ?? undefined),
          });
        loaded.push(record.id);
      });
    } catch {
      complete = false;
      console.warn(
        `[world-seed] Invalid package ${entry.id}. Run validate:world for details.`,
      );
    }
  }
  if (loaded.length > 0) {
    console.log(
      `[world-seed] Loaded ${loaded.length} world(s): ${loaded.join(", ")}`,
    );
  }
  return { worldIds: inventory.worldIds, complete };
}

/** Disk content does not own a world's origin, storage binding, or creation date. */
export function preserveWorldProvenance(
  record: WorldRecord,
  existing: WorldRecord | undefined,
): WorldRecord {
  if (!existing) return record;
  // The record is the world. Once the player edits it in the app, a package
  // refresh must not replace it; only an explicit restore does.
  if (existing.metadata?.packageModified) return existing;
  const { source, storage } = existing.metadata ?? {};
  return {
    ...record,
    createdAt: existing.createdAt,
    metadata: {
      ...record.metadata,
      ...(source === undefined ? {} : { source }),
      ...(storage === undefined ? {} : { storage }),
    },
  };
}

export interface WorldReconcileResult {
  /** Worlds removed from the DB because their package is gone and they had no sessions. */
  removed: string[];
  /** Stale worlds kept because they still have saved sessions (never silently deleted). */
  keptWithSessions: string[];
}

/**
 * Reconcile DB world records against the worlds actually present on disk.
 *
 * `seedWorlds` only ever upserts, so a world that was file-seeded in a previous
 * release and later archived (removed from the bundle) lingers in every existing
 * user's DB and keeps showing up in the world list. This drops those stragglers.
 *
 * Safety rails — this only ever removes data it is certain is a dead seed:
 *  1. **Origin gate** — only unedited `metadata.source === "file"` worlds are eligible.
 *     AI-generated worlds (`generated` / `generated-file`) and any other origin
 *     are never touched, even when absent from `liveWorldIds`.
 *  2. **Save protection** — a stale world that still has saved sessions is KEPT
 *     and reported in `keptWithSessions`; deleting a player's saves is left to an
 *     explicit action, never a silent boot-time sweep.
 *  3. **Inventory guard (caller)** — skip when any root/package failed to load
 *     or no world was seeded. A partial successful set is not a removal list.
 */
export async function reconcileSeededWorlds(
  store: DataStore,
  liveWorldIds: ReadonlySet<string>,
  sessionLock: SessionLock,
): Promise<WorldReconcileResult> {
  const removed: string[] = [];
  const keptWithSessions: string[] = [];
  const worlds = await store.listWorlds();

  for (const world of worlds) {
    if (liveWorldIds.has(world.id)) continue;
    await sessionLock.withLock(worldOperationLockId(world.id), async () => {
      const live = await store.getWorld(world.id);
      if (
        !live ||
        live.metadata?.source !== "file" ||
        live.metadata.packageModified ||
        isWorldDeleting(live)
      )
        return;
      const sessions = await store.listSessions();
      if (sessions.some((session) => session.worldId === world.id)) {
        keptWithSessions.push(world.id);
        return;
      }
      await store.deleteWorld(world.id);
      removed.push(world.id);
    });
  }

  return { removed, keptWithSessions };
}
