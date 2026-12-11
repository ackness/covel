/**
 * `GET /api/media/:id?token=<signed>` — short-lived signed access to MediaStore.
 *
 * SPEC §5.1 (g): MediaRef.id is content-addressable so an unauthenticated
 * GET would let any caller dereference any asset they happened to learn an
 * id for. This route enforces three checks before streaming bytes:
 *
 *   1. The query-string `token` verifies under the active HMAC secret AND
 *      the token's id matches the URL parameter.
 *   2. `MediaStore.lookup(id)` confirms the asset exists.
 *   3. The session in the token (`token.sessionId`) is the asset owner OR
 *      has a row in `media_refs` for this asset.
 *
 * On success the route streams bytes back with a long `immutable`
 * `Cache-Control` (the id is content-addressable, so cached responses
 * can never go stale) and an `ETag` matching the id, so subsequent
 * `If-None-Match` requests short-circuit to `304`.
 *
 * The route NEVER leaks stack traces or internal paths; all error
 * branches return JSON `{ error, code }` with HTTP-appropriate status
 * codes. The bootstrap-level `app.onError` already strips error
 * messages in production but we double-up here so a thrown `Error`
 * inside the route never surfaces uncaught.
 */

import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { MEDIA_PIN_REF_PREFIX } from "@covel/shared";
import type { MediaRef } from "@covel/shared";
import type { DataStore, MediaLifecyclePolicy, MediaStore } from "@covel/store";
import {
  getMediaTokenSecret,
  verifyMediaToken,
} from "../../middleware/media-token.js";
import { checkSessionOwner } from "./session/session-guard.js";
import { hostProfileOf, requireAccess } from "../../host-profile.js";
import { withLockedSessionMutation } from "./session/locked-mutation.js";
import { rateLimiter, singleFlight } from "../../middleware/rate-limit.js";
import { errorBody } from "../../api-error.js";
import { etagMatches } from "../../middleware/api-compression.js";
import {
  DEFAULT_SCAN_LIMIT_PER_SESSION,
  scanMediaReferences,
} from "./media-reference-scan.js";
import {
  MEDIA_LIBRARY_TOKEN_SCOPE,
  isMediaLibraryAvailable,
  registerMediaLibraryRoutes,
} from "./media-library.js";

/**
 * Module augmentation so `c.get('mediaStore')` / `c.set('mediaStore', ...)`
 * type-check across the server. The field is optional during the P0-a
 * runtime-wiring window so a misconfigured deployment surfaces as 503
 * here rather than a hard 500 in route-loading code.
 */
declare module "hono" {
  interface ContextVariableMap {
    store: DataStore;
    mediaStore?: MediaStore;
  }
}

export const mediaRoutes = new Hono();

/**
 * Threshold below which we read the entire asset into memory before
 * responding (faster path for tiny thumbnails / icons). Anything larger
 * MUST stream via `openReadStream` to avoid V8 ArrayBuffer pressure.
 *
 * 1 MiB matches the SPEC requirement and aligns with the LLM replay
 * cache's per-entry budget.
 */
const STREAM_THRESHOLD_BYTES = 1 * 1024 * 1024;

type ErrorCode =
  | "conflict"
  | "invalid_request"
  | "invalid_token"
  | "forbidden"
  | "not_found"
  | "internal"
  | "unavailable"
  | "limit_exceeded";

type ErrorStatus = 400 | 401 | 403 | 404 | 409 | 413 | 500 | 503;

