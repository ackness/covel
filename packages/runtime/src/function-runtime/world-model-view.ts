import {
  baselinesFor,
  characterBasisOf,
  createReadBaselineRecorder,
  type ReadBaselineRecorder,
} from "../read-baselines.js";
import {
  materializeWorldModel,
  DIMENSION_DATA_NAMESPACE,
  dimensionRecordSchema,
  dimensionSnapshotFromRecords,
  localizedWorldText,
  type Proposal,
  type ProposalReadPrecondition,
  type RuntimeResult,
  type WorldModelView,
} from "@covel/shared";
import {
  readBoundWorld,
  publicBoundWorld,
  type BoundWorldReader,
} from "@covel/context";
import type { DataStore } from "@covel/store";
import { deepFreeze } from "../utils/deep-freeze.js";

import type { ReadRecorder } from "../read-dependencies.js";
import {
  collectUpstreamWorldWrites,
  type UpstreamWorldWrite,
} from "./upstream-world-model.js";

/** The same canonical snapshot for callers that only need proposals. */
export function collectUpstreamWorldProposals(
  results: ReadonlyMap<string, RuntimeResult>,
  sessionId: string,
): readonly Proposal[] {
  return collectUpstreamWorldWrites(results, sessionId).map(
    (write) => write.proposal,
  );
}

type ObservedProperty = "characters" | "characterSchema";
interface WorldReadTracking {
  readonly producers: Readonly<Record<ObservedProperty, readonly string[]>>;
  readonly recorder: ReadRecorder;
  readonly baselines?: ReadBaselineRecorder;
  readonly characterBaselines: readonly ProposalReadPrecondition[];
}

// Only the host can snapshot a facade without observing its properties. Neither
// the recorder nor producer identities are attached to author-visible objects.
const views = new WeakMap<
  WorldModelView,
  {
    snapshot(): WorldModelView;
    assertLive(): void;
    tracking?: WorldReadTracking;
  }
>();

function noteWorldRead(
  tracking: WorldReadTracking | undefined,
  key: keyof WorldModelView,
) {
  if (!tracking || (key !== "characters" && key !== "characterSchema")) return;
  if (key === "characters")
    for (const baseline of tracking.characterBaselines)
      (tracking.baselines ?? baselinesFor(tracking.recorder)).observe(baseline);
  for (const producer of tracking.producers[key])
    tracking.recorder.add(producer);
}

function ownedSnapshot(view: WorldModelView): WorldModelView {
  return structuredClone(views.get(view)?.snapshot() ?? view);
}

/** Detached, locally mutable values with the original invocation's recorder. */
export function snapshotWorldModelView(
  view: WorldModelView,
  assertLive: () => void = () => {},
  baselines?: ReadBaselineRecorder,
): WorldModelView {
  assertLive();
  const snapshot = ownedSnapshot(view);
  const sourceTracking = views.get(view)?.tracking;
  const tracking =
    sourceTracking && baselines
      ? { ...sourceTracking, baselines }
      : sourceTracking;
  const sourceLive = views.get(view)?.assertLive;
  return snapshotFacade(snapshot, tracking, () => {
    sourceLive?.();
    assertLive();
  });
}

function snapshotFacade(
  snapshot: WorldModelView,
  tracking: WorldReadTracking | undefined,
  assertLive: () => void,
): WorldModelView {
  const copy = Object.defineProperties(
    {},
    Object.fromEntries(
      (Object.keys(snapshot) as (keyof WorldModelView)[]).map((key) => [
        key,
        {
          enumerable: true,
          get() {
            assertLive();
            const value = snapshot[key];
            noteWorldRead(tracking, key);
            return value;
          },
        },
      ]),
    ),
  ) as WorldModelView;
  views.set(copy, {
    assertLive,
    snapshot: () => {
      assertLive();
      return snapshot;
    },
    tracking,
  });
  return copy;
}

/**
 * Host-only speculative child scope. Capture without observing getters or
 * retaining the parent's capability lifetime. Only accepted child reads join
 * the caller's invocation; ordinary tool/service snapshots still share theirs.
 */
export function forkWorldModelView(
  parent: WorldModelView,
  assertLive: () => void = () => {},
): { readonly world: WorldModelView; accept(): void; discard(): void } {
  assertLive();
  const snapshot = ownedSnapshot(parent);
  const source = views.get(parent)?.tracking;
  const recorder: ReadRecorder = new Set();
  const baselines = createReadBaselineRecorder();
  let closed = false;
  const live = () => {
    assertLive();
    if (closed) throw new Error("Child world view has completed");
  };
  const world = snapshotFacade(
    snapshot,
    source
      ? {
          recorder,
          baselines,
          characterBaselines: structuredClone(source.characterBaselines),
          producers: {
            characters: [...source.producers.characters],
            characterSchema: [...source.producers.characterSchema],
          },
        }
      : undefined,
    live,
  );
  return {
    world,
    accept() {
      if (closed) return;
      live();
      acceptWorldModelReadBaselines(parent, baselines.snapshot());
      for (const producer of recorder) source?.recorder.add(producer);
      closed = true;
    },
    discard() {
      closed = true;
    },
  };
}

