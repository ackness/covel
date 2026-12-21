import {
  publicIncarnationTag,
  publicSessionIncarnation,
} from "./session/session-guard.js";
import { scheduleMemoryIngest } from "./commit-execution.js";
import { rateLimiter } from "../../middleware/rate-limit.js";
/**
 * Snapshot / Fork routes.
 *
 * Materialized state snapshots power save / load / fork.
 *
 *   POST   /api/sessions/:id/snapshots               — create manual snapshot
 *   GET    /api/sessions/:id/snapshots               — list snapshot metadata (paginated)
 *   GET    /api/sessions/:id/snapshots/:snapshotId   — fetch one full snapshot payload
 *   POST   /api/sessions/:id/fork                    — create new session from snapshot
 *
 * Auto snapshots (kind='auto') are written by the server commit pipeline at
 * checkpoint cadence (every COVEL_SNAPSHOT_INTERVAL_TURNS turns; see
 * saveAutoSnapshot); this route module exposes the manual/fork surfaces.
 *
 * Fork strategy: COPY. We rebuild the child session by persisting the
 * snapshot's characters / state entries / plugin data
 * into the new sessionId. Model and display messages use their respective
 * captured boundaries — past those boundaries the child starts fresh.
 * Copying (rather than referencing) keeps cross-session semantics clean
 * and lets either branch be deleted independently.
 */

import { withWritableWorld } from "./worlds/mutation-guard.js";
import { requireAccess } from "../../host-profile.js";
import { isDeclarativeAdmitted } from "../../trust/plugin-admission.js";
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { trialForkRequestSchema } from "@covel/shared/world-content";
import { planFork } from "../../world-data/trial-fork.js";
import { prepareAssets } from "../../world-data/v2-assets.js";
import {
  finalizeWorldDataMediaRefs,
  releaseWorldDataMediaRefs,
} from "../../world-data/session-import/media-handling.js";

import {
  DIMENSION_DATA_NAMESPACE,
  DIMENSION_SETTLEMENT_NAMESPACE,
  collectMediaRefIds,
  isControlPlanePluginDataNamespace,
  type SuspensionSummary,
} from "@covel/shared";

import { rebindSnapshotPayloadSession } from "@covel/store/session";
import type {
  DataStore,
  StoreTransaction,
  MediaStore,
  SnapshotRecord,
  PluginDataRecord,
  SessionSummaryRecord,
  SuspensionRecord,
  SnapshotPayload,
  TurnMessageRecord,
} from "@covel/store";
import {
  buildSnapshotPayload,
  flushActiveNodeTailDelta,
  materializeBranchState,
  type MaterializedBranchState,
} from "@covel/runtime";
import { registeredConcealedRuntimeIds } from "./concealed-runtimes.js";
import { suspensionSummary } from "./resume.js";
import {
  isPublicPluginDataRecord,
  publicPluginDataValue,
} from "./plugin-rpc/runtime-job-public.js";
import { getPluginTrustInfo } from "@covel/plugin-loader";
import type { EventBus } from "@covel/events";
import { errorBody, logRequestError, parseJsonBody } from "../../api-error.js";
import type { SessionLock } from "../../lib/session-lock.js";
import { SAFE_SESSION_ID_RE } from "../../lib/validators.js";
import { nextCursorFrom, parseCursorQuery } from "./cursor-params.js";
import {
  ForkCursorMissingError,
  copyForkDisplayMessages,
} from "./fork-display-messages.js";
import { copyForkRuntimeExports } from "./fork-runtime-exports.js";
import {
  mintSessionOwnerToken,
  mintSessionApprovalScope,
  resolveSessionParam,
  SESSION_APPROVAL_SCOPE_KEY,
  SESSION_INCARNATION_KEY,
  SESSION_OWNER_TOKEN_HASH_KEY,
} from "./session/session-guard.js";
import { withLockedSessionMutation } from "./session/locked-mutation.js";

type Env = {
  Variables: {
    store: DataStore;
    sessionLock: SessionLock;
    eventBus?: EventBus;
    mediaStore?: MediaStore;
  };
};