function jsonError(
  code: ErrorCode,
  message: string,
  status: ErrorStatus,
): Response {
  return new Response(JSON.stringify(errorBody(message, { code })), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

/**
 * `POST /api/media?sessionId=<id>` — player image upload.
 *
 * Accepts a raw image body (`Content-Type` = the file's MIME), content-
 * addresses it into the media store, and records the session as owner + ref
 * so the session's signed media-token can read it back. Used by the portrait
 * gallery's "replace" action so a player uploads a picture instead of
 * hand-entering a sha256 id. The request-body-limit middleware grants this
 * exact path the 20 MB image budget (default is 1 MB).
 */
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

/** Scriptable image type — rejected on upload, neutered on read. */
const SVG_MIME = "image/svg+xml";

/**
 * The raster type the leading bytes declare, or undefined when they match none
 * of the formats the player-facing gallery handles. The header alone is client
 * controlled, so the bytes decide what is stored and served back.
 */
function sniffImageMime(bytes: Uint8Array): string | undefined {
  const startsWith = (sig: readonly number[], at = 0) =>
    sig.every((b, i) => bytes[at + i] === b);
  if (startsWith([0x89, 0x50, 0x4e, 0x47])) return "image/png";
  if (startsWith([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith([0x47, 0x49, 0x46, 0x38])) return "image/gif";
  if (
    startsWith([0x52, 0x49, 0x46, 0x46]) &&
    startsWith([0x57, 0x45, 0x42, 0x50], 8)
  )
    return "image/webp";
  if (startsWith([0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69], 4))
    return "image/avif";
  if (startsWith([0x42, 0x4d])) return "image/bmp";
  return undefined;
}

function normalizeMimeType(value: string): string {
  // Browsers compare the MIME essence without case or parameter differences.
  return value.split(";", 1)[0]!.trim().toLowerCase();
}

// 20 MB per request — keep the per-IP budget tight so repeat uploads can't
// hammer storage.
mediaRoutes.post("/", rateLimiter({ max: 10 }), async (c) => {
  const mediaStore = c.get("mediaStore");
  if (!mediaStore) {
    return jsonError("unavailable", "media store not configured", 503);
  }
  const sessionId = c.req.query("sessionId");
  if (!sessionId) {
    return jsonError(
      "invalid_request",
      "sessionId query param is required",
      400,
    );
  }
  // Owner guard: the upload records ownership + a media ref for
  // `sessionId`, so hosted and production browser-private requests must own
  // that session. The live-session/incarnation check below is required
  // everywhere so uploads cannot attach to a deleted or recreated session.
  const initialSession = await c.get("store").getSession(sessionId);
  if (!initialSession) {
    return jsonError("not_found", `session ${sessionId} not found`, 404);
  }
  const denied = checkSessionOwner(c, initialSession);
  if (denied) return denied;
  const mime = normalizeMimeType(c.req.header("content-type") ?? "");
  if (!mime.startsWith("image/")) {
    return jsonError(
      "invalid_request",
      "only image/* uploads are accepted",
      400,
    );
  }
  // SVG is an active content type, not an opaque raster: opened top-level it
  // executes script on the app origin, so a (correctly signed) media URL
  // becomes a delivery vector for stealing `covel:keys` out of localStorage.
  // `nosniff` does not help — it blocks sniffing, not SVG's own scripting.
  if (mime === SVG_MIME) {
    return jsonError(
      "invalid_request",
      "image/svg+xml uploads are not accepted",
      400,
    );
  }
  const bytes = new Uint8Array(await c.req.arrayBuffer());
  if (bytes.byteLength === 0) {
    return jsonError("invalid_request", "empty upload body", 400);
  }
  if (bytes.byteLength > MAX_UPLOAD_BYTES) {
    return jsonError(
      "limit_exceeded",
      "image exceeds the 20 MB upload limit",
      413,
    );
  }
  const sniffed = sniffImageMime(bytes);
  if (!sniffed) {
    return jsonError(
      "invalid_request",
      "the body is not a PNG, JPEG, GIF, WebP, AVIF or BMP image",
      400,
    );
  }
  // Pin the bytes until the session's claims are recorded under the lock, so
  // a cleanup running in between cannot delete them.
  const pin = `${MEDIA_PIN_REF_PREFIX}${randomUUID()}`;
  const ref = await mediaStore.put(bytes, sniffed, undefined, {
    sessionId: pin,
  });
  try {
    return await withLockedSessionMutation({
      c,
      store: c.get("store"),
      sessionLock: c.get("sessionLock"),
      sessionId,
      expectedSession: initialSession,
      allowedStatuses: ["active"],
      mutate: async () => {
        await mediaStore.claimAssets([{ id: ref.id, sessionId }]);
        return c.json({ id: ref.id, mime: ref.mime, size: ref.size }, 201);
      },
    });
  } finally {
    // Unbound bytes from a rejected upload remain eligible for GC.
    await mediaStore.removeRef(ref.id, pin).catch((error: unknown) => {
      console.warn(
        "[media] failed to release a temporary media reference:",
        error instanceof Error ? error.message : String(error),
      );
    });
  }
});

/**
 * Age after which a cleanup run releases a temporary pin reference
 * (`media-pin:<uuid>`) of a world-data import, upload or runtime write. A
 * writer holds its pin for one request or call, so one this old was left by a
 * crash or a failed release. Fixed, and far above any write's duration, so a
 * run never takes a pin a writer still needs.
 */
export const ABANDONED_MEDIA_PIN_MAX_AGE_MS = 24 * 60 * 60 * 1000;

interface CleanupRequestBody {
  readonly dryRun?: unknown;
  readonly maxBytes?: unknown;
  readonly maxAgeMs?: unknown;
  readonly keepRecentBytes?: unknown;
  readonly scanLimit?: unknown;
}

function optionalBoolean(value: unknown): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new Error("expected boolean");
  }
  return value;
}

function optionalNonNegativeNumber(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error("expected non-negative number");
  }
  return value;
}

function optionalPositiveInteger(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error("expected positive integer");
  }
  return value;
}

