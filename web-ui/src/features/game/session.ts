import type { Failure, Json, Result } from "#kernel";
import { useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import {
  fetchStart, hasPublicModelFlag, postApi, statusOf, streamGameEvents, syncPublicModelFlag, withLanguage,
  type OpenHandoff, type PendingEdit, type ScreenEvent, type ShownStep, type Start, type ViewBlock, type ViewsEvent,
} from "@/api/client.ts";
import {
  castFromScene, isLiveOnServer, persistLiveSave, restoreBrowserSave,
  restoreStoppedDraft, stripRestoredDraft, subscribeBrowserSaves, type CastMember, type RestoredDraft, type SaveIssue,
} from "@/lib/headless.ts";
import { readStoredPublicModel, rehydratePublicModel, subscribeStoredPublicModel } from "@/lib/public-model-store.ts";
import { createSoundPlayer } from "@/lib/sound.ts";

export type SessionNotice =
  | { kind: "error"; failure: Failure; retry?: () => void; extra?: string; fromResume?: boolean }
  | { kind: "offline" }
  | { kind: "idle" }
  | { kind: "model_lost"; withContinue: boolean };

export type EditState = { seq: number; parent: number; said?: string; request?: string };
export type RepeatAction = { label: string; call: string; input: Json };

export type GameSessionSnapshot = {
  steps: readonly ShownStep[];
  screenGen: number;
  pendingSaid: string | null;
  preview: string;
  reasoning: string;
  turnReasoning: Readonly<Record<number, string>>;
  generatingAlts: boolean;
  autoCompareSeq: number | null;
  views: ViewsEvent | null;
  cast: readonly CastMember[];
  hasScene: boolean;
  turnCount: number;
  seen: number;
  undoable: boolean;
  repeatAction: RepeatAction | null;
  working: boolean;
  sending: boolean;
  removed: boolean;
  removedWasOpen: boolean;
  idlePaused: boolean;
  needsModelConfirm: boolean;
  editing: EditState | null;
  notice: SessionNotice | null;
  saveIssue: SaveIssue | null;
  autoLeft: number;
  autoRunning: boolean;
  trends: ReadonlyMap<string, "up" | "down">;
};

export type SessionHost = {
  encodedId: string;
  gameId: string;
  apiPrefix?: string;
  language: string;
  worldId: string | null;
  gameTitle?: string;
  getInfo: () => Start | null;
  refreshStart: () => Promise<Start | null>;
  consumeHandoff: () => OpenHandoff | undefined;
  navigateGame: (gameId: string, handoff?: OpenHandoff) => void;
  clearModelLost: () => void;
  modelLost: boolean;
  isRemoving: () => boolean;
  getDraft: () => string;
  setDraft: (text: string) => void;
  t: (key: string, values?: Record<string, string | number>) => string;
};

const INITIAL: GameSessionSnapshot = {
  steps: [],
  screenGen: 0,
  pendingSaid: null,
  preview: "",
  reasoning: "",
  turnReasoning: {},
  generatingAlts: false,
  autoCompareSeq: null,
  views: null,
  cast: [],
  hasScene: false,
  turnCount: 0,
  seen: 0,
  undoable: false,
  repeatAction: null,
  working: true,
  sending: false,
  removed: false,
  removedWasOpen: false,
  idlePaused: false,
  needsModelConfirm: false,
  editing: null,
  notice: null,
  saveIssue: null,
  autoLeft: 0,
  autoRunning: false,
  trends: new Map(),
};

const matchesEdit = (target: EditState, step: ShownStep) =>
  step.seq === target.seq &&
  step.parent === target.parent &&
  (target.request === undefined || step.request === target.request) &&
  (target.said === undefined || step.said === target.said);

function findRepeatOption(views: ViewsEvent | null): RepeatAction | null {
  if (!views || !views.main) return null;
  for (const { plugin, block } of views.ideas) {
    if (plugin !== views.main || block.type !== "choices") continue;
    const opt = block.options.find((o) => o.repeat && o.call === "main@1/respond");
    if (opt) return { label: opt.label, call: opt.call, input: opt.input };
  }
  return null;
}

/**
 * Single authoritative session controller for one open game.
 * Owns POST fetch SSE streaming, rAF-batched preview rendering, optimistic pending bubble,
 * edit/rewrite target verification, public-mode E2/E3 recovery & IndexedDB saves,
 * spectator bounded auto-advance, bar share trends, and SoundPlayer lifecycle.
 */
export class GameSession {
  private host: SessionHost;
  private ac = new AbortController();
  private streamAc: AbortController | null = null;
  private streamGen = 0;
  private navigating = false;
  private lastInfoHasModel = false;
  private lastHostModelLost = false;
  private listeners = new Set<() => void>();
  private snap: GameSessionSnapshot;

  private rawPreview = "";
  private rawReasoning = "";
  private previewRaf: number | null = null;
  private altRunSeq = 0;
  private altState: { runId: number; parent: number; text: string; remaining: number; respondRequest?: string; narrativeSeq?: number } | null = null;
  private altNextPending = false;
  private screenHead: ShownStep | undefined;
  private lastCall: { what: string; request: string; text?: string; arrived: boolean } | undefined;
  private restoredDraft: RestoredDraft | undefined;
  private afterAuto: (() => void) | undefined;
  private pendingError: Failure | undefined;
  private pendingRewrite: (OpenHandoff["rewrite"] & { altRunId?: number }) | undefined;
  private pendingEdit: PendingEdit | undefined;
  private pendingRemap: string | undefined;
  private liveStepPending = false;
  private restoring = false;

  private savedMark = "";
  private savingMark = "";
  private latestMark = "";
  private saveAttempts = 0;
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private autoTimer: ReturnType<typeof setTimeout> | undefined;
  private trendTimer: ReturnType<typeof setTimeout> | undefined;
  private autoGen = 0;
  private shares: Map<string, number> | undefined;

  private sound: ReturnType<typeof createSoundPlayer> | null = null;
  private handoffConsumed = false;

  constructor(host: SessionHost) {
    this.host = host;
    this.snap = { ...INITIAL };
  }

  private clearModelLostState(): void {
    this.host.clearModelLost();
    const nextNotice =
      this.snap.notice?.kind === "model_lost"
        ? (this.snap.idlePaused ? { kind: "idle" as const } : null)
        : this.snap.notice;
    if (this.snap.needsModelConfirm || nextNotice !== this.snap.notice) {
      this.emit({ needsModelConfirm: false, notice: nextNotice });
    }
  }

  updateHost(host: SessionHost): void {
    this.host = host;
    if (!this.handoffConsumed) return;
    const info = host.getInfo();
    const hasModel = Boolean(info?.hasModel);
    if (hasModel && !this.lastInfoHasModel) {
      this.clearModelLostState();
    }
    this.lastInfoHasModel = hasModel;
    const modelLost = Boolean(info?.publicMode && !hasModel && host.modelLost);
    if (modelLost && !this.lastHostModelLost && !this.snap.needsModelConfirm) {
      const nextNotice: SessionNotice =
        this.snap.notice?.kind === "idle"
          ? { kind: "model_lost", withContinue: true }
          : (this.snap.notice ?? { kind: "model_lost", withContinue: false });
      this.emit({ needsModelConfirm: true, notice: nextNotice });
    }
    this.lastHostModelLost = modelLost;
  }

  getHandoffForReload(): OpenHandoff | undefined {
    return this.preserveHandoff();
  }

  /** Starts SSE streaming, listeners, and SoundPlayer inside an effect (StrictMode-safe). */
  start(carry?: OpenHandoff): void {
    this.ac = new AbortController();
    this.navigating = false;
    this.sound = createSoundPlayer(this.ac.signal);
    const info = this.host.getInfo();
    this.lastInfoHasModel = Boolean(info?.hasModel);
    this.lastHostModelLost = Boolean(info?.publicMode && !info.hasModel && this.host.modelLost);
    if (!this.handoffConsumed) {
      this.handoffConsumed = true;
      const external = this.host.consumeHandoff();
      const handoff: OpenHandoff | undefined =
        external || carry
          ? {
              ...carry,
              ...external,
              ...(external?.edit ?? carry?.edit ? { edit: external?.edit ?? carry?.edit } : {}),
              ...(external?.modelLost || carry?.modelLost ? { modelLost: true } : {}),
            }
          : undefined;
      const needsModelConfirm = Boolean(
        info?.publicMode && (handoff?.modelLost || (!info.hasModel && this.host.modelLost)),
      );
      this.pendingError = handoff?.error;
      this.pendingRewrite = handoff?.rewrite;
      this.pendingEdit = handoff?.edit;
      if (needsModelConfirm !== this.snap.needsModelConfirm) {
        this.emit({ needsModelConfirm });
      }
      if (handoff?.modelLost && info?.publicMode && info.hasModel) {
        void this.host.refreshStart();
      }
    }
    this.bindListeners();
    void this.boot();
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  getSnapshot = (): GameSessionSnapshot => this.snap;

  private emit(patch: Partial<GameSessionSnapshot>): void {
    if (this.ac.signal.aborted || this.navigating) return;
    this.snap = { ...this.snap, ...patch };
    this.syncDocumentState();
    for (const fn of this.listeners) fn();
  }

  private stopStream(): void {
    this.streamGen += 1;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.streamAc?.abort();
    this.streamAc = null;
  }

  private navigateTo(nextId: string, handoff?: OpenHandoff): void {
    this.navigating = true;
    this.stopStream();
    this.host.navigateGame(nextId, handoff);
  }

  private async fetchFreshStart(): Promise<Start | null> {
    const refreshed = await this.host.refreshStart();
    if (refreshed || this.ac.signal.aborted || this.navigating) return refreshed;
    const direct = await fetchStart(this.host.language, this.ac.signal);
    return direct.ok ? direct.data : null;
  }

  private busy(): boolean {
    return this.snap.sending || this.snap.working;
  }

  private needsChoice(): boolean {
    return Boolean(this.snap.views?.focus.some((v) => v.block.type !== "sound"));
  }

  private syncDocumentState(): void {
    if (this.ac.signal.aborted) {
      delete document.documentElement.dataset.state;
      return;
    }
    const busy = this.busy();
    const hasError = this.snap.notice?.kind === "error" || this.snap.notice?.kind === "offline";
    const composerHidden = this.needsChoice() && !this.snap.editing;
    document.documentElement.dataset.state = busy ? "working" : hasError ? "failed" : composerHidden ? "choice" : "idle";
  }

  private cancelPreviewRaf(): void {
    if (this.previewRaf !== null) {
      cancelAnimationFrame(this.previewRaf);
      this.previewRaf = null;
    }
  }

  private clearPreviewNow(): void {
    this.cancelPreviewRaf();
    this.rawPreview = "";
    this.rawReasoning = "";
    if (this.snap.preview !== "" || this.snap.reasoning !== "") {
      this.emit({ preview: "", reasoning: "" });
    }
  }

  private schedulePreviewFlush(): void {
    if (this.previewRaf !== null || this.ac.signal.aborted) return;
    this.previewRaf = requestAnimationFrame(() => {
      this.previewRaf = null;
      if (this.ac.signal.aborted) return;
      if (this.snap.preview !== this.rawPreview || this.snap.reasoning !== this.rawReasoning) {
        this.emit({ preview: this.rawPreview, reasoning: this.rawReasoning, working: true });
      }
    });
  }

  private cancelAlts(emit = true): void {
    this.altRunSeq += 1;
    if (this.pendingRewrite?.altRunId !== undefined) this.pendingRewrite = undefined;
    this.altState = null;
    this.altNextPending = false;
    if (emit && this.snap.generatingAlts) this.emit({ generatingAlts: false });
  }

  generateAlternatives = (step: ShownStep): void => {
    if (this.busy() || this.altState || step.parent === null || !step.said) return;
    this.stopAuto(false);
    const runId = ++this.altRunSeq;
    this.altState = { runId, parent: step.parent, text: step.said, remaining: 2 };
    this.altNextPending = false;
    this.emit({ generatingAlts: true, autoCompareSeq: null });
    void this.rewrite(step.parent, step.said, runId);
  };

  private currentEdit(fallbackText?: string): PendingEdit | undefined {
    const ed = this.snap.editing ?? this.pendingEdit;
    if (!ed) return undefined;
    const pendingText = "text" in ed && typeof ed.text === "string" ? ed.text : "";
    const text = this.host.getDraft() || pendingText || fallbackText || "";
    return { seq: ed.seq, parent: ed.parent, said: ed.said, request: ed.request, text };
  }

  private hadPublicModel(): boolean {
    const info = this.host.getInfo();
    return Boolean(info?.publicMode && (info.hasModel || hasPublicModelFlag() || this.snap.needsModelConfirm || readStoredPublicModel()));
  }

  private restoreErrorNotice(code: Failure["code"], retry: () => void): SessionNotice {
    return {
      kind: "error",
      failure: {
        code,
        message: this.host.t(code),
        retryable: code === "unavailable" || code === "rate_limited" || code === "conflict",
      },
      retry,
    };
  }

  /** After a public-mode save restore, checks whether an active visitor model was lost and refreshes AppProvider state. */
  private async detectModelLoss(assumeHadModel = false): Promise<{ lost: boolean; notify: boolean }> {
    if (!assumeHadModel && !this.hadPublicModel()) return { lost: false, notify: false };
    const fresh = await this.fetchFreshStart();
    if (this.ac.signal.aborted || this.navigating) return { lost: false, notify: false };
    if (!fresh || !fresh.hasModel) {
      if (fresh) syncPublicModelFlag(false);
      return { lost: true, notify: Boolean(fresh || assumeHadModel || this.snap.needsModelConfirm) };
    }
    this.host.clearModelLost();
    return { lost: false, notify: false };
  }

  private preserveHandoff(extra?: OpenHandoff, fallbackText?: string): OpenHandoff | undefined {
    const modelLost = extra?.modelLost ?? (this.snap.needsModelConfirm || undefined);
    const editState = extra?.edit ?? this.currentEdit(fallbackText);
    const out: OpenHandoff = { ...extra, ...(modelLost ? { modelLost } : {}), ...(editState ? { edit: editState } : {}) };
    return Object.keys(out).length > 0 ? out : undefined;
  }

  private bindListeners(): void {
    const sig = this.ac.signal;
    window.addEventListener(
      "covel:models",
      (ev) => {
        const detail = (ev as CustomEvent<{ hasModel?: boolean; cleared?: boolean }>).detail;
        if (detail?.cleared) {
          this.clearModelLostState();
          return;
        }
        const info = this.host.getInfo();
        if (!info?.publicMode) {
          if (info?.hasModel) this.clearModelLostState();
          return;
        }
        if (this.snap.needsModelConfirm || this.snap.notice?.kind === "model_lost") {
          void this.fetchFreshStart().then((fresh) => {
            if (fresh?.hasModel && !sig.aborted && !this.navigating) {
              this.clearModelLostState();
            }
          });
        }
      },
      { signal: sig },
    );
    const info = this.host.getInfo();
    if (info?.publicMode) {
      subscribeStoredPublicModel((cleared) => {
        if (cleared && !sig.aborted && !this.navigating) this.clearModelLostState();
      }, sig);
      subscribeBrowserSaves((msg) => {
        if (sig.aborted || this.navigating) return;
        if (msg.type === "deleted") {
          if (msg.ids.includes(this.host.gameId)) this.receive({ type: "removed" });
        } else if (msg.type === "remapped") {
          if (msg.oldId === this.host.gameId || msg.oldId === this.pendingRemap) {
            if (this.snap.sending) this.pendingRemap = msg.newId;
            else this.navigateTo(msg.newId, this.preserveHandoff());
          }
        }
      }, sig);
    }
  }

  private async restorePublicSession(usePendingRemap = false) {
    await rehydratePublicModel(this.host.language);
    if (this.ac.signal.aborted || this.navigating) return null;
    const target = usePendingRemap ? this.pendingRemap : undefined;
    const restored = target ? { ok: true as const, id: target } : await restoreBrowserSave(this.host.gameId);
    if (usePendingRemap) this.pendingRemap = undefined;
    return this.ac.signal.aborted || this.navigating ? null : restored;
  }

  private async boot(): Promise<void> {
    this.syncDocumentState();
    const info = this.host.getInfo();
    if (info?.publicMode && !isLiveOnServer(this.host.gameId)) {
      const restored = await this.restorePublicSession();
      if (!restored) return;
      if (restored.ok) {
        const loss = await this.detectModelLoss();
        if (this.ac.signal.aborted || this.navigating) return;
        this.navigateTo(restored.id, this.preserveHandoff(loss.lost && loss.notify ? { modelLost: true } : undefined));
        return;
      }
      if (restored.code !== "not_found") {
        this.emit({ working: false, notice: this.restoreErrorNotice(restored.code, () => this.reconnect()) });
        return;
      }
    }
    this.connect();
  }

  private connect(): void {
    if (this.ac.signal.aborted || this.navigating || this.snap.idlePaused || this.snap.removed) return;
    this.stopStream();
    const gen = this.streamGen;
    const streamAc = new AbortController();
    this.streamAc = streamAc;
    const signal = AbortSignal.any([this.ac.signal, streamAc.signal]);

    void streamGameEvents(
      this.host.encodedId,
      this.host.language,
      {
        onEvent: (ev) => {
          if (this.ac.signal.aborted || this.navigating || gen !== this.streamGen) return;
          this.receive(ev);
        },
        onHttpError: ({ status, failure }) => {
          if (this.ac.signal.aborted || this.navigating || gen !== this.streamGen) return;
          if (status === 404 && failure.code === "not_found") {
            const info = this.host.getInfo();
            if (info?.publicMode && !this.restoring) {
              this.restoring = true;
              void this.restorePublicSession().then((restored) => {
                this.restoring = false;
                if (!restored || gen !== this.streamGen) return;
                if (restored.ok) {
                  if (this.snap.sending) {
                    this.pendingRemap = restored.id;
                    return;
                  }
                  void this.detectModelLoss().then((loss) => {
                    if (this.ac.signal.aborted || this.navigating || gen !== this.streamGen) return;
                    this.navigateTo(restored.id, this.preserveHandoff(loss.lost && loss.notify ? { modelLost: true } : undefined));
                  });
                  return;
                }
                if (restored.code !== "not_found") {
                  this.emit({ working: false, notice: this.restoreErrorNotice(restored.code, () => this.reconnect()) });
                  return;
                }
                this.receive({ type: "removed" });
              });
              return;
            }
            this.receive({ type: "removed" });
            return;
          }
          this.emit({
            working: false,
            notice: { kind: "error", failure, retry: () => this.reconnect() },
          });
        },
        onDisconnect: () => {
          if (this.ac.signal.aborted || this.navigating || gen !== this.streamGen || this.snap.idlePaused || this.snap.removed) return;
          this.emit({ notice: { kind: "offline" } });
          this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = undefined;
            if (!this.ac.signal.aborted && !this.navigating && gen === this.streamGen && !this.snap.idlePaused && !this.snap.removed) {
              this.connect();
            }
          }, 2000);
        },
      },
      signal,
      this.host.apiPrefix ?? "/games",
    );
  }

  reconnect = (): void => {
    if (this.ac.signal.aborted || this.navigating) return;
    this.stopStream();
    this.emit({ idlePaused: false, notice: null, working: true });
    this.connect();
  };

  /** Resumes after idle eviction by explicitly restoring from IndexedDB in public mode (preserving edit & model-lost state). */
  resumeIdle = async (): Promise<void> => {
    const info = this.host.getInfo();
    if (!info?.publicMode) {
      this.reconnect();
      return;
    }
    if (this.restoring || this.ac.signal.aborted || this.navigating) return;
    this.restoring = true;
    this.stopStream();
    this.emit({ working: true, notice: null });
    const restored = await this.restorePublicSession();
    this.restoring = false;
    if (!restored) return;
    if (restored.ok) {
      const loss = await this.detectModelLoss(this.snap.needsModelConfirm);
      if (this.ac.signal.aborted || this.navigating) return;
      this.navigateTo(restored.id, this.preserveHandoff(loss.lost && loss.notify ? { modelLost: true } : undefined));
      return;
    }
    if (restored.code === "not_found") {
      this.emit({
        working: false,
        idlePaused: true,
        notice: {
          kind: "error",
          failure: { code: "not_found", message: this.host.t("browser_save_unavailable"), retryable: false },
          extra: this.host.t("browser_save_unavailable"),
        },
      });
      return;
    }
    this.emit({ working: false, notice: this.restoreErrorNotice(restored.code, () => void this.resumeIdle()) });
  };

  /** Cancels the active SSE stream, refreshes IndexedDB save revs, and re-checks version compatibility without overwriting diverged saves. */
  retrySaveConflict = async (): Promise<void> => {
    if (this.ac.signal.aborted || this.navigating) return;
    this.stopStream();
    this.latestMark = "";
    this.savedMark = "";
    this.saveAttempts = 0;
    this.emit({ working: true, saveIssue: null });
    await this.host.refreshStart();
    if (this.ac.signal.aborted || this.navigating) return;
    this.connect();
  };

  stopRequest = async (): Promise<void> => {
    await postApi(`${this.host.apiPrefix ?? "/games"}/${this.host.encodedId}/stop`, null);
  };

  stopAuto = (abort = false): Promise<void> => {
    if (abort) this.cancelAlts();
    this.autoGen += 1;
    this.afterAuto = undefined;
    if (this.autoTimer) {
      clearTimeout(this.autoTimer);
      this.autoTimer = undefined;
    }
    const pending = abort && this.busy() ? this.stopRequest() : Promise.resolve();
    if (this.snap.autoLeft !== 0 || this.snap.autoRunning) {
      this.emit({ autoLeft: 0, autoRunning: false });
    }
    return pending;
  };

  startAuto = (count: number): void => {
    if (!this.snap.repeatAction || this.needsChoice() || this.busy()) return;
    const n = Math.min(20, Math.max(1, Math.trunc(count || 3)));
    this.autoGen += 1;
    this.emit({ autoLeft: n, autoRunning: true });
    void this.stepAuto(this.autoGen, this.snap.seen);
  };

  private async stepAuto(gen: number, expectedSeen: number): Promise<void> {
    const action = this.snap.repeatAction;
    if (gen !== this.autoGen || this.snap.autoLeft <= 0 || !action || this.ac.signal.aborted || this.needsChoice() || this.busy()) {
      return;
    }
    if (this.snap.seen !== expectedSeen) {
      this.stopAuto(false);
      return;
    }
    const before = this.snap.seen;
    const ok = await this.call(action.call, action.input, undefined, expectedSeen);
    if (!ok || gen !== this.autoGen) return;
    const nextLeft = Math.max(0, this.snap.autoLeft - 1);
    this.emit({ autoLeft: nextLeft, autoRunning: nextLeft > 0 });
    const schedule = () => {
      if (
        gen !== this.autoGen ||
        this.snap.autoLeft <= 0 ||
        this.autoTimer !== undefined ||
        !this.snap.repeatAction ||
        this.ac.signal.aborted ||
        this.needsChoice() ||
        this.snap.notice?.kind === "error" ||
        this.busy()
      ) {
        return;
      }
      const nextExpected = this.snap.seen;
      this.autoTimer = setTimeout(() => {
        this.autoTimer = undefined;
        void this.stepAuto(gen, nextExpected);
      }, 220);
      this.emit({ autoRunning: true });
    };
    if (this.snap.seen !== before) schedule();
    else this.afterAuto = schedule;
  }

  setEditing = (step?: ShownStep, clearDraft = false): void => {
    if (step) this.cancelAlts();
    this.stopAuto(false);
    const editing: EditState | null =
      step && step.parent !== null ? { seq: step.seq, parent: step.parent, said: step.said, request: step.request } : null;
    if (editing && step?.said) { this.restoredDraft = undefined; this.host.setDraft(step.said); }
    else if (clearDraft) { this.restoredDraft = undefined; this.host.setDraft(""); }
    this.emit({ editing });
  };

  private restoreDraft(pending: string): string {
    const next = restoreStoppedDraft(this.host.getDraft(), pending);
    this.restoredDraft = pending.trim() ? { text: pending, snapshot: next } : undefined;
    if (next) this.host.setDraft(next);
    return next;
  }

  private clearSubmittedDraft(pending: string): void {
    const cur = this.host.getDraft();
    const next = stripRestoredDraft(cur, pending, this.restoredDraft);
    if (next !== cur) this.host.setDraft(next);
    if (this.restoredDraft?.text === pending) this.restoredDraft = undefined;
  }

  call = async (
    name: string,
    value: Json,
    retry?: () => void,
    at = this.snap.seen,
    rewriteText?: string,
  ): Promise<boolean> => {
    if (this.busy()) return false;
    const what = JSON.stringify([name, value]);
    const text = name === "main@1/respond" ? (value as { text: string }).text : undefined;
    if (!this.lastCall || this.lastCall.arrived || this.lastCall.what !== what) {
      this.lastCall = { what, request: `${Date.now()}-${Math.random()}`, text, arrived: false };
    }
    const mine = this.lastCall;
    if (text) this.clearSubmittedDraft(text);
    this.emit({
      pendingSaid: text ?? null,
      notice: null,
      sending: true,
      idlePaused: false,
    });

    const info = this.host.getInfo();
    const hadModel = this.hadPublicModel();
    const result = await postApi<Result>(`${this.host.apiPrefix ?? "/games"}/${this.host.encodedId}/call`, { name, input: value, request: mine.request, seen: at });
    if (this.ac.signal.aborted || this.navigating) return false;

    if (!result.ok && info?.publicMode && result.error.code === "not_found" && statusOf(result) === 404) {
      const restored = await this.restorePublicSession(true);
      if (!restored) return false;

      if (restored.ok) {
        if (hadModel) {
          const loss = await this.detectModelLoss(hadModel);
          if (this.ac.signal.aborted || this.navigating) return false;
          if (loss.lost) {
            const editHandoff = this.currentEdit(rewriteText);
            this.restoreDraft(text || rewriteText || "");
            this.navigateTo(restored.id, {
              ...(loss.notify ? { modelLost: true } : {}),
              ...(editHandoff ? { edit: editHandoff } : {}),
            });
            return false;
          }
        }
        const again = await postApi<Result>(`/games/${encodeURIComponent(restored.id)}/call`, {
          name, input: value, request: mine.request, seen: at,
        });
        if (this.ac.signal.aborted || this.navigating) return false;
        if (again.ok) {
          mine.arrived = true;
          await persistLiveSave(restored.id, this.host.worldId, this.host.gameTitle);
        }
        if (this.ac.signal.aborted || this.navigating) return false;
        if (again.ok) {
          if (rewriteText || text) this.clearSubmittedDraft(rewriteText || text!);
        } else {
          this.restoreDraft(text || rewriteText || "");
        }
        const rewriteParent =
          name === "kernel@1/goto" && value && typeof value === "object" && "step" in value
            ? Number((value as { step: number }).step)
            : -1;
        const nextHandoff: OpenHandoff | undefined = again.ok
          ? rewriteText
            ? { rewrite: { text: rewriteText, request: mine.request, parent: rewriteParent } }
            : undefined
          : this.preserveHandoff({ error: again.error }, rewriteText);
        this.navigateTo(restored.id, nextHandoff);
        return again.ok;
      }

      if (restored.code !== "not_found") {
        if (text || rewriteText) this.restoreDraft(text || rewriteText!);
        this.emit({
          sending: false,
          pendingSaid: null,
          notice: this.restoreErrorNotice(restored.code, retry ?? (() => void this.call(name, value, undefined, at, rewriteText))),
        });
        return false;
      }
    }

    if (this.pendingRemap && !this.ac.signal.aborted && !this.navigating) {
      const nextId = this.pendingRemap;
      this.pendingRemap = undefined;
      this.navigateTo(nextId, this.preserveHandoff(undefined, rewriteText));
      return result.ok;
    }

    if (result.ok) {
      mine.arrived = true;
      const navOnly = name === "kernel@1/undo" || name === "kernel@1/goto";
      if (!navOnly) this.host.clearModelLost();
      this.emit({ sending: false, ...(navOnly ? {} : { needsModelConfirm: false }) });
      if (this.altNextPending && this.altState) {
        this.altNextPending = false;
        void this.rewrite(this.altState.parent, this.altState.text, this.altState.runId);
      }
      return true;
    }

    if (!mine.arrived) {
      this.cancelAlts();
      this.stopAuto(false);
      this.clearPreviewNow();
      if (text || rewriteText) this.restoreDraft(text || rewriteText!);
      this.emit({
        sending: false,
        working: false,
        pendingSaid: null,
        notice: {
          kind: "error",
          failure: result.error,
          retry: retry ?? (() => void this.call(name, value, undefined, at, rewriteText)),
          extra: name === "kernel@1/change" && result.error.code === "unavailable" ? result.error.message : undefined,
        },
      });
    } else {
      this.emit({ sending: false });
    }
    return false;
  };

  /** Invokes a game contract from Game Settings, returning structured Result while sharing public-mode restore. */
  callDirect = async (
    name: string,
    input: Json,
    at = this.snap.seen,
  ): Promise<{ ok: true; value: Json } | { ok: false; code: string; message: string }> => {
    const info = this.host.getInfo();
    const hadModel = this.hadPublicModel();
    const request = crypto.randomUUID();
    const send = (targetEncoded: string) =>
      postApi<Result>(withLanguage(`${this.host.apiPrefix ?? "/games"}/${targetEncoded}/call`, this.host.language), {
        name,
        input,
        request,
        ...(at !== undefined ? { seen: at } : {}),
      });
    let res = await send(this.host.encodedId);
    if (this.ac.signal.aborted || this.navigating) return { ok: false, code: "cancelled", message: this.host.t("cancelled") };
    if (!res.ok && info?.publicMode && res.error.code === "not_found" && statusOf(res) === 404) {
      const restored = await this.restorePublicSession(true);
      if (!restored) return { ok: false, code: "cancelled", message: this.host.t("cancelled") };
      if (!restored.ok) return { ok: false, code: restored.code, message: this.host.t(restored.code) };
      const loss = await this.detectModelLoss(hadModel);
      if (this.ac.signal.aborted || this.navigating) return { ok: false, code: "cancelled", message: this.host.t("cancelled") };
      const handoff = this.preserveHandoff(loss.lost && loss.notify ? { modelLost: true } : undefined);
      // Never silently run LLM-invoking contract calls (e.g. propose@1/propose) on the demo model after visitor model loss.
      if (loss.lost && !name.startsWith("kernel@1/")) {
        this.navigateTo(restored.id, handoff);
        return { ok: false, code: "unavailable", message: this.host.t("session_model_lost") };
      }
      res = await send(encodeURIComponent(restored.id));
      if (this.ac.signal.aborted || this.navigating) return { ok: false, code: "cancelled", message: this.host.t("cancelled") };
      if (res.ok) {
        await persistLiveSave(restored.id, this.host.worldId, this.host.gameTitle);
        if (this.ac.signal.aborted || this.navigating) return { ok: false, code: "cancelled", message: this.host.t("cancelled") };
      }
      this.navigateTo(restored.id, handoff);
    }
    if ("ok" in res && res.ok) return { ok: true, value: res.value };
    const err = "error" in res ? res.error : { code: "unavailable", message: this.host.t("unavailable") };
    return { ok: false, code: err.code, message: err.message || this.host.t(err.code) };
  };

  private finishRewrite(rw: { text: string; request: string; parent: number; altRunId?: number }): void {
    if (rw.altRunId !== undefined && this.altState?.runId !== rw.altRunId) return;
    if (
      this.screenHead &&
      this.screenHead.request === rw.request &&
      this.screenHead.parent === rw.parent &&
      this.snap.seen === this.screenHead.seq
    ) {
      if (this.snap.editing) this.setEditing(undefined, false);
      void this.call("main@1/respond", { text: rw.text }, undefined, this.screenHead.seq);
      if (rw.altRunId !== undefined && this.altState?.runId === rw.altRunId) {
        this.altState.respondRequest = this.lastCall?.request;
        this.altState.narrativeSeq = undefined;
      }
    } else {
      if (rw.altRunId !== undefined) this.cancelAlts();
      if (!this.host.getDraft()) this.host.setDraft(rw.text);
      this.emit({
        notice: {
          kind: "error",
          failure: { code: "conflict", message: this.host.t("conflict"), retryable: false },
          retry: () => this.reconnect(),
        },
      });
    }
  }

  rewrite = async (parent: number, text: string, altRunId?: number): Promise<void> => {
    const before = this.snap.seen;
    const ok = await this.call("kernel@1/goto", { step: parent }, () => void this.rewrite(parent, text), this.snap.seen, text);
    if (altRunId !== undefined && this.altState?.runId !== altRunId) return;
    if (!ok || this.ac.signal.aborted || this.navigating) {
      if (altRunId !== undefined) this.cancelAlts();
      return;
    }
    const request = this.lastCall?.request;
    if (!request) return;
    const rw = { text, request, parent, ...(altRunId !== undefined ? { altRunId } : {}) };
    const viewsPending =
      this.snap.seen === before ||
      (this.screenHead?.request === request && this.snap.seen !== this.screenHead.seq);
    if (viewsPending) {
      this.pendingRewrite = rw;
      return;
    }
    this.finishRewrite(rw);
  };

  private scheduleSave(mark: string): void {
    const info = this.host.getInfo();
    if (!info?.publicMode || this.ac.signal.aborted || mark === this.savedMark || mark === this.savingMark) return;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.savingMark = mark;
    void persistLiveSave(this.host.gameId, this.host.worldId, this.host.gameTitle).then((r) => {
      if (this.savingMark === mark) this.savingMark = "";
      if (this.ac.signal.aborted || mark !== this.latestMark) return;
      if (r.saved) {
        this.savedMark = mark;
        this.saveAttempts = 0;
        if (this.snap.saveIssue !== null) this.emit({ saveIssue: null });
        return;
      }
      if (r.issue) {
        this.saveAttempts = 0;
        this.emit({ saveIssue: r.issue });
        return;
      }
      const delay = [400, 1000, 2000][this.saveAttempts++];
      if (delay !== undefined) {
        this.saveTimer = setTimeout(() => {
          if (!this.ac.signal.aborted && this.latestMark === mark) this.scheduleSave(mark);
        }, delay);
      } else {
        this.saveAttempts = 0;
        this.emit({ saveIssue: "unavailable" });
      }
    });
  }

  private markStepArrived(step: ShownStep): void {
    if (this.lastCall && !this.lastCall.arrived && step.request === this.lastCall.request) {
      this.lastCall.arrived = true;
      if (!this.snap.sending && this.lastCall.text) this.clearSubmittedDraft(this.lastCall.text);
    }
  }

  private computeTrends(blocks: readonly ViewBlock[]): Map<string, "up" | "down"> {
    const nextShares = new Map<string, number>();
    const trends = new Map<string, "up" | "down">();
    for (const { plugin, block } of blocks) {
      if (block.type !== "card") continue;
      for (const row of block.rows) {
        if (row.share === undefined) continue;
        const key = `${plugin}\0${block.title}\0${row.name}`;
        const prev = this.shares?.get(key);
        nextShares.set(key, row.share);
        if (prev !== undefined && Math.abs(row.share - prev) > 1e-6) {
          trends.set(key, row.share > prev ? "up" : "down");
        }
      }
    }
    this.shares = nextShares;
    if (this.trendTimer) clearTimeout(this.trendTimer);
    if (trends.size > 0) {
      this.trendTimer = setTimeout(() => {
        this.trendTimer = undefined;
        if (!this.ac.signal.aborted) this.emit({ trends: new Map() });
      }, 1600);
    }
    return trends;
  }

  private receive(event: ScreenEvent): void {
    if (this.ac.signal.aborted) return;
    switch (event.type) {
      case "reasoning": {
        this.rawReasoning += event.text;
        if (!this.snap.working) this.emit({ working: true });
        this.schedulePreviewFlush();
        return;
      }
      case "removed": {
        const info = this.host.getInfo();
        if (info?.publicMode && this.host.isRemoving()) return;
        this.cancelAlts(false);
        this.stopAuto(false);
        this.clearPreviewNow();
        const wasOpen = this.snap.steps.length > 0 || this.snap.views !== null;
        this.emit({ removed: true, removedWasOpen: wasOpen, working: false, sending: false, generatingAlts: false, pendingSaid: null, notice: null });
        return;
      }
      case "idle": {
        this.cancelAlts(false);
        this.stopAuto(false);
        this.clearPreviewNow();
        this.liveStepPending = false;
        if (this.hadPublicModel() && !readStoredPublicModel()) {
          void this.host.refreshStart();
          this.emit({
            idlePaused: true,
            working: false,
            generatingAlts: false,
            pendingSaid: null,
            needsModelConfirm: true,
            notice: { kind: "model_lost", withContinue: true },
          });
        } else {
          this.emit({
            idlePaused: true,
            working: false,
            generatingAlts: false,
            pendingSaid: null,
            notice: { kind: "idle" },
          });
        }
        return;
      }
      case "screen": {
        this.stopAuto(false);
        this.cancelPreviewRaf();
        this.rawPreview = "";
        this.rawReasoning = "";
        this.liveStepPending = false;
        this.sound?.resetScreen();
        this.screenHead = event.steps.at(-1);
        for (const s of event.steps) this.markStepArrived(s);

        let nextEditing = this.snap.editing;
        if (this.pendingEdit) {
          const target = this.pendingEdit;
          this.pendingEdit = undefined;
          const match = event.steps.find((s) => matchesEdit(target, s));
          if (match) {
            nextEditing = { seq: match.seq, parent: match.parent!, said: match.said, request: match.request };
            if (!this.host.getDraft()) this.host.setDraft(target.text);
          } else {
            if (!this.host.getDraft()) this.host.setDraft(target.text);
            this.pendingError ??= { code: "conflict", message: this.host.t("conflict"), retryable: false };
          }
        } else if (nextEditing && !event.steps.some((s) => matchesEdit(nextEditing!, s))) {
          nextEditing = null;
        }

        const turnReasoning: Record<number, string> = {};
        for (const s of event.steps) {
          const saved = s.reasoning?.trim() || this.snap.turnReasoning[s.seq];
          if (saved) turnReasoning[s.seq] = saved;
        }
        const turnCount = event.steps.filter((s) => s.said || s.shows.some((x) => x.story)).length;
        this.emit({
          steps: event.steps,
          screenGen: this.snap.screenGen + 1,
          preview: "",
          reasoning: "",
          turnReasoning,
          autoCompareSeq: null,
          pendingSaid: null,
          working: true,
          notice: null,
          editing: nextEditing,
          turnCount,
        });
        return;
      }
      case "step": {
        this.screenHead = event.step;
        this.markStepArrived(event.step);
        this.cancelPreviewRaf();
        const stepReasoning = (event.step.reasoning ?? this.rawReasoning).trim();
        this.rawPreview = "";
        this.rawReasoning = "";
        this.liveStepPending = true;
        for (const s of event.step.shows) {
          if (s.block.type === "sound" && !s.block.loop) this.sound?.playOnce(s.block.asset);
        }
        const hasStory = event.step.shows.some((s) => s.story);
        if (
          this.altState?.respondRequest &&
          event.step.request === this.altState.respondRequest &&
          (event.step.versions?.length || hasStory)
        ) {
          this.altState.narrativeSeq = event.step.seq;
        }
        this.emit({
          steps: [...this.snap.steps, event.step],
          preview: "",
          reasoning: "",
          ...(stepReasoning ? { turnReasoning: { ...this.snap.turnReasoning, [event.step.seq]: stepReasoning } } : {}),
          autoCompareSeq: null,
          pendingSaid: null,
          working: true,
          notice: null,
          turnCount: this.snap.turnCount + (event.step.said || hasStory ? 1 : 0),
        });
        return;
      }
      case "preview": {
        this.rawPreview += event.text;
        if (!this.snap.working) this.emit({ working: true });
        this.schedulePreviewFlush();
        return;
      }
      case "failed": {
        this.cancelAlts(false);
        this.stopAuto(false);
        this.clearPreviewNow();
        this.liveStepPending = false;
        this.emit({
          working: false,
          generatingAlts: false,
          pendingSaid: null,
          notice: { kind: "error", failure: event.error, retry: () => this.reconnect(), fromResume: true },
        });
        return;
      }
      case "views": {
        this.cancelPreviewRaf();
        this.rawPreview = "";
        this.rawReasoning = "";
        const fromLiveStep = this.liveStepPending;
        this.liveStepPending = false;
        const cast = castFromScene(event.scene);
        const hasScene = event.scene.some((v) => v.block.type === "card");
        this.sound?.syncViews([...event.scene, ...event.panel, ...event.focus], fromLiveStep);
        const trends = this.computeTrends([...event.status, ...event.panel, ...event.focus]);
        const focusBlocks = event.focus.filter((item) => item.block.type !== "sound");
        const repeatAction = focusBlocks.length === 0 ? findRepeatOption(event) : null;
        if (!repeatAction) this.stopAuto(false);

        const info = this.host.getInfo();
        let nextNotice = this.snap.notice;
        if (this.pendingError) {
          nextNotice = { kind: "error", failure: this.pendingError, retry: () => this.reconnect() };
          this.pendingError = undefined;
        } else if (this.snap.needsModelConfirm && info?.publicMode) {
          nextNotice = { kind: "model_lost", withContinue: false };
        }

        this.emit({
          views: event,
          cast,
          hasScene,
          seen: event.seen,
          undoable: event.undo,
          repeatAction,
          working: false,
          preview: "",
          reasoning: "",
          pendingSaid: null,
          trends,
          notice: nextNotice,
        });

        const saveMark = `${event.seen}:${event.branches.map((b) => `${b.seq}@${b.time}`).join(",")}`;
        if (info?.publicMode && saveMark !== this.latestMark) {
          this.latestMark = saveMark;
          this.saveAttempts = 0;
          this.scheduleSave(saveMark);
        }

        if (this.pendingRewrite) {
          const rw = this.pendingRewrite;
          this.pendingRewrite = undefined;
          this.finishRewrite(rw);
        } else if (this.altState) {
          if (fromLiveStep) {
            const alt = this.altState;
            alt.remaining -= 1;
            if (alt.remaining > 0) {
              if (this.snap.sending) this.altNextPending = true;
              else void this.rewrite(alt.parent, alt.text, alt.runId);
            } else {
              const compareSeq = alt.narrativeSeq ?? this.screenHead?.seq ?? null;
              this.altState = null;
              this.altNextPending = false;
              this.emit({ generatingAlts: false, autoCompareSeq: compareSeq });
            }
          } else if (!this.snap.sending) {
            this.cancelAlts();
          }
        } else if (this.afterAuto) {
          const next = this.afterAuto;
          this.afterAuto = undefined;
          next();
        }
      }
    }
  }

  dispose(): void {
    this.cancelAlts(false);
    this.stopStream();
    this.cancelPreviewRaf();
    this.stopAuto(false);
    if (this.saveTimer) clearTimeout(this.saveTimer);
    if (this.trendTimer) clearTimeout(this.trendTimer);
    this.sound = null;
    this.ac.abort();
    delete document.documentElement.dataset.state;
  }
}

/** React 19 hook binding one authoritative GameSession per `(encodedId, language)`. */
export function useGameSession(host: SessionHost): { session: GameSession; snap: GameSessionSnapshot } {
  const sessionKey = `${host.apiPrefix ?? "/games"}:${host.encodedId}`;
  // Constructor is pure (zero side effects); start/dispose live in useEffect for React 19 StrictMode safety.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const session = useMemo(() => new GameSession(host), [sessionKey, host.language]);
  const prevRef = useRef<{ key: string; session: GameSession } | null>(null);

  useLayoutEffect(() => {
    session.updateHost(host);
  });

  useEffect(() => {
    const prev = prevRef.current;
    const carry =
      prev && prev.key === sessionKey && prev.session !== session
        ? prev.session.getHandoffForReload()
        : undefined;
    prevRef.current = { key: sessionKey, session };
    session.start(carry);
    return () => session.dispose();
  }, [session, sessionKey]);

  const snap = useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot);
  return { session, snap };
}