class MediaReferenceForbiddenError extends Error {}

class ForkMediaReferenceWriteError extends Error {
  constructor(
    readonly mediaId: string,
    cause: unknown,
  ) {
    super(
      `failed to reference media ${mediaId}: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    this.name = "ForkMediaReferenceWriteError";
  }
}

export const snapshotRoutes = new Hono<Env>();

// ── POST /api/sessions/:id/snapshots — manual snapshot ────────────

snapshotRoutes.post("/:id/snapshots", async (c) => {
  const sessionId = c.req.param("id");
  const store = c.get("store");
  const sessionLock = c.get("sessionLock");
  const resolved = await resolveSessionParam(c);
  if (!resolved.ok) return resolved.response;

  return withLockedSessionMutation({
    c,
    store,
    sessionLock,
    sessionId,
    expectedSession: resolved.session,
    allowedStatuses: "any",
    mutate: async (session) => {
      const { activeNode } = await store.withTransaction((tx) =>
        flushActiveNodeTailDelta(tx, sessionId),
      );
      // Turn results span all branches, so only use them for unbranched sessions.
      const [latest] = activeNode
        ? []
        : await store.queryTurnResults(sessionId, {
            newestFirst: true,
            limit: 1,
          });
      const latestTurnId =
        activeNode?.turnIds.at(-1) ??
        (activeNode && activeNode.turnId !== "root"
          ? activeNode.turnId
          : undefined) ??
        latest?.turnId ??
        `turn-${session.completedPlayerTurns}`;

      const payload = await buildSnapshotPayload(
        store,
        sessionId,
        latestTurnId,
      );

      const now = new Date().toISOString();
      const branchNodeId = activeNode?.id ?? session.activeNodeId ?? undefined;
      const snapshot: SnapshotRecord = {
        id: randomUUID(),
        sessionId,
        turnId: latestTurnId,
        kind: "manual",
        ...(branchNodeId ? { branchNodeId } : {}),
        payload,
        createdAt: now,
      };

      await store.saveSnapshot(snapshot);

      // Emit state.snapshot.created so reactive UI can refresh snapshot lists.
      // EventBus is optional in tests; only emit when bound.
      const eventBus = c.get("eventBus");
      if (eventBus) {
        eventBus.emit({
          sessionIncarnation: publicSessionIncarnation(session),
          id: randomUUID(),
          type: "event",
          topic: "session",
          sessionId,
          timestamp: now,
          payload: {
            _subTopic: "session",
            _subType: "state.snapshot.created",
            turnId: latestTurnId,
            snapshotId: snapshot.id,
            kind: "manual",
          },
        });
      }

      return c.json(
        playerSnapshot(
          snapshot,
          registeredConcealedRuntimeIds(c.get("pluginRegistry")),
        ),
        201,
      );
    },
  });
});

// ── GET /api/sessions/:id/snapshots — list snapshot metadata ──────
//
// Snapshot payloads serialize the entire session state, so returning them all
// in one response grows without bound (audit 2026-07-11 R-04). The list now
// returns metadata only (id, turnId, kind, createdAt, parentId, payloadSize)
// with keyset pagination — the store projects the payload column away and
// computes `size` in-SQL, so listing stays O(limit) rows and never loads a
// single payload. Fetch a full payload on demand via
// GET /:id/snapshots/:snapshotId.
//
// Keyset contract matches /messages/page and /traces turns: `?limit`,
// `?cursor` (see cursor-params). No cursor → the
// newest window; cursor → the page immediately older. Rows are oldest-first
// within each page.

const SNAPSHOT_LIST_DEFAULT_LIMIT = 50;

snapshotRoutes.get("/:id/snapshots", async (c) => {
  const sessionId = c.req.param("id");
  const store = c.get("store");

  const resolved = await resolveSessionParam(c);
  if (!resolved.ok) return resolved.response;

  const cursor = parseCursorQuery(c, SNAPSHOT_LIST_DEFAULT_LIMIT);
  if (!cursor.ok) {
    return c.json(
      errorBody("Invalid pagination cursor", { code: "invalid_cursor" }),
      400,
    );
  }
  const { limit, before } = cursor;
  const page = await store.listSnapshotsPage(sessionId, { limit, before });

  const snapshots = page.map((s) => ({
    id: s.id,
    sessionId: s.sessionId,
    turnId: s.turnId,
    completedPlayerTurns: s.completedPlayerTurns,
    kind: s.kind,
    ...(s.parentId !== undefined ? { parentId: s.parentId } : {}),
    createdAt: s.createdAt,
    payloadSize: s.size,
  }));

  return c.json({ items: snapshots, nextCursor: nextCursorFrom(page, limit) });
});

// ── GET /api/sessions/:id/snapshots/:snapshotId — full payload ────

type PlayerSnapshot = Omit<SnapshotRecord, "payload"> & {
  readonly payload: Omit<
    SnapshotPayload,
    | "suspensions"
    | "messages"
    | "turnMessages"
    | "runtimeExports"
    | "worldBinding"
    | "seedCompletions"
  > & {
    readonly runtimeExports: ReadonlyArray<
      Omit<SnapshotPayload["runtimeExports"][number], "concealed">
    >;
    readonly suspensions: readonly SuspensionSummary[];
  };
};

function playerSnapshot(
  snapshot: SnapshotRecord,
  concealed: ReadonlySet<string>,
): PlayerSnapshot {
  const {
    worldBinding: _binding,
    seedCompletions: _seeds,
    messages: _archivedMessages,
    turnMessages: _archivedTurnMessages,
    ...payload
  } = snapshot.payload;
  return {
    ...snapshot,
    payload: {
      ...payload,
      pluginData: payload.pluginData.flatMap((record) => {
        if (!isPublicPluginDataRecord(record)) return [];
        const value = publicPluginDataValue(record);
        return value === undefined ? [] : [{ ...record, value }];
      }),
      // The registry can tighten visibility, but cannot declassify history.
      // Unmarked revisions also stay private: their original policy is unknown.
      runtimeExports: payload.runtimeExports.flatMap(
        ({ concealed: atPublish, ...record }) =>
          atPublish === false && !concealed.has(record.producerRuntimeId)
            ? [record]
            : [],
      ),
      // Continuations hold the suspended runtime's full prompt.
      suspensions: payload.suspensions.map(suspensionSummary),
    },
  };
}

snapshotRoutes.get("/:id/snapshots/:snapshotId", async (c) => {
  const sessionId = c.req.param("id");
  const snapshotId = c.req.param("snapshotId");
  const store = c.get("store");

  const resolved = await resolveSessionParam(c);
  if (!resolved.ok) return resolved.response;

  const snapshot = await store.getSnapshot(snapshotId);
  if (!snapshot || snapshot.sessionId !== sessionId) {
    return c.json(errorBody("Snapshot not found", { code: "not_found" }), 404);
  }
  // The stored payload stays complete for fork and restore; the response
  // carries only what the other player-facing reads already expose.
  return c.json(
    playerSnapshot(
      snapshot,
      registeredConcealedRuntimeIds(c.get("pluginRegistry")),
    ),
  );
});

// ── POST /api/sessions/:id/fork — fork from snapshot ──────────────

// A fork creates a whole session, so it is limited like the other routes that
// start expensive work, and it asks the host profile the same question as
// `POST /api/sessions` (`session.create`): on a hosted tier a session owner
// cannot mint a new session by forking their own.
snapshotRoutes.post("/:id/fork", rateLimiter({ max: 10 }), async (c) => {
  const createDenied = requireAccess(c, "session.create");
  if (createDenied) return createDenied;
  const parentSessionId = c.req.param("id");
  const store = c.get("store");
  const sessionLock = c.get("sessionLock");
  const mediaStore = c.get("mediaStore");

  const parsedBody = await parseJsonBody(c, trialForkRequestSchema);
  if (parsedBody instanceof Response) return parsedBody;
  const { fromSnapshotId, saveName, targetWorldRevisionId, dryRun } =
    parsedBody.body;

  const resolved = await resolveSessionParam(c);
  if (!resolved.ok) return resolved.response;

  return withLockedSessionMutation({
    c,
    store,
    sessionLock,
    sessionId: parentSessionId,
    expectedSession: resolved.session,
    allowedStatuses: "any",
    mutate: async (parentSession) => {
      const snapshot = await store.getSnapshot(fromSnapshotId);
      if (!snapshot || snapshot.sessionId !== parentSessionId) {
        return c.json(
          errorBody("Snapshot not found", { code: "not_found" }),
          404,
        );
      }
      const nowIso = new Date().toISOString();

      const snapshotSession = snapshot.payload.session;

      // Mint the child session id. Format `{worldId}-{uuid8}` matches
      // POST /api/sessions (session.ts). worldId falls back to 'fork' for
      // sessions without one — SAFE_SESSION_ID_RE still accepts it.
      const prefix = parentSession.worldId ?? "fork";
      const childSessionId = `${prefix}-${randomUUID().slice(0, 8)}`;
      if (!SAFE_SESSION_ID_RE.test(childSessionId)) {
        // Defensive — worldId already validated on parent creation, but fail
        // loudly rather than persist an id that would trip other routes.
        return c.json(
          errorBody("Failed to mint valid child session id", {
            code: "fork_failed",
          }),
          500,
        );
      }
      // A fork cannot inherit a code grant. Fresh declarative content needs none.
      const pluginRegistry = c.get("pluginRegistry");
      await c.get("trustedSources")?.verifyAll();
      const childActivePlugins = snapshotSession.activePlugins.filter(
        (pluginId) => {
          const entry = pluginRegistry?.get(pluginId);
          if (!pluginRegistry) return true;
          if (!entry) return true;
          return (
            getPluginTrustInfo(pluginId, entry?.source).autoLoad ||
            isDeclarativeAdmitted(
              c.get("trustedSources"),
              c.get("permissionService"),
              pluginId,
            )
          );
        },
      );
      const trial = await planFork(
        store,
        parentSession,
        snapshot.payload,
        pluginRegistry,
        childActivePlugins,
        targetWorldRevisionId,
      );

      // A session's dimension data lives under the provider it bound, and the
      // session view, snapshots, browser checkpoints and turns all need that
      // provider active. A fork can neither approve the provider for the child
      // nor drop the data, so it is refused while the snapshot holds any. With
      // no dimension data the child simply starts unbound.
      const boundProvider = snapshotSession.dimensionProviderPluginId;
      const keepsProvider =
        boundProvider !== undefined &&
        childActivePlugins.includes(boundProvider);
      if (
        boundProvider !== undefined &&
        !keepsProvider &&
        snapshot.payload.pluginData.some(
          (row) =>
            row.pluginId === boundProvider &&
            (row.namespace === DIMENSION_DATA_NAMESPACE ||
              row.namespace === DIMENSION_SETTLEMENT_NAMESPACE),
        )
      ) {
        if (targetWorldRevisionId || dryRun) {
          trial.check.issues.push({
            code: "dimension_provider_required",
            message: "The child cannot use the bound dimension provider.",
          });
          trial.check.eligible = false;
        } else
          return c.json(
            errorBody(
              `Cannot fork: "${boundProvider}" holds this session's dimensions, and a fork cannot enable it without the player's approval`,
              { code: "dimension_provider_required" },
            ),
            409,
          );
      }
      if (dryRun) return c.json(trial.check);
      if (!trial.check.eligible) return c.json(trial.check, 409);
      // Hold the child's lifecycle lock from its first durable row through
      // post-commit media references and events. Otherwise DELETE on the newly
      // visible child could release no refs, then be followed by this fork
      // adding stale refs for a session that no longer exists.
      return sessionLock.withLock(childSessionId, async () => {
        const childOwner = mintSessionOwnerToken();
        const childIncarnationNonce = randomUUID();

        const now = nowIso;

        // Scoped transaction: the entire child rebuild (session + characters + state
        // + plugin data + suspensions + messages + fork snapshot)
        // commits atomically through the tx-bound view. A thrown error auto-rolls-
        // back, so a partial fork can never persist. The out-of-band SSE emits and
        // the 201 response are deferred until after the transaction commits.
        let forkSnapshot: SnapshotRecord;
        // MediaStore cannot enlist in the DataStore transaction. Establish the
        // child's refs before the DataStore commit so an addRef failure cannot
        // produce a successful fork response. Any later rollback compensates the
        // successfully-added refs below.
        const forkMediaIds: string[] = [];
        // Distinct media the fork names whose asset is gone (for example
        // deleted from the media library). The child keeps the MediaRef and
        // shows a placeholder, the same as its parent.
        const missingMediaIds = new Set<string>();
        try {
          const materializeChild = async (tx: StoreTransaction) => {
            // Restore lifecycle and runtime selection from the captured point.
            // `ended` is terminal with no un-end API, so a fork is resumable.
            await tx.createSession({
              id: childSessionId,
              worldId: parentSession.worldId,
              status:
                snapshotSession.status === "ended"
                  ? "paused"
                  : snapshotSession.status,
              phase: snapshotSession.phase,
              completedPlayerTurns: snapshotSession.completedPlayerTurns,
              setupRuntimes: snapshotSession.setupRuntimes,
              seats: snapshotSession.seats,
              activeNodeId: null,
              branchEpoch: 0,
              branchWriteWatermark: 0,
              locale: snapshotSession.locale,
              activePlugins: childActivePlugins,
              runtimeModelOverrides: snapshotSession.runtimeModelOverrides,
              metadata: {
                ...(snapshotSession.orchestration !== undefined
                  ? { orchestration: snapshotSession.orchestration }
                  : {}),
                ...(snapshotSession.autoAdvanceLimit !== undefined
                  ? { autoAdvanceLimit: snapshotSession.autoAdvanceLimit }
                  : {}),
                ...(snapshotSession.loreOverride !== undefined
                  ? { loreOverride: snapshotSession.loreOverride }
                  : {}),
                // Carry the dimension provider binding into the fork so the
                // child's settlement barrier can resolve its owner instead of
                // deadlocking on a missing provider. The snapshot surfaces it
                // under SnapshotSessionState.dimensionProviderPluginId.
                ...(keepsProvider
                  ? { _dimensionProviderPluginId: boundProvider }
                  : {}),
                ...(saveName ? { saveName } : {}),
                [SESSION_OWNER_TOKEN_HASH_KEY]: childOwner.tokenHash,
                [SESSION_APPROVAL_SCOPE_KEY]: mintSessionApprovalScope(),
                [SESSION_INCARNATION_KEY]: childIncarnationNonce,
              },
              createdAt: now,
              updatedAt: now,
            });

            const worldBinding = trial.binding && {
              ...trial.binding,
              worldRevisionId: trial.check.targetWorldRevisionId,
              receiverBindings:
                targetWorldRevisionId && trial.plan
                  ? [
                      ...trial.binding.receiverBindings.filter(
                        (b) => b.readMode === "seed",
                      ),
                      ...trial.plan.targets
                        .filter((t) => t.binding.readMode === "readonly")
                        .map((t) => ({ ...t.binding, boundAt: now })),
                    ]
                  : trial.binding.receiverBindings,
              createdAt: now,
              updatedAt: now,
            };
            const seedCompletions = worldBinding
              ? (snapshot.payload.seedCompletions ??
                (await tx.listSessionSeedCompletions(parentSessionId)))
              : [];
            const gamePluginData = trial.pluginData.filter(
              (pd) => !isControlPlanePluginDataNamespace(pd.namespace),
            );
            // Rebind once for the restored state and the child's initial snapshot.
            const {
              messages: _archivedMessages,
              turnMessages: _archivedTurnMessages,
              ...forkPayload
            } = snapshot.payload;
            const reboundPayload = rebindSnapshotPayloadSession(
              {
                ...forkPayload,
                pluginData: gamePluginData,
                worldBinding,
                seedCompletions,
              },
              childSessionId,
            );
            if (reboundPayload.worldBinding) {
              await tx.setSessionWorldBinding(reboundPayload.worldBinding);
              await tx.markSessionSeedsCompletedBatch(
                reboundPayload.seedCompletions ?? [],
              );
            }
            for (const ch of reboundPayload.characters)
              await tx.upsertCharacter(ch);
            const pluginDataBatch: PluginDataRecord[] =
              reboundPayload.pluginData.map((pd) => ({
                ...pd,
                id: randomUUID(),
              }));
            if (pluginDataBatch.length > 0) {
              await tx.setPluginDataBatch(pluginDataBatch);
            }

            // Copy unresolved suspensions (audit 2026-04-20 finding 7.3). Each
            // record is rebound to the child session with a fresh id so the parent
            // copy remains untouched. Delegation keeps its consumed allowance
            // under a new root scope; the rest of the continuation is preserved.
            // POST /suspensions/:suspensionId/resume on the child uses the new id
            // to re-enter the tool loop.
            const childSuspensions: SuspensionRecord[] = [];
            for (const susp of reboundPayload.suspensions) {
              const record: SuspensionRecord = {
                ...susp,
                id: randomUUID(),
                sessionId: childSessionId,
              };
              await tx.saveSuspension(record);
              childSuspensions.push(record);
            }

            // Copy session-scoped lorebook entries. Missing before, so a fork lost
            // every lore/world entry the parent accumulated during play, and the
            // child's world-entries prompt injection came back empty.
            // (sessionId, id) is the composite key, so keeping the original id
            // is safe.
            if (snapshot.payload.characterSchema) {
              await tx.upsertCharacterSchema({
                ...snapshot.payload.characterSchema,
                sessionId: childSessionId,
              });
            }
            if (snapshot.payload.lorebookEntries.length > 0) {
              await tx.upsertLorebookEntries(
                snapshot.payload.lorebookEntries.map((lb) => ({
                  ...lb,
                  sessionId: childSessionId,
                })),
              );
            }

            const childRuntimeExports = await copyForkRuntimeExports(
              tx,
              snapshot,
              childSessionId,
            );

            // Deleted source nodes archive their captured message prefixes. An
            // inactive node without either archive must still exist: never
            // substitute another branch's live projection when it is missing.
            let snapshotBranch: MaterializedBranchState | undefined;
            if (
              snapshot.branchNodeId &&
              snapshot.branchNodeId !== parentSession.activeNodeId &&
              (snapshot.payload.messages === undefined ||
                snapshot.payload.turnMessages === undefined)
            ) {
              const nodes = await tx.listTurnNodes(parentSessionId);
              if (!nodes.some((node) => node.id === snapshot.branchNodeId)) {
                throw new ForkCursorMissingError();
              }
              snapshotBranch = materializeBranchState(
                nodes,
                snapshot.branchNodeId,
              );
            }

            const {
              messages: displayMessages,
              boundary: childDisplayMessagesBoundary,
            } = await copyForkDisplayMessages(
              tx,
              parentSessionId,
              childSessionId,
              snapshot,
              snapshot.payload.messages ?? snapshotBranch?.messages,
            );

            // Fork media gate: recursively scan the snapshot's
            // visible state AND the copied export revisions for MediaRefs. The
            // parent must be allowed to read every asset that still exists; a
            // missing asset is counted and gets no reference, so the child
            // shows a placeholder where the parent does. MediaStore is a
            // separate store, so references are established here before the
            // DataStore commit and compensated if any later operation rolls
            // the transaction back.
            if (mediaStore) {
              const ids = collectMediaRefIds(snapshot.payload);
              for (const message of displayMessages)
                collectMediaRefIds(message, ids);
              for (const exp of childRuntimeExports) {
                collectMediaRefIds(exp.value, ids);
              }
              const presentIds: string[] = [];
              for (const mediaId of ids) {
                if (!(await mediaStore.lookup(mediaId))) {
                  missingMediaIds.add(mediaId);
                  continue;
                }
                if (
                  !(await mediaStore.isReferencedBy(mediaId, parentSessionId))
                ) {
                  throw new MediaReferenceForbiddenError();
                }
                presentIds.push(mediaId);
              }
              for (const mediaId of presentIds) {
                try {
                  await mediaStore.addRef(mediaId, childSessionId);
                } catch (err) {
                  throw new ForkMediaReferenceWriteError(mediaId, err);
                }
                // addRef is a no-op when the asset disappeared after the
                // inventory, and a deletion also drops refs added before it:
                // either way the child now names a missing asset.
                if (await mediaStore.isReferencedBy(mediaId, childSessionId))
                  forkMediaIds.push(mediaId);
                else missingMediaIds.add(mediaId);
              }
            }

            // Copy turn messages up to and including the snapshot's cursor.
            // Strategy: read all parent messages in order, verify the cursor still
            // exists (was not compacted away / deleted), then copy 0..cursorIdx
            // inclusive with fresh ids to the child. Empty cursor = no messages.
            //
            // Audit 2026-04-20 finding 7.1: previously the loop copied ALL parent
            // messages silently when the cursor id could not be found. Now the
            // missing cursor surfaces as a 409 so callers can decide how to recover
            // rather than inheriting an unbounded prefix.
            //
            // Current v3 payloads carry the summaries referenced at capture
            // time. Re-mint those ids and rewrite each copied message tag.
            const capturedSummaries = snapshot.payload.sessionSummaries;
            const capturedSummaryById = new Map(
              capturedSummaries.map(
                (summary) => [summary.id, summary] as const,
              ),
            );
            const capturedMessageSummaryIds =
              snapshot.payload.compactedMessageSummaryIds;
            const summaryIdMap = new Map<string, string>();
            const childSessionSummaries: SessionSummaryRecord[] = [];
            const childCompactedMessageSummaryIds: Record<string, string> = {};
            let childMessagesCursor = "";
            if (snapshot.payload.messagesCursor !== "") {
              const parentMessages =
                snapshot.payload.turnMessages ??
                snapshotBranch?.turnMessages ??
                (await tx.listTurnMessages(parentSessionId));
              const cursorIdx = parentMessages.findIndex(
                (m) => m.id === snapshot.payload.messagesCursor,
              );
              if (cursorIdx === -1) {
                // Roll back the partial fork; translated to a 409 by the caller.
                throw new ForkCursorMissingError();
              }
              for (let i = 0; i <= cursorIdx; i++) {
                const m = parentMessages[i]!;
                let compactedAtTurnId: string | undefined;
                const capturedSummaryId = capturedMessageSummaryIds[m.id];
                if (capturedSummaryId !== undefined) {
                  // Payload validation guarantees every captured reference exists.
                  const capturedSummary =
                    capturedSummaryById.get(capturedSummaryId)!;
                  let childSummaryId = summaryIdMap.get(capturedSummary.id);
                  if (!childSummaryId) {
                    childSummaryId = randomUUID();
                    summaryIdMap.set(capturedSummary.id, childSummaryId);
                    const childSummary: SessionSummaryRecord = {
                      ...capturedSummary,
                      id: childSummaryId,
                      sessionId: childSessionId,
                    };
                    await tx.saveSessionSummary(childSummary);
                    childSessionSummaries.push(childSummary);
                  }
                  compactedAtTurnId = childSummaryId;
                }
                const childMessageId = randomUUID();
                const copy: TurnMessageRecord = {
                  ...m,
                  id: childMessageId,
                  sessionId: childSessionId,
                  compactedAtTurnId,
                };
                await tx.appendTurnMessage(copy);
                if (compactedAtTurnId !== undefined) {
                  childCompactedMessageSummaryIds[childMessageId] =
                    compactedAtTurnId;
                }
                childMessagesCursor = copy.id;
              }
            }

            // Record a 'fork' snapshot on the child so the provenance graph is
            // traversable from either direction. Its cursors name fresh child
            // rows, never the parent's deleted-branch message archive.
            const built: SnapshotRecord = {
              id: randomUUID(),
              sessionId: childSessionId,
              turnId: snapshot.turnId,
              kind: "fork",
              parentId: snapshot.id,
              payload: {
                ...reboundPayload,
                suspensions: childSuspensions,
                runtimeExports: childRuntimeExports,
                sessionSummaries: childSessionSummaries,
                compactedMessageSummaryIds: childCompactedMessageSummaryIds,
                messagesCursor: childMessagesCursor,
                displayMessagesBoundary: childDisplayMessagesBoundary,
              },
              createdAt: now,
            };
            await tx.saveSnapshot(built);
            return built;
          };
          const createChild = async () => {
            const refs = trial.plan
              ? await prepareAssets(
                  mediaStore,
                  trial.plan.revision.worldId,
                  c.get("worldsDirs") ?? [],
                  childSessionId,
                  trial.plan.assets,
                )
              : [];
            try {
              await finalizeWorldDataMediaRefs({ mediaStore, refs });
              forkMediaIds.push(...refs.map((r) => r.id));
              return await store.withTransaction(materializeChild);
            } finally {
              await releaseWorldDataMediaRefs({ mediaStore, refs });
            }
          };
          const result = parentSession.worldId
            ? await withWritableWorld(c, parentSession.worldId, createChild)
            : await createChild();
          if (result instanceof Response) return result;
          forkSnapshot = result;
        } catch (err) {
          if (mediaStore && forkMediaIds.length > 0) {
            await Promise.allSettled(
              forkMediaIds.map((mediaId) =>
                mediaStore.removeRef(mediaId, childSessionId),
              ),
            );
          }
          if (err instanceof ForkCursorMissingError) {
            return c.json(
              errorBody("Snapshot cursor no longer exists in parent session", {
                code: "cursor_missing",
              }),
              409,
            );
          }
          if (err instanceof ForkMediaReferenceWriteError) {
            logRequestError(c, "[snapshots] fork media reference failed", err);
            return c.json(
              errorBody("Failed to reference media for fork", {
                code: "fork_media_reference_failed",
              }),
              500,
            );
          }
          if (err instanceof MediaReferenceForbiddenError) {
            return c.json(
              errorBody(
                "Parent session cannot access a referenced media asset",
                {
                  code: "media_reference_forbidden",
                },
              ),
              403,
            );
          }
          throw err;
        }

        scheduleMemoryIngest(c.get("memorySystem"), childSessionId);

        // Post-commit side effects: the fork is durable, so the following run OUT of
        // the DataStore transaction.
        //
        // Then emit session.forked on the event bus (out-of-band SSE listeners pick
        // it up and update any session lists they show). Kernel-only when eventBus is
        // absent in tests.
        const eventBus = c.get("eventBus");
        if (eventBus) {
          // Also publish state.snapshot.created (kind='fork') so a
          // forked session's snapshot list reacts immediately.
          eventBus.emit({
            sessionIncarnation: publicIncarnationTag(
              `incarnation:${childIncarnationNonce}`,
            ),
            id: randomUUID(),
            type: "event",
            topic: "session",
            sessionId: childSessionId,
            timestamp: now,
            payload: {
              _subTopic: "session",
              _subType: "state.snapshot.created",
              turnId: snapshot.turnId,
              snapshotId: forkSnapshot.id,
              kind: "fork",
              parentSnapshotId: snapshot.id,
            },
          });

          eventBus.emit({
            sessionIncarnation: publicIncarnationTag(
              `incarnation:${childIncarnationNonce}`,
            ),
            id: randomUUID(),
            type: "event",
            topic: "session",
            sessionId: childSessionId,
            timestamp: now,
            payload: {
              _subTopic: "session",
              _subType: "session.forked",
              parentSessionId,
              childSessionId,
              fromSnapshotId: snapshot.id,
              forkSnapshotId: forkSnapshot.id,
            },
          });
        }

        return c.json(
          {
            sessionId: childSessionId,
            parentSessionId,
            fromSnapshotId: snapshot.id,
            forkSnapshotId: forkSnapshot.id,
            ownerToken: childOwner.token,
            missingMediaCount: missingMediaIds.size,
          },
          201,
        );
      });
    },
  });
});