/**
 * `POST /api/media/cleanup` — destructive maintenance endpoint.
 *
 * Hardening summary:
 *
 *   1. Disabled by default: must set `COVEL_MEDIA_CLEANUP_ENABLED=true`
 *      (the host profile's `retention.mediaCleanup`).
 *   2. The host profile's `media.cleanup` rule: closed on
 *      `DEPLOYMENT_TIER=commercial` (which refuses to start with the switch
 *      on); `demo` requires the operator credential before the route
 *      inspects cleanup policy.
 *   3. `dryRun:false` requires an explicit `X-Confirm-Cleanup: yes` header
 *      so an automated job or curl typo cannot delete bytes.
 *   4. Single-flight wrapper prevents two cleanup runs from racing each
 *      other (the protected-id scan is expensive; concurrent runs would
 *      double the load and risk inconsistent inventories).
 *   5. Temporary pin references (`media-pin:<uuid>`) older than
 *      {@link ABANDONED_MEDIA_PIN_MAX_AGE_MS} are released (reported only
 *      in a dry run); younger ones keep protecting their bytes.
 *   6. Per-session row-scan cap (`scanLimit`, default 1_000) refuses to
 *      silently truncate. Operators may raise it explicitly, but the
 *      route never quietly skips rows — that would risk deleting still-
 *      referenced media.
 */
mediaRoutes.post("/cleanup", singleFlight(), async (c) => {
  // The host profile's `media.cleanup` rule first, before the body is read:
  // closed (503) on commercial, where no admin auth is wired; the operator
  // token on demo; open on the self tier.
  const denied = requireAccess(c, "media.cleanup");
  if (denied) return denied;

  if (!hostProfileOf(c).retention.mediaCleanup) {
    return jsonError("forbidden", "cleanup endpoint disabled", 403);
  }

  const store = c.get("store");
  const mediaStore = c.get("mediaStore");
  if (!mediaStore) {
    return jsonError("unavailable", "media store not configured", 503);
  }

  let body: CleanupRequestBody = {};
  const rawBody = await c.req.text();
  if (rawBody.trim().length > 0) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return jsonError("invalid_request", "invalid cleanup request body", 400);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return jsonError("invalid_request", "invalid cleanup request body", 400);
    }
    body = parsed as CleanupRequestBody;
  }

  let policy: MediaLifecyclePolicy;
  let scanLimit: number;
  try {
    const dryRun = optionalBoolean(body.dryRun) ?? true;
    policy = {
      dryRun,
      expireRefs: {
        sessionIdPrefix: MEDIA_PIN_REF_PREFIX,
        maxAgeMs: ABANDONED_MEDIA_PIN_MAX_AGE_MS,
      },
      ...(body.maxAgeMs === undefined
        ? {}
        : { maxAgeMs: optionalNonNegativeNumber(body.maxAgeMs) }),
      ...(body.maxBytes === undefined
        ? {}
        : { maxBytes: optionalNonNegativeNumber(body.maxBytes) }),
      ...(body.keepRecentBytes === undefined
        ? {}
        : { keepRecentBytes: optionalNonNegativeNumber(body.keepRecentBytes) }),
    };
    scanLimit =
      optionalPositiveInteger(body.scanLimit) ?? DEFAULT_SCAN_LIMIT_PER_SESSION;
  } catch {
    return jsonError(
      "invalid_request",
      "cleanup policy values must be boolean / non-negative numbers / positive integer for scanLimit",
      400,
    );
  }

  // Destructive runs require an explicit out-of-band confirmation so a
  // misconfigured automation job or accidental curl cannot delete bytes.
  if (policy.dryRun === false) {
    const confirm = c.req.header("x-confirm-cleanup");
    if (confirm !== "yes") {
      return jsonError(
        "invalid_request",
        "confirmation header missing: set X-Confirm-Cleanup: yes for destructive runs",
        400,
      );
    }
  }

  try {
    const scan = await scanMediaReferences(store, mediaStore, {
      maxScanRowsPerSession: scanLimit,
    });
    if (scan.limitExceeded) {
      return jsonError(
        "limit_exceeded",
        `scan limit exceeded for session ${scan.limitExceededSessionId ?? "<unknown>"} ` +
          `(>${scanLimit} rows); raise scanLimit or shrink scope`,
        400,
      );
    }
    const result = await mediaStore.cleanup(
      new Set(scan.usedBy.keys()),
      policy,
    );
    return new Response(JSON.stringify({ ok: true, policy, result }), {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  } catch {
    return jsonError("internal", "media cleanup failed", 500);
  }
});

