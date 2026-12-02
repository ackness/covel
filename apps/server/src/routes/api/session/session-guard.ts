/**
 * Session-param resolution guard + session owner-token authorization.
 *
 * 13 session-scoped route files repeated the same pattern:
 *
 *   const session = await store.getSession(id);
 *   if (!session) return c.json({ error: "Session not found" }, 404);
 *
 * with several incompatible 404 bodies (`{error}`, `Session not found: <id>`,
 * `{status,error}`, `{error,code}`). `resolveSessionParam` centralises this so
 * every session-scoped 404 returns the unified envelope:
 *
 *   { "error": "Session not found: <id>", "code": "session_not_found" }
 *
 * Routes call `resolveSessionParam(c)` and branch on the discriminated result.
 *
 * ── Owner-token model ───────────────────────────────
 *
 * Every session created via `POST /api/sessions` mints an unguessable owner
 * token. Only its SHA-256 hash is persisted (`session.metadata.ownerTokenHash`)
 * — the raw token is returned exactly once in the create response, so no read
 * endpoint can ever leak it. Callers present it via `Authorization: Bearer`,
 * `X-Session-Token`, or `?session_token=` (SSE/EventSource cannot set headers).
 *
 * Whether the token is required is the host profile's `session.access` rule
 * (`host-profile.ts`):
 *   - `personal` (`self` with a store that keeps data: desktop, self-hosted,
 *     dev): NOT required. Single-user local play keeps working token-free;
 *     the network boundary is the loopback bind plus the Host check in
 *     `middleware/host-guard.ts`, which refuses DNS-rebound pages.
 *   - `hosted` (`demo` / `commercial`): required on every session-scoped
 *     route that goes through this guard. Sessions without a stored hash fail
 *     closed. The operator token (COVEL_DESKTOP_REST_TOKEN) acts as a master
 *     key.
 *   - `browser-private` (`self`, production, MemoryStore): required as well.
 *     Durable data lives in each browser, while the shared server only holds
 *     transient execution mirrors. Anonymous session creation stays open, but
 *     one player cannot read another player's mirror.
 *
 * CORS remains a browser policy only — it is never relied on for authz.
 */
import { createHash, randomUUID } from "node:crypto";
import type { Context } from "hono";
import type { EventBus } from "@covel/events";
import {
  hasPendingBranchRewrite,
  recoverPendingBranchRewrite,
} from "@covel/runtime";
import { PENDING_BRANCH_REWRITE_KEY } from "@covel/store/session";
import type {
  DataStore,
  SessionRecord,
} from "@covel/store";
import { supportsVector } from "@covel/store/vector";
import { errorBody, logRequestError } from "../../../api-error.js";
import {
  hostProfileOf,
  presentedToken,
  safeEqual,
} from "../../../host-profile.js";
import { withMemoryIngestLock } from "../../../lib/memory-ingest-lock.js";

export const SESSION_NOT_FOUND_CODE = "session_not_found";
export const SESSION_INCARNATION_CHANGED_CODE = "session_incarnation_changed";

/** Metadata key holding the SHA-256 hex hash of the session owner token. */
export const SESSION_OWNER_TOKEN_HASH_KEY = "ownerTokenHash";
/** Private metadata key that identifies one persisted session incarnation. */
export const SESSION_APPROVAL_SCOPE_KEY = "approvalScopeNonce";
/** Private per-plugin revocation generations within the session scope. */
const SESSION_APPROVAL_REVISIONS_KEY = "approvalScopeRevisions";
/** Private immutable identity for sessions that do not carry an owner hash. */
export const SESSION_INCARNATION_KEY = "sessionIncarnationNonce";
/** Private marker that keeps a failed/in-progress delete fail-closed. */
export const SESSION_DELETION_PENDING_KEY = "deletionPendingNonce";
/** Private lease timestamp for crash-safe deletion takeover. */
export const SESSION_DELETION_STARTED_AT_KEY = "deletionStartedAt";
/** Private marker that lets one later DELETE retry a failed cleanup. */
export const SESSION_DELETION_RETRY_KEY = "deletionRetryNonce";
/** Private generation recording that SessionEnd already ran for a delete. */
export const SESSION_DELETION_END_FIRED_KEY = "deletionEndHookFiredNonce";
/** Private lease for an observe-only SessionStart/SessionEnd callback. */
export const SESSION_LIFECYCLE_PENDING_KEY = "sessionLifecyclePending";

