import {
  SettingsRevisionConflictError,
  type SettingsStoreApi,
} from "@covel/settings";
import { z } from "zod";
import { emitToast } from "@/lib/toast-channel.js";
import i18n from "@/i18n";

export const READING_TARGET_KEY = "ui.expandTurnUpdates" as const;
const MAX_RECEIPTS = 128;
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
  readonly proposal: ProposalSnapshot | null;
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
  apply(
    expectedRequestId: string,
    expectedDialogInstanceId: string,
  ): Promise<ApplyReceipt>;
  reject(
    expectedRequestId: string,
    expectedDialogInstanceId: string,
  ): ApplyReceipt;
}

export function createReadingProposalHost(
  store: SettingsStoreApi,
  options: {
    dialogInstanceId: string;
    ttlMs?: number;
    now?: () => number;
  },
): ReadingProposalHost {
  const ttlMs = options.ttlMs ?? DEFAULT_PROPOSAL_TTL_MS;
  const now = options.now ?? (() => Date.now());
  const listeners = new Set<() => void>();
  const receipts = new Map<string, StoredReceipt>();

  let active = false;
  let attachToken = 0;
  let unsubscribeStore: (() => void) | null = null;
  let ttlTimer: ReturnType<typeof setTimeout> | null = null;
  let write: "idle" | "queued" | "saving" = "idle";
  let proposal: ProposalSnapshot | null = null;

  const buildState = (): ReadingHostState =>
    Object.freeze({
      dialogInstanceId: options.dialogInstanceId,
      active,
      applying: write !== "idle",
      proposal,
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
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // Observers cannot change a write result or suppress other listeners.
        console.warn("[reading] observer callback failed");
      }
    }
  };

  const remember = (requestId: string, receipt: StoredReceipt) => {
    receipts.set(requestId, receipt);
    if (receipts.size > MAX_RECEIPTS) {
      const oldest = receipts.keys().next();
      if (!oldest.done) receipts.delete(oldest.value);
    }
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
    remember(current.requestId, {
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
    if (!active || write !== "idle") return;
    const delayMs = Math.max(0, pending.expiresAt - now());
    ttlTimer = setTimeout(() => {
      ttlTimer = null;
      if (!active || write !== "idle") return;
      if (!proposal || proposal.requestId !== pending.requestId) return;
      if (expireIfPastTtl()) {
        notify();
      } else if (proposal.status === "pending") {
        scheduleTtlTimer(proposal);
      }
    }, delayMs);
  };

  const baseChanged = (pending: ProposalSnapshot) =>
    Boolean(store.get<boolean>(READING_TARGET_KEY)) !== pending.baseValue ||
    store.has(READING_TARGET_KEY) !== pending.baseHas;

  const handleStoreChange = () => {
    if (write === "saving") return;
    if (!proposal || proposal.status !== "pending") return;
    if (baseChanged(proposal)) {
      recordTerminal(proposal, "superseded", { errorCode: "state_changed" });
      notify();
    }
  };

  const detachInternal = () => {
    attachToken += 1;
    clearTtlTimer();
    if (unsubscribeStore) {
      unsubscribeStore();
      unsubscribeStore = null;
    }
    active = false;
    if (write !== "saving" && proposal?.status === "pending") {
      recordTerminal(proposal, "expired", { errorCode: "context_left" });
    }
    notify();
  };

  const checkReview = (
    requestId: string,
    dialogInstanceId: string,
  ): ApplyReceipt | ProposalSnapshot => {
    if (dialogInstanceId !== options.dialogInstanceId) {
      return {
        ok: false,
        status: "superseded",
        errorCode: "stale_host_generation",
      };
    }
    const terminal =
      proposal && proposal.status !== "pending" ? proposal.status : undefined;
    if (write !== "idle") {
      return {
        ok: false,
        status: terminal ?? "rejected",
        errorCode: "applying_in_progress",
      };
    }
    if (!active) {
      return {
        ok: false,
        status: terminal ?? "expired",
        errorCode: "host_inactive",
      };
    }
    if (proposal && proposal.requestId !== requestId) {
      return {
        ok: false,
        status: terminal ?? "superseded",
        errorCode: "stale_request_id",
      };
    }
    if (!proposal || terminal) {
      return {
        ok: false,
        status: terminal ?? "rejected",
        errorCode: "not_pending",
      };
    }
    return proposal;
  };

  return {
    dialogInstanceId: options.dialogInstanceId,

    attach(): () => void {
      const token = ++attachToken;
      if (!active) {
        unsubscribeStore = store.subscribe(
          READING_TARGET_KEY,
          handleStoreChange,
        );
      }
      active = true;
      if (proposal && proposal.status === "pending" && write === "idle") {
        if (!expireIfPastTtl()) {
          scheduleTtlTimer(proposal);
        }
      }
      notify();
      return () => {
        if (token !== attachToken) return;
        detachInternal();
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
      if (!active) {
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

      const busy = write !== "idle";
      if (!busy && expireIfPastTtl()) notify();

      if (proposal?.status === "pending" && proposal.requestId === requestId) {
        if (proposal.proposedValue !== value) {
          return {
            accepted: false,
            status: "conflict",
            code: "request_id_conflict",
          };
        }
        return {
          accepted: true,
          status: "pending",
          ...(busy ? { code: "applying_in_progress" } : {}),
          proposal,
        };
      }
      if (busy) {
        return {
          accepted: false,
          status: "busy",
          code: "applying_in_progress",
        };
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
          proposal: previous.proposal,
        };
      }

      if (proposal?.status === "pending") {
        return {
          accepted: false,
          status: "busy",
          code: "proposal_already_pending",
        };
      }

      const { value: currentValue, overridden: currentHas } =
        getExpandUpdates(store);
      if (value === currentValue) {
        remember(requestId, { kind: "noop", proposedValue: value });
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
      scheduleTtlTimer(nextProposal);
      notify();
      return { accepted: true, status: "pending", proposal: nextProposal };
    },

    invalidateForHumanEdit(): void {
      if (write === "saving") return;
      if (!proposal || proposal.status !== "pending") return;
      recordTerminal(proposal, "superseded", { errorCode: "human_edit" });
      notify();
    },

    reject(expectedRequestId, expectedDialogInstanceId) {
      const approved = checkReview(expectedRequestId, expectedDialogInstanceId);
      if ("ok" in approved) return approved;
      if (expireIfPastTtl()) {
        notify();
        return { ok: false, status: "expired", errorCode: "proposal_expired" };
      }
      recordTerminal(approved, "rejected");
      notify();
      return { ok: true, status: "rejected" };
    },

    async apply(
      expectedRequestId,
      expectedDialogInstanceId,
    ): Promise<ApplyReceipt> {
      const approved = checkReview(expectedRequestId, expectedDialogInstanceId);
      if ("ok" in approved) return approved;
      const token = attachToken;
      write = "queued";
      notify();

      try {
        // Reserve this approval synchronously, then allow the current event
        // (including pane teardown) to finish before starting persistence.
        await Promise.resolve();
        if (proposal !== approved) {
          return {
            ok: false,
            status:
              proposal && proposal.status !== "pending"
                ? proposal.status
                : "superseded",
            errorCode: proposal?.errorCode ?? "not_pending",
          };
        }
        if (!active || token !== attachToken) {
          recordTerminal(approved, "expired", { errorCode: "context_left" });
          return { ok: false, status: "expired", errorCode: "context_left" };
        }
        if (expireIfPastTtl()) {
          return {
            ok: false,
            status: "expired",
            errorCode: "proposal_expired",
          };
        }
        if (!store.isHydrated()) {
          recordTerminal(approved, "failed", { errorCode: "not_hydrated" });
          return { ok: false, status: "failed", errorCode: "not_hydrated" };
        }
        if (baseChanged(approved)) {
          recordTerminal(approved, "superseded", {
            errorCode: "state_changed",
          });
          return {
            ok: false,
            status: "superseded",
            errorCode: "state_changed",
          };
        }

        clearTtlTimer();
        write = "saving";
        const persistedValue = approved.proposedValue;
        try {
          await store.set(READING_TARGET_KEY, persistedValue);
        } catch (error) {
          const errorCode = classifyError(error);
          recordTerminal(approved, "failed", { errorCode });
          if (!(error instanceof SettingsRevisionConflictError)) {
            emitToast(
              "error",
              i18n.t("settings.saveFailed"),
              i18n.t("settings.readingProposal.saveFailed", {
                code: errorCode,
              }),
            );
          }
          return { ok: false, status: "failed", errorCode };
        }
        // A later optimistic edit may already be visible. Only the set()
        // promise describes the outcome of this particular write.
        recordTerminal(approved, "applied", { persistedValue });
        return { ok: true, status: "applied", persistedValue };
      } finally {
        write = "idle";
        notify();
      }
    },
  };
}

/** Read current state of `ui.expandTurnUpdates` for reading-preference callers. */
export function getExpandUpdates(
  store: SettingsStoreApi,
): ExpandUpdatesReadResult {
  return {
    value: Boolean(store.get<boolean>(READING_TARGET_KEY)),
    writable: store.isHydrated(),
    overridden: store.has(READING_TARGET_KEY),
  };
}