// Registered before `/:id` so `library` is not read as a media ID.
registerMediaLibraryRoutes(mediaRoutes);

mediaRoutes.get("/:id", async (c) => {
  const id = c.req.param("id");
  const token = c.req.query("token");

  if (!id || typeof id !== "string" || id.length === 0) {
    return jsonError("invalid_request", "media id is required", 400);
  }
  if (!token || typeof token !== "string") {
    return jsonError(
      "invalid_request",
      "token query parameter is required",
      400,
    );
  }

  // Resolve the secret lazily so the dev-mode warning fires only when the
  // route is actually hit, not at import time.
  let secret: string;
  try {
    secret = getMediaTokenSecret();
  } catch {
    // Production missing-secret path. Don't leak the underlying message.
    return jsonError("internal", "media token signing is not configured", 500);
  }

  const verdict = verifyMediaToken(token, id, secret);
  if (!verdict.ok) {
    return jsonError("invalid_token", `token ${verdict.reason}`, 401);
  }

  const store = c.get("mediaStore");
  if (!store) {
    // P0-a transitional: Codex A hasn't wired the real MediaStore yet.
    return jsonError("unavailable", "media store not configured", 503);
  }

  // Asset existence + ownership check.
  let lookup: Awaited<ReturnType<MediaStore["lookup"]>>;
  try {
    lookup = await store.lookup(id);
  } catch {
    return jsonError("internal", "media lookup failed", 500);
  }
  if (!lookup) {
    return jsonError("not_found", "media not found", 404);
  }

  // A library token names no session: it is issued by the media library
  // listing, which exists only where one player owns every stored asset.
  const libraryToken = verdict.sessionId === MEDIA_LIBRARY_TOKEN_SCOPE;
  let allowed = libraryToken
    ? isMediaLibraryAvailable(c)
    : lookup.ownerSessionId === verdict.sessionId;
  if (!allowed && !libraryToken) {
    try {
      allowed = await store.isReferencedBy(id, verdict.sessionId);
    } catch {
      return jsonError("internal", "media reference check failed", 500);
    }
  }
  if (!allowed) {
    return jsonError("forbidden", "session does not reference this media", 403);
  }

  // Harden historical SVG values on cache revalidation as well as full reads.
  const svgHeaders: Record<string, string> =
    normalizeMimeType(lookup.mime) === SVG_MIME
      ? {
          "content-disposition": "attachment",
          "content-security-policy": "sandbox",
        }
      : {};

  // ETag short-circuit. id is the SHA-256 of the bytes, so any cached
  // response is permanently fresh.
  const etag = `"${id}"`;
  if (etagMatches(c.req.header("if-none-match"), etag)) {
    return new Response(null, {
      status: 304,
      headers: {
        etag,
        "cache-control": "private, max-age=300, immutable",
        ...svgHeaders,
      },
    });
  }

  const ref: MediaRef = { id, mime: lookup.mime, size: lookup.size };

  // Streaming path for >1 MiB assets, eager Buffer for the rest.
  const baseHeaders: Record<string, string> = {
    "content-type": lookup.mime,
    "content-length": String(lookup.size),
    etag,
    "cache-control": "private, max-age=300, immutable",
    // Asset is opaque content; instruct browsers not to sniff alternate types.
    "x-content-type-options": "nosniff",
    // Uploads reject SVG, but rows predating that ban (or written by another
    // media producer) must still never render inline on the app origin.
    ...svgHeaders,
  };

  try {
    if (
      lookup.size > STREAM_THRESHOLD_BYTES &&
      typeof store.openReadStream === "function"
    ) {
      const stream = await store.openReadStream(ref);
      return new Response(stream, { status: 200, headers: baseHeaders });
    }

    const bytes = await store.get(ref);
    // Normalise to a fresh ArrayBuffer-backed view. `Response` body init
    // requires `BufferSource | Blob | ...`; Node's `Buffer` (and some
    // SharedArrayBuffer-backed Uint8Arrays) don't satisfy that under
    // strict lib typings, so we copy into a plain ArrayBuffer.
    let body: ArrayBuffer;
    if (bytes instanceof Uint8Array) {
      body = bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength,
      ) as ArrayBuffer;
    } else {
      body = await (bytes as Blob).arrayBuffer();
    }
    return new Response(body, { status: 200, headers: baseHeaders });
  } catch {
    return jsonError("internal", "media read failed", 500);
  }
});