/** Metadata keys only the server owns: credentials and capability generations. */
const PRIVATE_SESSION_METADATA_KEYS: ReadonlySet<string> = new Set([
  SESSION_OWNER_TOKEN_HASH_KEY,
  SESSION_APPROVAL_SCOPE_KEY,
  SESSION_APPROVAL_REVISIONS_KEY,
  SESSION_INCARNATION_KEY,
  SESSION_DELETION_PENDING_KEY,
  SESSION_DELETION_STARTED_AT_KEY,
  SESSION_DELETION_RETRY_KEY,
  SESSION_DELETION_END_FIRED_KEY,
  SESSION_LIFECYCLE_PENDING_KEY,
  PENDING_BRANCH_REWRITE_KEY,
]);

const activeBranchRewrites = new Map<string, number>();

export function beginActiveBranchRewrite(sessionId: string): void {
  activeBranchRewrites.set(
    sessionId,
    (activeBranchRewrites.get(sessionId) ?? 0) + 1,
  );
}

export function endActiveBranchRewrite(sessionId: string): void {
  const next = (activeBranchRewrites.get(sessionId) ?? 0) - 1;
  if (next > 0) activeBranchRewrites.set(sessionId, next);
  else activeBranchRewrites.delete(sessionId);
}

export function isActiveBranchRewrite(sessionId: string): boolean {
  return (activeBranchRewrites.get(sessionId) ?? 0) > 0;
}

/** Publish a session-incarnation-scoped `branch.switched` event. */
export function emitBranchSwitchedEvent(
  bus: EventBus,
  session: SessionRecord,
  previousActiveNodeId: string | null,
  reason?: "rewrite-rollback",
): void {
  bus.emit({
    sessionIncarnation: publicSessionIncarnation(session),
    id: randomUUID(),
    type: "event",
    topic: "session",
    sessionId: session.id,
    timestamp: new Date().toISOString(),
    payload: {
      _subTopic: "session",
      _subType: "branch.switched",
      sessionId: session.id,
      activeNodeId: session.activeNodeId ?? null,
      previousActiveNodeId,
      ...(reason ? { reason } : {}),
      branchEpoch: session.branchEpoch ?? 0,
    },
  });
}

/** Reset the session vector index under the ingest lock and queue re-ingestion. */
export async function resetBranchMemoryIndex(
  c: Context,
  store: DataStore,
  session: SessionRecord,
  contextLabel: string,
): Promise<void> {
  const memory = c.get("memorySystem");
  if (!memory || !supportsVector(store)) return;
  try {
    await withMemoryIngestLock(c, session.id, async () => {
      const target = await store.resolveSessionVectorTarget(session.id);
      const reset = await store.resetSessionVectorIndex({
        sessionId: session.id,
        expectedSessionCreatedAt: session.createdAt,
        expectedModelRegistryId: session.embeddingModelId ?? null,
        target,
      });
      if (!reset) {
        throw new Error(`Memory index lock changed during ${contextLabel}`);
      }
    });
    void memory.ingest(session.id).catch(() => {
      console.warn(`[memory] ingestion failed for ${session.id}`);
    });
  } catch (error) {
    logRequestError(
      c,
      `[branches] memory index could not be reset (${contextLabel})`,
      error,
    );
  }
}

/**
 * Recover a persisted pending-rewrite marker left behind by a crashed process
 * (never when this process is actively running the rewrite for `session.id`).
 */
export async function recoverStalePendingBranchRewrite(
  c: Context,
  store: DataStore,
  session: SessionRecord,
  options?: { readonly lockHeld?: boolean },
): Promise<SessionRecord> {
  if (!hasPendingBranchRewrite(session) || isActiveBranchRewrite(session.id)) {
    return session;
  }
  const sessionId = session.id;
  const run = async (): Promise<SessionRecord> => {
    if (isActiveBranchRewrite(sessionId)) {
      return (await store.getSession(sessionId)) ?? session;
    }
    const previousActiveNodeId = session.activeNodeId ?? null;
    const recovered = await recoverPendingBranchRewrite(store, sessionId);
    const latest = (await store.getSession(sessionId)) ?? session;
    if (!recovered) return latest;
    c.get("pluginRegistry")?.syncSessionActivations(
      sessionId,
      latest.activePlugins,
    );
    c.get("uiSlots")?.invalidateSession(sessionId);
    await resetBranchMemoryIndex(c, store, latest, "rewrite recovery");
    const bus = c.get("eventBus");
    if (bus) {
      emitBranchSwitchedEvent(
        bus,
        latest,
        previousActiveNodeId,
        "rewrite-rollback",
      );
    }
    return latest;
  };
  if (options?.lockHeld) return run();
  const lock = c.get("sessionLock");
  if (!lock) return run();
  if (lock.tryWithLock) {
    const locked = await lock.tryWithLock(sessionId, run);
    return locked.acquired ? locked.value : session;
  }
  return lock.withLock(sessionId, run);
}

