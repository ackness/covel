import {
  SettingsRevisionConflictError,
  type SettingsStoreApi,
} from "@covel/settings";
import { z } from "zod";
import { emitToast } from "@/lib/toast-channel.js";
import { formatSafeErrorDetail, getReadingLabels } from "./reading-labels.js";

export const READING_TARGET_KEY = "ui.expandTurnUpdates" as const;
const DEFAULT_PROPOSAL_TTL_MS = 120_000;

export type ProposalStatus =
  "pending" | "applied" | "rejected" | "superseded" | "expired" | "failed";

export interface ExpandUpdatesReadResult {
  readonly value: boolean;
  readonly writable: boolean;
  readonly overridden: boolean;
}

export interface ProposalSnapshot {
  readonly dialogInstanceId: string;
  readonly requestId: string;
  readonly baseValue: boolean;
  readonly baseHas: boolean;
  readonly proposedValue: boolean;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly status: ProposalStatus;
  readonly errorCode?: string;
  readonly persistedValue?: boolean;
}

export interface ProposeResult {
  readonly accepted: boolean;
  readonly status: ProposalStatus | "conflict" | "busy" | "noop" | "invalid";
  readonly code?: string;
  readonly proposal?: ProposalSnapshot;
}

export interface ApplyReceipt {
  readonly ok: boolean;
  readonly status: Exclude<ProposalStatus, "pending">;
  readonly persistedValue?: boolean;
  readonly errorCode?: string;
}

export interface ReadingHostState {
  readonly dialogInstanceId: string;
  readonly active: boolean;
  readonly applying: boolean;
  readonly applyCount: number;
  readonly proposal: ProposalSnapshot | null;
  readonly lastStatus: ProposalStatus | "noop" | "idle";
}

type StoredReceipt =
  | {
      readonly kind: "noop";
      readonly proposedValue: boolean;
    }
  | {
      readonly kind: "terminal";
      readonly proposedValue: boolean;
      readonly proposal: ProposalSnapshot;
    };

const ProposeInputSchema = z
  .object({
    value: z.boolean(),
    requestId: z.string().trim().min(1).max(128),
  })
  .strict();

function freezeSnapshot(snapshot: ProposalSnapshot): ProposalSnapshot {
  return Object.freeze({ ...snapshot });
}

function classifyError(error: unknown): string {
  if (error instanceof SettingsRevisionConflictError)
    return "revision_conflict";
  if (error instanceof DOMException && error.name === "QuotaExceededError") {
    return "quota_exceeded";
  }
  if (error instanceof Error && error.message.includes("not initialized")) {
    return "not_hydrated";
  }
  return "persistence_failed";
}

export interface ReadingProposalHost {
  readonly dialogInstanceId: string;
  attach(): () => void;
  propose(input: unknown): ProposeResult;
  getState(): ReadingHostState;
  subscribe(listener: () => void): () => void;
  invalidateForHumanEdit(): void;
  invalidateOnContextLeave(): void;
  apply(
    expectedRequestId: string,
    expectedDialogInstanceId?: string,
  ): Promise<ApplyReceipt>;
  reject(
    expectedRequestId: string,
    expectedDialogInstanceId?: string,
  ): ApplyReceipt;
  dispose(): void;
}