/** Accept a successful tool's character observations into its owning world scope. */
export function acceptWorldModelReadBaselines(
  world: WorldModelView,
  reads: readonly ProposalReadPrecondition[],
): void {
  const tracking = views.get(world)?.tracking;
  if (!tracking) return;
  const baselines = tracking.baselines ?? baselinesFor(tracking.recorder);
  for (const read of reads)
    if (read.kind === "character") baselines.observe(read);
}

export type WorldModelReadStore = Pick<
  DataStore,
  | "listCharacters"
  | "getCharacterSchema"
  | "getSession"
  | "getWorld"
  | "listPluginData"
> &
  BoundWorldReader;

/**
 * Committed world-model state cannot change inside one execution (writes stay
 * buffered until finalize), so every runtime of that execution can share one
 * read of it. These internal reads are shared; createWorldModelView detaches
 * the state before exposing it to handlers.
 */
export function memoizeWorldModelReads(
  store: WorldModelReadStore,
  seed?: {
    readonly sessionId: string;
    readonly session: Awaited<ReturnType<WorldModelReadStore["getSession"]>>;
  },
): WorldModelReadStore {
  const cache = new Map<string, Promise<unknown>>();
  if (seed)
    cache.set(`session\u0000${seed.sessionId}`, Promise.resolve(seed.session));
  const memo = <T>(key: string, load: () => Promise<T>): Promise<T> => {
    let hit = cache.get(key) as Promise<T> | undefined;
    if (!hit) {
      hit = load();
      cache.set(key, hit);
      hit.catch(() => cache.delete(key));
    }
    return hit;
  };
  return {
    listCharacters: (sessionId) =>
      memo(`characters\u0000${sessionId}`, () =>
        store.listCharacters(sessionId),
      ),
    getCharacterSchema: (sessionId) =>
      memo(`schema\u0000${sessionId}`, () =>
        store.getCharacterSchema(sessionId),
      ),
    getSession: (sessionId) =>
      memo(`session\u0000${sessionId}`, () => store.getSession(sessionId)),
    getSessionWorldBinding: store.getSessionWorldBinding
      ? (id) => memo("binding:" + id, () => store.getSessionWorldBinding!(id))
      : undefined,
    getWorldRevision: store.getWorldRevision
      ? (id) => memo("revision:" + id, () => store.getWorldRevision!(id))
      : undefined,
    getWorld: (worldId) =>
      memo(`world\u0000${worldId}`, () => store.getWorld(worldId)),
    listPluginData: (sessionId, pluginId, namespace, pagination) =>
      pagination
        ? store.listPluginData(sessionId, pluginId, namespace, pagination)
        : memo(
            `plugin-data\u0000${sessionId}\u0000${pluginId}\u0000${namespace ?? ""}`,
            () => store.listPluginData(sessionId, pluginId, namespace),
          ),
  };
}

/**
 * The world record as one session reads it: `name` and `description` in the
 * session's content locale when the world ships that translation. Plugins then
 * get the session's language from `ctx.world` and from their store facade
 * without resolving anything themselves.
 */
function worldForSession<
  T extends {
    readonly name?: string;
    readonly description?: string;
    readonly metadata?: Readonly<Record<string, unknown>> | null;
  },
>(world: T | null | undefined, locale: string | undefined): T | null {
  if (!world) return null;
  const { name, description } = localizedWorldText(world, locale);
  return {
    ...world,
    ...(name === undefined ? {} : { name }),
    ...(description === undefined ? {} : { description }),
  };
}