function filterSessionMetadata(
  metadata: SessionRecord["metadata"],
  keepPrivate: boolean,
): Record<string, unknown> | undefined {
  if (!metadata) return undefined;
  return Object.fromEntries(
    Object.entries(metadata).filter(
      ([key]) => PRIVATE_SESSION_METADATA_KEYS.has(key) === keepPrivate,
    ),
  );
}

/** Remove framework-private credentials/capability generations from metadata. */
export function publicSessionMetadata(
  metadata: SessionRecord["metadata"],
): Record<string, unknown> | undefined {
  return filterSessionMetadata(metadata, false);
}

/** Only the framework-private keys that `publicSessionMetadata` removes. */
export function privateSessionMetadata(
  metadata: SessionRecord["metadata"],
): Record<string, unknown> | undefined {
  return filterSessionMetadata(metadata, true);
}

type ResolveResult =
  | { readonly ok: true; readonly session: SessionRecord }
  | { readonly ok: false; readonly response: Response };

export function hashSessionOwnerToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Mint a fresh owner token. The raw token is returned to the client once. */
export function mintSessionOwnerToken(): {
  readonly token: string;
  readonly tokenHash: string;
} {
  const token = randomUUID();
  return { token, tokenHash: hashSessionOwnerToken(token) };
}

/** Mint a private, persisted capability scope for a newly created session. */
export function mintSessionApprovalScope(): string {
  return randomUUID();
}

/** Stable identity used to reject stale mutations after same-id recreation. */
export function sessionIncarnationIdentity(session: SessionRecord): string {
  const nonce = session.metadata?.[SESSION_INCARNATION_KEY];
  if (typeof nonce !== "string" || !nonce) {
    throw new Error("Session is missing its persisted incarnation");
  }
  return `incarnation:${nonce}`;
}

/** Public equality tag; never expose the private incarnation or owner metadata. */
export function publicSessionIncarnation(session: SessionRecord): string {
  return publicIncarnationTag(sessionIncarnationIdentity(session));
}

/** Hash a captured private identity from a session or durable job. */
export function publicIncarnationTag(identity: string): string {
  return createHash("sha256").update(identity).digest("hex");
}

/**
 * Resolve the stable scope used by process-local approval gates.
 *
 * Every session carries a dedicated random nonce. Missing scope metadata is a
 * corrupt current session and fails explicitly instead of weakening isolation.
 */
export function sessionApprovalScope(
  session: SessionRecord,
  pluginId: string,
): string {
  const nonce = session.metadata?.[SESSION_APPROVAL_SCOPE_KEY];
  if (typeof nonce !== "string" || nonce.length === 0) {
    throw new Error(`Session ${session.id} is missing approval scope metadata`);
  }
  const revisions = session.metadata?.[SESSION_APPROVAL_REVISIONS_KEY];
  const revision =
    revisions && typeof revisions === "object" && !Array.isArray(revisions)
      ? (revisions as Record<string, unknown>)[pluginId]
      : undefined;
  return JSON.stringify([
    `nonce:${nonce}`,
    typeof revision === "string" && revision.length > 0 ? revision : "0",
  ]);
}

/**
 * Build a metadata patch that invalidates one plugin or every plugin without
 * relying on process-local cache eviction or cross-Pod broadcasts.
 */
export function rotateSessionApprovalScope(
  session: SessionRecord,
  pluginId?: string,
): Record<string, unknown> {
  const metadata = { ...session.metadata };
  if (!pluginId) {
    metadata[SESSION_APPROVAL_SCOPE_KEY] = mintSessionApprovalScope();
    // Session metadata patches merge with the existing object. `undefined`
    // is the deletion tombstone (and disappears when SQL JSON is serialised);
    // `delete` here would let old plugin revisions merge back in.
    metadata[SESSION_APPROVAL_REVISIONS_KEY] = undefined;
    return metadata;
  }
  const rawRevisions = metadata[SESSION_APPROVAL_REVISIONS_KEY];
  const revisions: Record<string, unknown> =
    rawRevisions &&
    typeof rawRevisions === "object" &&
    !Array.isArray(rawRevisions)
      ? {
          ...(rawRevisions as Record<string, unknown>),
          [pluginId]: randomUUID(),
        }
      : { [pluginId]: randomUUID() };
  metadata[SESSION_APPROVAL_REVISIONS_KEY] = revisions;
  return metadata;
}

/**
 * True when this host requires a session's owner token (the host profile's
 * `session.access` rule is not open).
 */
export function isSessionAccessGuarded(c: Context): boolean {
  return hostProfileOf(c).access["session.access"].kind !== "open";
}

/**
 * Authorize the request against the session's owner token.
 *
 * Returns `undefined` when access is allowed, or a ready-to-return 401
 * response when the host requires a token the caller did not present. A
 * personal host always allows — see module doc.
 */