export function createReadingProposalHost(
  store: SettingsStoreApi,
  options: {
    dialogInstanceId: string;
    ttlMs?: number;
    now?: () => number;
    getLocale?: () => string | undefined;
  },
): ReadingProposalHost {
  const ttlMs = options.ttlMs ?? DEFAULT_PROPOSAL_TTL_MS;
  const now = options.now ?? (() => Date.now());
  const listeners = new Set<() => void>();
  const receipts = new Map<string, StoredReceipt>();

  let active = false;
  let attached = false;
  let attachToken = 0;
  let unsubscribeStore: (() => void) | null = null;
  let ttlTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  let applying = false;
  let queued = false;
  let applyCount = 0;
  let lastStatus: ReadingHostState["lastStatus"] = "idle";
  let proposal: ProposalSnapshot | null = null;
  let inFlightRequest: ProposalSnapshot | null = null;
  let queueTail: Promise<void> = Promise.resolve();

  const buildState = (): ReadingHostState =>
    Object.freeze({
      dialogInstanceId: options.dialogInstanceId,
      active,
      applying: applying || queued,
      applyCount,
      proposal: proposal ? freezeSnapshot(proposal) : null,
      lastStatus,
    });
  let cachedState: ReadingHostState = buildState();

  const clearTtlTimer = () => {
    if (ttlTimer !== null) {
      clearTimeout(ttlTimer);
      ttlTimer = null;
    }
  };

  const notify = () => {
    cachedState = buildState();
    for (const listener of [...listeners]) listener();
  };

  const recordTerminal = (
    current: ProposalSnapshot,
    status: Exclude<ProposalStatus, "pending">,
    extra?: { errorCode?: string; persistedValue?: boolean },
  ): ProposalSnapshot => {
    clearTtlTimer();
    const next = freezeSnapshot({
      ...current,
      status,
      ...(extra?.errorCode ? { errorCode: extra.errorCode } : {}),
      ...(extra?.persistedValue !== undefined
        ? { persistedValue: extra.persistedValue }
        : {}),
    });
    proposal = next;
    lastStatus = status;
    receipts.set(current.requestId, {
      kind: "terminal",
      proposedValue: current.proposedValue,
      proposal: next,
    });
    return next;
  };

  const expireIfPastTtl = (): boolean => {
    if (!proposal || proposal.status !== "pending") return false;
    if (now() < proposal.expiresAt) return false;
    recordTerminal(proposal, "expired", { errorCode: "proposal_expired" });
    return true;
  };

  const scheduleTtlTimer = (pending: ProposalSnapshot) => {
    clearTtlTimer();
    if (!attached || disposed || applying || queued) return;
    const delayMs = Math.max(0, pending.expiresAt - now());
    ttlTimer = setTimeout(() => {
      ttlTimer = null;
      if (disposed || !attached || applying || queued) return;
      if (!proposal || proposal.requestId !== pending.requestId) return;
      if (expireIfPastTtl()) {
        notify();
      } else if (proposal.status === "pending") {
        scheduleTtlTimer(proposal);
      }
    }, delayMs);
  };

  const handleStoreChange = () => {
    if (disposed || applying) return;
    if (!proposal || proposal.status !== "pending") return;
    const currentValue = Boolean(store.get<boolean>(READING_TARGET_KEY));
    const currentHas = store.has(READING_TARGET_KEY);
    if (
      currentValue !== proposal.baseValue ||
      currentHas !== proposal.baseHas
    ) {
      recordTerminal(proposal, "superseded", { errorCode: "state_changed" });
      notify();
    }
  };

  const detachInternal = (errorCode: string) => {
    clearTtlTimer();
    if (unsubscribeStore) {
      unsubscribeStore();
      unsubscribeStore = null;
    }
    attached = false;
    active = false;
    if (!applying && !queued && proposal && proposal.status === "pending") {
      recordTerminal(proposal, "expired", { errorCode });
    }
    notify();
  };

  const enqueueApply = <T>(work: () => Promise<T>): Promise<T> => {
    const run = queueTail.then(work);
    queueTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const resolveLocale = (): string | undefined => {
    const fromCallback = options.getLocale?.();
    if (fromCallback) return fromCallback;
    const fromStore = store.get<string>("ui.locale");
    return typeof fromStore === "string" && fromStore ? fromStore : undefined;
  };

  const checkGeneration = (
    expectedDialogInstanceId?: string,
  ): ApplyReceipt | null => {
    if (
      expectedDialogInstanceId !== undefined &&
      expectedDialogInstanceId !== options.dialogInstanceId
    ) {
      return {
        ok: false,
        status: "superseded",
        errorCode: "stale_host_generation",
      };
    }
    return null;
  };

  return {
    dialogInstanceId: options.dialogInstanceId,

    attach(): () => void {
      if (disposed) return () => undefined;
      const token = ++attachToken;
      if (!attached) {
        unsubscribeStore = store.subscribe(
          READING_TARGET_KEY,
          handleStoreChange,
        );
        attached = true;
      }
      active = true;
      if (proposal && proposal.status === "pending" && !applying && !queued) {
        if (!expireIfPastTtl()) {
          scheduleTtlTimer(proposal);
        }
      }
      notify();
      return () => {
        if (token !== attachToken) return;
        detachInternal("context_left");
      };
    },

    getState: (): ReadingHostState => cachedState,

    subscribe: (listener: () => void): (() => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    propose(input: unknown): ProposeResult {
      if (disposed || !active) {
        return { accepted: false, status: "invalid", code: "host_inactive" };
      }
      if (!store.isHydrated()) {
        return { accepted: false, status: "invalid", code: "not_hydrated" };
      }
      const parsed = ProposeInputSchema.safeParse(input);
      if (!parsed.success) {
        return { accepted: false, status: "invalid", code: "invalid_payload" };
      }

      const { value, requestId } = parsed.data;

      // Never expire or replace an in-flight/queued proposal while store write runs.
      if (queued || applying) {
        const activePending = inFlightRequest ?? proposal;
        if (activePending && activePending.requestId === requestId) {
          if (activePending.proposedValue === value) {
            return {
              accepted: true,
              status: "pending",
              code: "applying_in_progress",
              proposal: freezeSnapshot(activePending),
            };
          }
          return {
            accepted: false,
            status: "conflict",
            code: "request_id_conflict",
          };
        }
        return {
          accepted: false,
          status: "busy",
          code: "applying_in_progress",
        };
      }

      if (expireIfPastTtl()) {
        notify();
      }

      const previous = receipts.get(requestId);
      if (previous) {
        if (previous.proposedValue !== value) {
          return {
            accepted: false,
            status: "conflict",
            code: "request_id_conflict",
          };
        }
        if (previous.kind === "noop") {
          return {
            accepted: false,
            status: "noop",
            code: "already_at_value",
          };
        }
        return {
          accepted: false,
          status: previous.proposal.status,
          code: "already_terminal",
          proposal: freezeSnapshot(previous.proposal),
        };
      }

      if (proposal && proposal.status === "pending") {
        if (proposal.requestId === requestId) {
          if (proposal.proposedValue === value) {
            return {
              accepted: true,
              status: "pending",
              proposal: freezeSnapshot(proposal),
            };
          }
          return {
            accepted: false,
            status: "conflict",
            code: "request_id_conflict",
          };
        }
        return {
          accepted: false,
          status: "busy",
          code: "proposal_already_pending",
        };
      }

      const currentValue = Boolean(store.get<boolean>(READING_TARGET_KEY));
      const currentHas = store.has(READING_TARGET_KEY);
      if (value === currentValue) {
        receipts.set(requestId, { kind: "noop", proposedValue: value });
        lastStatus = "noop";
        notify();
        return { accepted: false, status: "noop", code: "already_at_value" };
      }

      const createdAt = now();
      const nextProposal = freezeSnapshot({
        dialogInstanceId: options.dialogInstanceId,
        requestId,
        baseValue: currentValue,
        baseHas: currentHas,
        proposedValue: value,
        createdAt,
        expiresAt: createdAt + ttlMs,
        status: "pending",
      });
      proposal = nextProposal;
      lastStatus = "pending";
      scheduleTtlTimer(nextProposal);
      notify();
      return { accepted: true, status: "pending", proposal: nextProposal };
    },

    invalidateForHumanEdit(): void {
      if (disposed || applying || queued) return;
      if (!proposal || proposal.status !== "pending") return;
      recordTerminal(proposal, "superseded", { errorCode: "human_edit" });
      notify();
    },

    invalidateOnContextLeave(): void {
      active = false;
      clearTtlTimer();
      if (disposed || applying || queued) {
        cachedState = buildState();
        return;
      }
      if (!proposal || proposal.status !== "pending") {
        notify();
        return;
      }
      recordTerminal(proposal, "expired", { errorCode: "context_left" });
      notify();
    },

    reject(
      expectedRequestId: string,
      expectedDialogInstanceId?: string,
    ): ApplyReceipt {
      const generationMismatch = checkGeneration(expectedDialogInstanceId);
      if (generationMismatch) return generationMismatch;

      if (applying || queued) {
        return {
          ok: false,
          status: "rejected",
          errorCode: "applying_in_progress",
        };
      }
      if (disposed || !active) {
        return {
          ok: false,
          status:
            proposal && proposal.status !== "pending"
              ? proposal.status
              : "expired",
          errorCode: disposed ? "host_disposed" : "host_inactive",
        };
      }
      if (!proposal || proposal.status !== "pending") {
        return {
          ok: false,
          status:
            proposal && proposal.status !== "pending"
              ? proposal.status
              : "rejected",
          errorCode:
            proposal && proposal.requestId !== expectedRequestId
              ? "stale_request_id"
              : "not_pending",
        };
      }
      if (proposal.requestId !== expectedRequestId) {
        return {
          ok: false,
          status: "superseded",
          errorCode: "stale_request_id",
        };
      }
      if (expireIfPastTtl()) {
        notify();
        return {
          ok: false,
          status: "expired",
          errorCode: "proposal_expired",
        };
      }
      recordTerminal(proposal, "rejected");
      notify();
      return { ok: true, status: "rejected" };
    },

    apply(
      expectedRequestId: string,
      expectedDialogInstanceId?: string,
    ): Promise<ApplyReceipt> {
      const generationMismatch = checkGeneration(expectedDialogInstanceId);
      if (generationMismatch) return Promise.resolve(generationMismatch);

      if (applying || queued) {
        return Promise.resolve({
          ok: false,
          status:
            proposal && proposal.status !== "pending"
              ? proposal.status
              : "rejected",
          errorCode: "applying_in_progress",
        });
      }
      if (disposed || !active) {
        return Promise.resolve({
          ok: false,
          status:
            proposal && proposal.status !== "pending"
              ? proposal.status
              : "expired",
          errorCode: disposed ? "host_disposed" : "host_inactive",
        });
      }
      if (!proposal || proposal.status !== "pending") {
        return Promise.resolve({
          ok: false,
          status:
            proposal && proposal.status !== "pending"
              ? proposal.status
              : "rejected",
          errorCode:
            proposal && proposal.requestId !== expectedRequestId
              ? "stale_request_id"
              : "not_pending",
        });
      }
      if (proposal.requestId !== expectedRequestId) {
        return Promise.resolve({
          ok: false,
          status: "superseded",
          errorCode: "stale_request_id",
        });
      }

      queued = true;
      inFlightRequest = freezeSnapshot(proposal);
      notify();

      return enqueueApply(async () => {
        try {
          if (disposed || !active) {
            const target = inFlightRequest ?? proposal;
            if (target && target.status === "pending") {
              recordTerminal(target, "expired", {
                errorCode: "context_left",
              });
            }
            return {
              ok: false,
              status: "expired",
              errorCode: "context_left",
            };
          }

          if (
            !proposal ||
            proposal.requestId !== expectedRequestId ||
            proposal.status !== "pending"
          ) {
            return {
              ok: false,
              status:
                proposal && proposal.status !== "pending"
                  ? proposal.status
                  : "superseded",
              errorCode: "not_pending",
            };
          }

          if (expireIfPastTtl()) {
            return {
              ok: false,
              status: "expired",
              errorCode: "proposal_expired",
            };
          }

          if (!store.isHydrated()) {
            recordTerminal(proposal, "failed", { errorCode: "not_hydrated" });
            return {
              ok: false,
              status: "failed",
              errorCode: "not_hydrated",
            };
          }

          const currentValue = Boolean(store.get<boolean>(READING_TARGET_KEY));
          const currentHas = store.has(READING_TARGET_KEY);
          if (
            currentValue !== proposal.baseValue ||
            currentHas !== proposal.baseHas
          ) {
            recordTerminal(proposal, "superseded", {
              errorCode: "state_changed",
            });
            return {
              ok: false,
              status: "superseded",
              errorCode: "state_changed",
            };
          }

          if (proposal.proposedValue === currentValue) {
            recordTerminal(proposal, "superseded", {
              errorCode: "already_at_value",
            });
            return {
              ok: false,
              status: "superseded",
              errorCode: "already_at_value",
            };
          }

          // Capture immutable approved request before persistence starts; TTL no
          // longer applies once the physical write is in flight.
          const approvedRequest = freezeSnapshot(proposal);
          inFlightRequest = approvedRequest;
          clearTtlTimer();
          applying = true;
          notify();

          try {
            await store.set<boolean>(
              READING_TARGET_KEY,
              approvedRequest.proposedValue,
            );
            const confirmed = Boolean(store.get<boolean>(READING_TARGET_KEY));
            if (confirmed !== approvedRequest.proposedValue) {
              recordTerminal(approvedRequest, "failed", {
                errorCode: "post_write_mismatch",
              });
              return {
                ok: false,
                status: "failed",
                errorCode: "post_write_mismatch",
              };
            }
            applyCount += 1;
            recordTerminal(approvedRequest, "applied", {
              persistedValue: confirmed,
            });
            return {
              ok: true,
              status: "applied",
              persistedValue: confirmed,
            };
          } catch (error) {
            const errorCode = classifyError(error);
            recordTerminal(approvedRequest, "failed", { errorCode });
            if (!(error instanceof SettingsRevisionConflictError)) {
              const locale = resolveLocale();
              const labels = getReadingLabels(locale);
              emitToast(
                "error",
                labels.saveFailedTitle,
                formatSafeErrorDetail(errorCode, locale),
              );
            }
            return {
              ok: false,
              status: "failed",
              errorCode,
            };
          } finally {
            applying = false;
          }
        } finally {
          queued = false;
          inFlightRequest = null;
          notify();
        }
      });
    },

    dispose(): void {
      if (disposed) return;
      attachToken += 1;
      clearTtlTimer();
      if (unsubscribeStore) {
        unsubscribeStore();
        unsubscribeStore = null;
      }
      attached = false;
      active = false;
      if (!applying && !queued && proposal && proposal.status === "pending") {
        recordTerminal(proposal, "expired", { errorCode: "host_disposed" });
      }
      disposed = true;
      cachedState = buildState();
      listeners.clear();
    },
  };
}

/** Agent-facing read command (1 of 2 allowed Agent interfaces). */
export function getExpandUpdates(
  store: SettingsStoreApi,
): ExpandUpdatesReadResult {
  return {
    value: Boolean(store.get<boolean>(READING_TARGET_KEY)),
    writable: store.isHydrated(),
    overridden: store.has(READING_TARGET_KEY),
  };
}

/** Agent-facing propose command (2 of 2 allowed Agent interfaces). */
export function proposeExpandUpdates(
  host: ReadingProposalHost,
  input: unknown,
): ProposeResult {
  return host.propose(input);
}
