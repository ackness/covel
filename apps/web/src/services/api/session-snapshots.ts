import type { CursorPage, PageCursor } from "@covel/shared";
import {
  trialForkCompatibilityResultSchema,
  type TrialForkCompatibilityResult,
} from "@covel/shared/world-content";
import { z } from "zod";
import {
  clearSessionToken,
  getSessionToken,
  storeCreatedSessionToken,
} from "../session-credentials.js";
import { ignoreError } from "@/lib/ignore-error.js";
import { ApiError, request } from "./request.js";

const snapshotSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(["auto", "manual", "fork"]),
  completedPlayerTurns: z.number().int().nonnegative(),
  createdAt: z.iso.datetime({ offset: true }),
});

const snapshotPageSchema = z.object({
  items: z.array(snapshotSchema),
  nextCursor: z.string().nullable(),
});

const forkResponseSchema = z.object({
  sessionId: z.string().min(1),
  forkSnapshotId: z.string().min(1),
  missingMediaCount: z.number().int().nonnegative(),
  ownerToken: z.string().min(1),
});

const savedSnapshotSchema = snapshotSchema
  .omit({ completedPlayerTurns: true })
  .extend({
    payload: z.object({
      session: snapshotSchema.pick({ completedPlayerTurns: true }),
    }),
  })
  .transform(({ payload, ...snapshot }) => ({
    ...snapshot,
    ...payload.session,
  }));

export type SessionSnapshotItem = z.infer<typeof snapshotSchema>;
export type SessionForkResult = Omit<
  z.infer<typeof forkResponseSchema>,
  "ownerToken"
>;
export type { TrialForkCompatibilityResult };

export interface TrialForkOptions {
  /** Target world revision ID for a Trial-R2 fork. */
  readonly targetWorldRevisionId?: string;
}

/** Extract structured Trial-R2 compatibility issues from a 409 fork error, else null. */
export function parseTrialForkCompatibilityError(
  error: unknown,
): TrialForkCompatibilityResult | null {
  if (!(error instanceof ApiError) || error.status !== 409) return null;
  try {
    const parsed = trialForkCompatibilityResultSchema.safeParse(
      JSON.parse(error.body),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function listSessionSnapshots(
  sessionId: string,
  cursor?: PageCursor,
): Promise<CursorPage<SessionSnapshotItem>> {
  const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
  return request(
    `/api/sessions/${encodeURIComponent(sessionId)}/snapshots${query}`,
    {
      schema: snapshotPageSchema,
      silentErrors: true,
    },
  );
}

export function createSessionSnapshot(
  sessionId: string,
): Promise<SessionSnapshotItem> {
  return request(`/api/sessions/${encodeURIComponent(sessionId)}/snapshots`, {
    method: "POST",
    schema: savedSnapshotSchema,
    silentErrors: true,
  });
}

/** Preview Trial-R2 fork compatibility without creating a child session. */
export function previewSessionFork(
  sessionId: string,
  fromSnapshotId: string,
  targetWorldRevisionId?: string,
): Promise<TrialForkCompatibilityResult> {
  return request(`/api/sessions/${encodeURIComponent(sessionId)}/fork`, {
    method: "POST",
    operatorAuth: true,
    body: JSON.stringify({
      fromSnapshotId,
      ...(targetWorldRevisionId ? { targetWorldRevisionId } : {}),
      dryRun: true,
    }),
    schema: trialForkCompatibilityResultSchema,
    silentErrors: true,
  });
}

export async function forkSessionFromSnapshot(
  sessionId: string,
  fromSnapshotId: string,
  saveName?: string,
  options?: TrialForkOptions,
): Promise<SessionForkResult> {
  await getSessionToken("");
  const { ownerToken, ...fork } = await request(
    `/api/sessions/${encodeURIComponent(sessionId)}/fork`,
    {
      method: "POST",
      operatorAuth: true,
      body: JSON.stringify({
        fromSnapshotId,
        saveName,
        ...(options?.targetWorldRevisionId
          ? { targetWorldRevisionId: options.targetWorldRevisionId }
          : {}),
      }),
      schema: forkResponseSchema,
      silentErrors: true,
    },
  );
  try {
    await storeCreatedSessionToken(fork.sessionId, ownerToken, undefined);
  } catch (error) {
    await request(`/api/sessions/${encodeURIComponent(fork.sessionId)}`, {
      method: "DELETE",
      headers: { "X-Session-Token": ownerToken },
      silentErrors: true,
    })
      .then(() => clearSessionToken(fork.sessionId, ownerToken))
      .catch(ignoreError("clean up fork without a stored credential"));
    throw error;
  }
  return fork;
}