export function checkSessionOwner(
  c: Context,
  session: SessionRecord,
): Response | undefined {
  const profile = hostProfileOf(c);
  const rule = profile.access["session.access"];
  if (rule.kind === "open") return undefined;

  const provided = presentedToken(c);
  if (provided) {
    // Operator master token — admin tooling / e2e harnesses.
    if (profile.isOperatorToken(provided)) return undefined;
    const expected = session.metadata?.[SESSION_OWNER_TOKEN_HASH_KEY];
    if (
      rule.kind === "owner" &&
      typeof expected === "string" &&
      safeEqual(hashSessionOwnerToken(provided), expected)
    ) {
      return undefined;
    }
  }

  // Fail closed: a session without a stored hash is reachable only with the
  // operator token.
  return c.json(
    errorBody(rule.denial.message, { code: rule.denial.code }),
    rule.denial.status,
  );
}

/**
 * Owner guard for routes whose session id arrives outside the `:id` route
 * param (query string, request body, or an indirection like approvalId →
 * pending.sessionId).
 *
 * Returns `undefined` when access is allowed, else a ready-to-return 404
 * (unknown session) or 401 (owner token missing/invalid) response.
 *
 * Strict no-op on a personal host — not even a store lookup — because several
 * of these routes accept session ids with no existence requirement there
 * (e.g. the approvals listing).
 */
export async function checkSessionOwnerById(
  c: Context,
  store: DataStore,
  sessionId: string,
): Promise<Response | undefined> {
  if (!isSessionAccessGuarded(c)) return undefined;
  const session = await store.getSession(sessionId);
  if (!session) {
    return c.json(
      errorBody(`Session not found: ${sessionId}`, {
        code: SESSION_NOT_FOUND_CODE,
      }),
      404,
    );
  }
  const denied = checkSessionOwner(c, session);
  if (denied) return denied;
  if (c.req.method === "GET" || c.req.method === "HEAD") {
    c.set("sessionReadIncarnation", {
      sessionId,
      identity: sessionIncarnationIdentity(session),
    });
  }
  return undefined;
}

/**
 * Look up the session named by the `:id` (or `:sessionId`) route param and
 * enforce owner-token authorization where the host profile requires it. On
 * miss, the returned `response` is a ready-to-return 404 (unknown session) or
 * 401 (owner token required) with the unified error envelope.
 */
export async function resolveSessionParam(
  c: Context,
  paramName: "id" | "sessionId" = "id",
): Promise<ResolveResult> {
  const sessionId = c.req.param(paramName) ?? "";
  return resolveSessionById(c, sessionId);
}

/** Resolve an explicit id with the same authorization and read barrier as routes. */
export async function resolveSessionById(
  c: Context,
  sessionId: string,
): Promise<ResolveResult> {
  const store = c.get("store");
  const session = await store.getSession(sessionId);
  if (!session) {
    return {
      ok: false,
      response: c.json(
        errorBody(`Session not found: ${sessionId}`, {
          code: SESSION_NOT_FOUND_CODE,
        }),
        404,
      ),
    };
  }
  const denied = checkSessionOwner(c, session);
  if (denied) {
    return { ok: false, response: denied };
  }
  const resolved = await recoverStalePendingBranchRewrite(c, store, session);
  if (sessionIncarnationIdentity(resolved) !== sessionIncarnationIdentity(session)) {
    return {
      ok: false,
      response: c.json(
        errorBody("Session was replaced while the request was waiting", {
          code: SESSION_INCARNATION_CHANGED_CODE,
        }),
        409,
      ),
    };
  }
  if (c.req.method === "GET" || c.req.method === "HEAD") {
    c.set("sessionReadIncarnation", {
      sessionId,
      identity: sessionIncarnationIdentity(resolved),
    });
  }
  return { ok: true, session: resolved };
}

/**
 * Response-side half of the session read barrier.
 *
 * A route may authorize an old session row, yield during its data lookup, and
 * then read a newly-created session with the same public id. Rechecking after
 * the handler finishes turns that interleaving into a 409 instead of returning
 * data from an incarnation the caller never authorized.
 */
export async function verifyResolvedSessionRead(
  c: Context,
): Promise<Response | undefined> {
  const expected = c.get("sessionReadIncarnation");
  if (!expected) return undefined;
  const live = await c.get("store").getSession(expected.sessionId);
  if (live && sessionIncarnationIdentity(live) === expected.identity) {
    return undefined;
  }
  return c.json(
    errorBody("Session was replaced while the request was reading", {
      code: SESSION_INCARNATION_CHANGED_CODE,
    }),
    409,
  );
}
