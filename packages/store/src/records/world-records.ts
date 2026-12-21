/**
 * World record type and normalisers.
 *
 * Split out of `../types.ts` by domain; re-exported there as the public entry point.
 */

import type { WorldDimensions } from "@covel/shared";
import type { WorldRevisionRecord } from "@covel/shared/world-content";

/** A replay may reuse a revision id only for the same world and digest. */
export function assertWorldRevisionIdentity(
  record: WorldRevisionRecord,
  existing: Pick<WorldRevisionRecord, "worldId" | "contentDigest"> | undefined,
): void {
  if (
    existing?.worldId !== record.worldId ||
    existing.contentDigest !== record.contentDigest
  )
    throw new Error(`World revision ${record.id} is immutable`);
}

export interface WorldRecord {
  readonly id: string;
  readonly currentRevisionId?: string;
  readonly name: string;
  readonly description: string;
  readonly lore?: string;
  readonly tags?: readonly string[];
  readonly locale?: string;
  readonly dimensions?: WorldDimensions;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly createdAt: string;
  readonly updatedAt?: string;
}

export function normalizeWorldRecord(world: WorldRecord): WorldRecord {
  // Metadata is the persisted canonical field. A projected top-level value
  // must not undo a later metadata replacement or explicit removal.
  const dimensions = Object.hasOwn(world.metadata ?? {}, "dimensions")
    ? (world.metadata?.dimensions as WorldRecord["dimensions"])
    : world.dimensions;
  return {
    ...world,
    dimensions,
    ...(dimensions === undefined
      ? {}
      : { metadata: { ...world.metadata, dimensions } }),
  };
}