/** Snapshot the execution base, then provide fresh own-write overlays per read. */
export async function createWorldModelView(
  store: WorldModelReadStore,
  sessionId: string,
  upstream: readonly Proposal[] = [],
  pending: readonly Proposal[] = [],
  assertLive: () => void = () => {},
  frozenDimensions?: Pick<
    WorldModelView,
    "dimensions" | "dimensionProviderPluginId"
  >,
  reads?: {
    readonly upstream: readonly UpstreamWorldWrite[];
    readonly recorder: ReadRecorder;
  },
): Promise<WorldModelView> {
  assertLive();
  const [characters, characterSchema, session] = await Promise.all([
    store.listCharacters(sessionId),
    store.getCharacterSchema(sessionId),
    store.getSession(sessionId),
  ]);
  const bound = await readBoundWorld(store, sessionId);
  const storedWorld = bound
    ? publicBoundWorld(bound.binding, bound.revision)
    : session?.worldId
      ? await store.getWorld(session.worldId)
      : null;
  const worldRecord = worldForSession(storedWorld, session?.locale);
  assertLive();
  const providerId =
    frozenDimensions?.dimensionProviderPluginId ??
    bound?.binding.dimensionProviderPluginId ??
    session?.metadata?._dimensionProviderPluginId;
  if (providerId !== undefined && typeof providerId !== "string")
    throw new Error("Invalid dimension provider binding");
  const dimensionRows =
    !frozenDimensions && providerId
      ? await store.listPluginData(
          sessionId,
          providerId,
          DIMENSION_DATA_NAMESPACE,
        )
      : [];
  const dimensions =
    frozenDimensions?.dimensions ??
    dimensionSnapshotFromRecords(
      Object.fromEntries(
        dimensionRows.map((row) => [
          row.key,
          dimensionRecordSchema.parse(row.value),
        ]),
      ),
    );
  assertLive();
  const base = materializeWorldModel(
    {
      characters,
      characterSchema,
      worldRecord,
      dimensions,
      ...(providerId ? { dimensionProviderPluginId: providerId } : {}),
      // No session row (a deleted session) seats nobody.
      seats: session?.seats ?? [],
    },
    upstream,
    sessionId,
    session?.locale,
  );
  return overlayOwnedWorldModelView(
    base,
    sessionId,
    pending,
    assertLive,
    session?.locale,
    reads
      ? {
          recorder: reads.recorder,
          characterBaselines: [
            ...new Set(
              reads.upstream.flatMap(({ proposal }) =>
                proposal.type === "character.upsert"
                  ? [proposal.payload.id]
                  : [],
              ),
            ),
          ].map((id) => ({
            kind: "character" as const,
            id,
            basis: characterBasisOf(
              base.characters.find((character) => character.id === id),
            ),
          })),
          producers: {
            characters: [
              ...new Set(
                reads.upstream
                  .filter((write) => write.proposal.type === "character.upsert")
                  .map((write) => write.runId),
              ),
            ],
            characterSchema: [
              ...new Set(
                reads.upstream
                  .filter(
                    (write) => write.proposal.type === "character.schema.set",
                  )
                  .map((write) => write.runId),
              ),
            ],
          },
        }
      : undefined,
  );
}

export function overlayWorldModelView(
  base: WorldModelView,
  sessionId: string,
  pending: readonly Proposal[] = [],
  assertLive: () => void = () => {},
  /** The session's content locale. */
  locale?: string,
): WorldModelView {
  const sourceLive = views.get(base)?.assertLive;
  return overlayOwnedWorldModelView(
    ownedSnapshot(base),
    sessionId,
    pending,
    () => {
      sourceLive?.();
      assertLive();
    },
    locale,
    views.get(base)?.tracking,
  );
}

/** Takes ownership of a detached base; shared callers use overlayWorldModelView. */
function overlayOwnedWorldModelView(
  snapshot: WorldModelView,
  sessionId: string,
  pending: readonly Proposal[],
  assertLive: () => void,
  locale?: string,
  tracking?: WorldReadTracking,
): WorldModelView {
  // No proposal writes the world record, and it holds the whole setting text:
  // it is frozen once and every read returns that object.
  const { worldRecord: _worldRecord, ...model } = snapshot;
  const worldRecord = deepFreeze(snapshot.worldRecord);
  // `pending` is the caller's live write buffer. The model with the first
  // `applied.length` of its proposals is kept, so a read validates only what
  // was buffered since the last one. A buffer that is no longer those
  // proposals followed by new ones is read from the start.
  let applied: readonly Proposal[] = [];
  let state: WorldModelView | undefined;
  const current = () => {
    assertLive();
    const grown =
      state !== undefined &&
      pending.length >= applied.length &&
      applied.every((proposal, index) => pending[index] === proposal);
    const next = [...pending];
    state = grown
      ? next.length === applied.length
        ? state!
        : materializeWorldModel(
            state!,
            next.slice(applied.length),
            sessionId,
            locale,
          )
      : materializeWorldModel(model, next, sessionId, locale);
    applied = next;
    return state;
  };
  // What a read returns: a frozen copy of one property, made the first time
  // it is read after the model changed and returned as it is until the next
  // buffered write. A copy for every read cost 2.4 ms for 200 characters, and
  // a loop that looks one character up per step paid it per step. Frozen, the
  // copy cannot be changed by one reader under another.
  type Readable = "characters" | "characterSchema" | "dimensions" | "seats";
  let frozenFor: WorldModelView | undefined;
  let frozen: { [K in Readable]?: WorldModelView[K] } = {};
  const read = <K extends Readable>(key: K): WorldModelView[K] => {
    const model = current();
    if (frozenFor !== model) {
      frozenFor = model;
      frozen = {};
    }
    if (!(key in frozen)) frozen[key] = deepFreeze(structuredClone(model[key]));
    noteWorldRead(tracking, key);
    return frozen[key] as WorldModelView[K];
  };
  const view = Object.freeze({
    get characters() {
      return read("characters");
    },
    get characterSchema() {
      return read("characterSchema");
    },
    get worldRecord() {
      assertLive();
      return worldRecord;
    },
    get dimensions() {
      return read("dimensions");
    },
    get dimensionProviderPluginId() {
      assertLive();
      return snapshot.dimensionProviderPluginId;
    },
    get seats() {
      return read("seats");
    },
  });
  views.set(view, {
    assertLive,
    snapshot: () => ({ ...current(), worldRecord }),
    tracking,
  });
  return view;
}
