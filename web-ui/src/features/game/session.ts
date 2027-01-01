import type { Failure, Json } from "#kernel";
import type { GameCallResult } from "@/state/app.tsx";
import { useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import {
  fetchStart, hasPublicModelFlag, postApi, statusOf, streamGameEvents, syncPublicModelFlag, withLanguage,
  type CallFailure, type OpenHandoff, type Rewrite, type ScreenEvent, type ShownStep, type Start, type ViewBlock, type ViewsEvent,
} from "@/api/client.ts";
import {
  castFromScene, isLiveOnServer, persistLiveSave, restoreBrowserSave,
  subscribeBrowserSaves, type CastMember, type SaveIssue,
} from "@/lib/headless.ts";
import { readStoredPublicModel, rehydratePublicModel, subscribeStoredPublicModel } from "@/lib/public-model-store.ts";
import { createSoundPlayer } from "@/lib/sound.ts";
import { ActionDrafts, moveActionDrafts, type PendingEdit } from "@/lib/action-drafts.ts";

export type SessionNotice =
  | { kind: "error"; failure: Failure; retry?: () => void; extra?: string; fromResume?: boolean; forDraft?: boolean }
  | { kind: "offline" }
  | { kind: "idle" }
  | { kind: "model_lost"; withContinue: boolean };

export type EditState = Omit<PendingEdit, "text">;
type CallSuccess = { ok: true; value: Json; seen: number };
export type RepeatAction = { label: string; call: string; input: Json };

export type GameSessionSnapshot = {
  steps: readonly ShownStep[];
  screenGen: number;
  pendingSaid: string | null;
  draft: string;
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
  waitingFor?: number;
  disconnected: boolean;
  repeatAction: RepeatAction | null;
  working: false | "generating_story" | "settling" | "updating_options";
  sending: boolean;
  removed: boolean;
  removedWasOpen: boolean;
  idlePaused: boolean;
  needsModelConfirm: boolean;
  editing: EditState | null;
  notice: SessionNotice | null;
  saveIssue: SaveIssue | null;
  autoLeft: number;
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
  t: (key: string, values?: Record<string, string | number>) => string;
};

const INITIAL: GameSessionSnapshot = {
  steps: [],
  screenGen: 0,
  pendingSaid: null,
  draft: "",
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
  disconnected: false,
  repeatAction: null,
  working: "updating_options",
  sending: false,
  removed: false,
  removedWasOpen: false,
  idlePaused: false,
  needsModelConfirm: false,
  editing: null,
  notice: null,
  saveIssue: null,
  autoLeft: 0,
  trends: new Map(),
};

const isApiFailure = (res: unknown): res is { ok: false; error: Failure } =>
  Boolean(res && typeof res === "object" && "ok" in res && (res as { ok: unknown }).ok === false);

// Keep the last view editable during reconnects, but never submit against a stale step.
export const canAct = (s: GameSessionSnapshot) =>
  s.views !== null && !s.disconnected && !s.removed && !s.sending && !s.working && s.waitingFor === undefined;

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
  private altState: { parent: number; text: string; remaining: number; respondRequest?: string; narrativeSeq?: number } | null = null;
  private altNextPending = false;
  private screenHead: ShownStep | undefined;
  private lastCall?: { what: string; request: string; arrived: boolean; navOnly?: boolean; stopped?: boolean; target?: string; cancel: AbortController };
  private drafts = new ActionDrafts();
  private pendingError: CallFailure | undefined;
  private pendingRewrite: OpenHandoff["rewrite"];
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

  /** Starts SSE streaming, listeners, and SoundPlayer inside an effect (StrictMode-safe). */
  start(previous?: GameSession): void {
    this.ac = new AbortController();
    this.navigating = false;
    this.sound = createSoundPlayer(this.ac.signal);
    const info = this.host.getInfo();
    this.lastInfoHasModel = Boolean(info?.hasModel);
    this.lastHostModelLost = Boolean(info?.publicMode && !info.hasModel && this.host.modelLost);
    if (!this.handoffConsumed) {
      this.handoffConsumed = true;
      const handoff = this.host.consumeHandoff() ?? previous?.preserveHandoff() ?? {};
      this.drafts = handoff.drafts ?? previous?.drafts ?? new ActionDrafts(this.host.apiPrefix === "/studio" ? undefined : this.host.gameId);
      const needsModelConfirm = Boolean(info?.publicMode && (handoff.modelLost || this.lastHostModelLost));
      this.pendingError = handoff.error;
      this.pendingRewrite = handoff.rewrite;
      // Only a history edit can be restored before the branch and its requests are known.
      this.emit({ needsModelConfirm, editing: handoff.edit ?? null, draft: handoff.edit?.text ?? "" });
      if (handoff.modelLost && info?.publicMode && info.hasModel) void this.host.refreshStart();
    }
    this.bindListeners();
    this.syncDocumentState();
    if (info?.publicMode && !isLiveOnServer(this.host.gameId)) void this.restoreStream(() => this.connect());
    else this.connect();
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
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
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.streamAc?.abort();
    this.streamAc = null;
  }

  private navigateTo(nextId: string, handoff?: OpenHandoff): void {
    this.navigating = true;
    this.stopStream();
    // An old link can redirect before the first screen. Load the destination's drafts in that case.
    this.host.navigateGame(nextId, { ...handoff, drafts: this.drafts.tip === undefined ? undefined : this.drafts });
  }

  private async fetchFreshStart(): Promise<Start | null> {
    const refreshed = await this.host.refreshStart();
    if (refreshed || this.ac.signal.aborted || this.navigating) return refreshed;
    const direct = await fetchStart(this.host.language, this.ac.signal);
    return direct.ok ? direct.data : null;
  }

  private busy(): boolean {
    return this.snap.sending || Boolean(this.snap.working);
  }

  private syncDocumentState(): void {
    const busy = this.busy();
    const hasError = this.snap.notice?.kind === "error" || this.snap.notice?.kind === "offline";
    const composerHidden = !this.snap.editing && this.snap.views?.focus.some((v) => v.block.type !== "sound");
    document.documentElement.dataset.state = busy ? "working" : hasError ? "failed" : composerHidden ? "choice" : "idle";
  }

  private resetPreview(patch?: Partial<GameSessionSnapshot>): void {
    this.rawPreview = "";
    this.rawReasoning = "";
    if (this.previewRaf !== null) {
      cancelAnimationFrame(this.previewRaf);
      this.previewRaf = null;
    }
    if (patch) this.emit({ ...patch, preview: "", reasoning: "" });
  }

  private interruptTurn(patch: Partial<GameSessionSnapshot>): void {
    this.cancelRewrite(false);
    this.stopAuto();
    this.resetPreview({ working: false, generatingAlts: false, pendingSaid: null, ...patch });
  }

  private schedulePreviewFlush(): void {
    if (this.previewRaf !== null || this.ac.signal.aborted) return;
    this.previewRaf = requestAnimationFrame(() => {
      this.previewRaf = null;
      if (this.ac.signal.aborted) return;
      if (this.snap.preview !== this.rawPreview || this.snap.reasoning !== this.rawReasoning) {
        this.emit({ preview: this.rawPreview, reasoning: this.rawReasoning });
      }
    });
  }

  private cancelRewrite(emit = true): void {
    this.pendingRewrite = undefined;
    this.altState = null;
    this.altNextPending = false;
    if (emit && this.snap.generatingAlts) this.emit({ generatingAlts: false });
  }

  generateAlternatives = (step: ShownStep): void => {
    if (!canAct(this.snap) || this.snap.editing || this.altState || step.parent === null || !step.said) return;
    this.stopAuto(false);
    this.altState = { parent: step.parent, text: step.said, remaining: 2 };
    this.altNextPending = false;
    this.emit({ generatingAlts: true, autoCompareSeq: null });
    void this.rewrite(step.parent, step.said);
  };

  private hadPublicModel(): boolean {
    const info = this.host.getInfo();
    return Boolean(info?.publicMode && (info.hasModel || hasPublicModelFlag() || this.snap.needsModelConfirm || readStoredPublicModel()));
  }

  private restoreFailure(code: string): Failure {
    return { code, message: this.host.t(code), retryable: code === "unavailable" || code === "rate_limited" || code === "conflict" };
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

  private preserveHandoff(extra?: OpenHandoff): OpenHandoff {
    const { editing, draft, needsModelConfirm } = this.snap;
    const edit = editing ? { ...editing, text: draft } : undefined;
    return { modelLost: needsModelConfirm, edit, ...extra };
  }

  private bindListeners(): void {
    const sig = this.ac.signal;
    window.addEventListener(
      "covel:models",
      (ev) => {
        const detail = (ev as CustomEvent<{ hasModel?: boolean; cleared?: boolean }>).detail;
        const info = this.host.getInfo();
        if (detail?.cleared || (!info?.publicMode && info?.hasModel)) {
          this.clearModelLostState();
        } else if (info?.publicMode && (this.snap.needsModelConfirm || this.snap.notice?.kind === "model_lost")) {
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
            this.drafts.remap(msg.newId);
            if (this.snap.sending) this.pendingRemap = msg.newId;
            else this.navigateTo(msg.newId, this.preserveHandoff());
          }
        }
      }, sig);
    }
  }

  async restorePublicSession(usePendingRemap = false) {
    await rehydratePublicModel(this.host.language);
    if (this.ac.signal.aborted || this.navigating) return null;
    const target = usePendingRemap ? this.pendingRemap : undefined;
    const restored = target ? { ok: true as const, id: target } : await restoreBrowserSave(this.host.gameId);
    if (restored.ok) this.drafts.remap(restored.id);
    if (usePendingRemap) this.pendingRemap = undefined;
    return this.ac.signal.aborted || this.navigating ? null : restored;
  }

  /** Restore the same public save on open, reconnect or idle resume, including its draft. */
  private async restoreStream(onMissing: () => void, retry: () => void = this.reconnect): Promise<void> {
    const gen = this.streamGen;
    const restored = await this.restorePublicSession();
    if (!restored || gen !== this.streamGen) return;
    if (!restored.ok) {
      this.cancelRewrite();
      if (restored.code === "not_found") onMissing();
      else this.emit({ working: false, notice: { kind: "error", failure: this.restoreFailure(restored.code), retry } });
      return;
    }
    if (this.snap.sending) {
      this.pendingRemap = restored.id;
      return;
    }
    const loss = await this.detectModelLoss(this.snap.needsModelConfirm);
    if (this.ac.signal.aborted || this.navigating || gen !== this.streamGen) return;
    this.navigateTo(restored.id, this.preserveHandoff(loss.lost && loss.notify ? { modelLost: true } : undefined));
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
            const removed = () => this.receive({ type: "removed" });
            if (this.host.getInfo()?.publicMode) void this.restoreStream(removed);
            else removed();
            return;
          }
          this.cancelRewrite();
          this.resetPreview({ disconnected: true, working: false, notice: { kind: "error", failure, retry: this.reconnect } });
        },
        onDisconnect: () => {
          if (this.ac.signal.aborted || this.navigating || gen !== this.streamGen || this.snap.idlePaused || this.snap.removed) return;
          this.resetPreview({ disconnected: true, notice: { kind: "offline" } });
          this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = undefined;
            if (gen === this.streamGen) this.connect();
          }, 2000);
        },
      },
      signal,
      this.host.apiPrefix ?? "/games",
    );
  }

  reconnect = (): void => {
    if (this.ac.signal.aborted || this.navigating) return;
    this.emit({ idlePaused: false, notice: null, working: "updating_options" });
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
    this.emit({ working: "updating_options", notice: null });
    await this.restoreStream(() => {
      const message = this.host.t("browser_save_unavailable");
      this.emit({
        working: false, idlePaused: true,
        notice: { kind: "error", failure: { code: "not_found", message, retryable: false }, extra: message },
      });
    }, this.resumeIdle);
    this.restoring = false;
  };

  /** Cancels the active SSE stream, refreshes IndexedDB save revs, and re-checks version compatibility without overwriting diverged saves. */
  retrySaveConflict = async (): Promise<void> => {
    if (this.ac.signal.aborted || this.navigating) return;
    this.stopStream();
    this.latestMark = "";
    this.savedMark = "";
    this.saveAttempts = 0;
    this.emit({ working: "updating_options", saveIssue: null });
    await this.host.refreshStart();
    if (this.ac.signal.aborted || this.navigating) return;
    this.connect();
  };

  private async stopRequest(): Promise<boolean> {
    const active = this.snap.sending ? this.lastCall : undefined;
    const target = active ? active.target : this.host.encodedId;
    if (!target) {
      if (active) {
        active.stopped = true;
        this.drafts.stop(active.request);
        active.cancel.abort();
      }
      return true;
    }
    const replay = target !== this.host.encodedId ? active?.request : undefined;
    const res = await postApi<null>(`${this.host.apiPrefix ?? "/games"}/${target}/stop`, replay ?? null);
    if (this.ac.signal.aborted || this.navigating) return false;
    if (isApiFailure(res)) {
      if (active && this.host.getInfo()?.publicMode && res.error.code === "not_found" && statusOf(res) === 404) {
        active.stopped = true;
        this.drafts.stop(active.request);
        active.cancel.abort();
        return true;
      }
      if (this.busy()) {
        this.emit({
          notice: {
            kind: "error",
            failure: { ...res.error, retryable: true },
            retry: () => { if (this.busy()) void this.stopAuto(true); },
          },
        });
      }
      return false;
    }
    if (active) {
      active.stopped = true;
      this.drafts.stop(active.request);
      if (!active.navOnly) active.cancel.abort();
    }
    return true;
  }

  stopAuto = (abort = false): Promise<void> => {
    if (abort) {
      if (this.pendingRewrite && !this.altState) this.pendingRewrite.stopped = true;
      else this.cancelRewrite();
    }
    this.autoGen += 1;
    clearTimeout(this.autoTimer);
    this.autoTimer = undefined;
    const pending = abort && this.busy() ? this.stopRequest().then(() => undefined) : Promise.resolve();
    if (this.snap.autoLeft) this.emit({ autoLeft: 0 });
    return pending;
  };

  startAuto = (count: number): void => {
    if (this.snap.autoLeft || !this.snap.repeatAction || !canAct(this.snap)) return;
    const n = Math.min(20, Math.max(1, Math.trunc(count || 3)));
    this.autoGen += 1;
    this.emit({ autoLeft: n });
    void this.stepAuto(this.autoGen, this.snap.seen);
  };

  private async stepAuto(gen: number, expectedSeen: number): Promise<void> {
    if (gen !== this.autoGen || this.ac.signal.aborted || this.navigating) return;
    const action = this.snap.repeatAction;
    if (!action || this.snap.seen !== expectedSeen || !canAct(this.snap)) return this.stopAuto();
    const ok = await this.call(action.call, action.input, expectedSeen);
    if (gen !== this.autoGen) return;
    this.emit({ autoLeft: ok ? this.snap.autoLeft - 1 : 0 });
    this.scheduleAuto();
  }

  // Whichever arrives last (POST or views) schedules the next turn once.
  private scheduleAuto() {
    if (!this.snap.autoLeft || this.autoTimer || !canAct(this.snap) || this.snap.notice?.kind === "error") return;
    const gen = this.autoGen, seen = this.snap.seen;
    this.autoTimer = setTimeout(() => {
      this.autoTimer = undefined;
      void this.stepAuto(gen, seen);
    }, 220);
  }

  private withoutDraftError() {
    const { notice } = this.snap;
    return notice?.kind === "error" && notice.forDraft ? null : notice;
  }

  setDraft = (draft: string): void => {
    if (!this.snap.views || this.ac.signal.aborted || this.navigating || this.snap.removed) return;
    if (!this.snap.editing) this.drafts.edit(draft, this.snap.sending ? this.lastCall?.request : undefined);
    this.emit({ draft, notice: this.withoutDraftError() });
  };

  // The screen can arrive well before views. Change the edit target and branch draft together.
  private selectDraft(views: ViewsEvent, advancing: boolean) {
    const { draft, editing, steps } = this.snap;
    const tip = views.branches.find((b) => b.active)?.seq;
    const moved = tip !== undefined && (!this.snap.views || views.seen !== this.snap.seen);
    if (moved) this.drafts.select(tip, steps, advancing, views.seen);
    if (editing && !this.pendingRewrite && !steps.some((step) => matchesEdit(editing, step))) {
      if (draft && draft !== editing.said) {
        this.drafts.edits.set(editing.seq, { ...editing, text: draft });
        this.pendingError ??= { failure: { code: "conflict", message: this.host.t("conflict"), retryable: false } };
        // The active line can end in several navigation steps after its last content step.
        const atParent = tip !== undefined && editing.parent >= tip && steps.some((s) => s.seq === editing.parent);
        if (atParent && !this.drafts.text) this.drafts.edit(draft);
      }
      return { editing: null, draft: this.drafts.text };
    }
    return { editing, draft: moved && !editing ? this.drafts.text : draft };
  }

  setEditing = (step?: ShownStep): void => {
    if (!canAct(this.snap) || this.pendingRewrite) return;
    if (step) this.cancelRewrite();
    this.stopAuto(false);
    const editing: EditState | null =
      step && step.parent !== null ? { seq: step.seq, parent: step.parent, said: step.said, request: step.request } : null;
    const saved = editing && this.drafts.edits.get(editing.seq);
    const revision = editing?.request ? this.drafts.rewriteText(editing.request) : undefined;
    const draft = saved && step && matchesEdit(saved, step) ? saved.text : revision ?? editing?.said ?? this.drafts.text;
    if (editing) this.drafts.edits.delete(editing.seq);
    this.emit({ editing, draft, notice: this.withoutDraftError() });
  };

  private callError({ failure, call, rewrite }: CallFailure, draft: string, seen: number): SessionNotice {
    const text = call?.name === "main@1/respond" ? (call.input as { text: string }).text : rewrite?.text;
    const unchanged = call?.seen === seen && (!text || draft.trim() === text);
    const retry = () => {
      if (!call || this.busy() || this.snap.notice?.kind !== "error" || this.snap.notice.retry !== retry) return;
      if (rewrite) void this.rewrite(rewrite.parent, rewrite.text, call.request);
      else void this.call(call.name, call.input, call.seen, undefined, call.request);
    };
    return { kind: "error", failure, forDraft: Boolean(text), retry: unchanged ? retry : undefined };
  }

  call = async (name: string, value: Json, at = this.snap.seen, rewrite?: Rewrite, retryId?: string): Promise<boolean> => {
    if (!canAct(this.snap)) return false;
    const navOnly = name === "kernel@1/undo" || name === "kernel@1/goto";
    const what = JSON.stringify([name, value, at]);
    const text = name === "main@1/respond" ? (value as { text: string }).text : undefined;
    const current = this.drafts.current;
    const pending = text && current?.seen === at && current.pending?.trim() === text ? current.requests.at(-1) : undefined;
    const previous = this.lastCall?.what === what && !this.lastCall.arrived ? this.lastCall.request : undefined;
    const request = retryId ?? previous ?? pending ?? `${Date.now()}-${Math.random()}`;
    this.lastCall = { what, request, arrived: false, navOnly, target: this.host.encodedId, cancel: new AbortController() };
    const mine = this.lastCall;
    const call = { name, input: value, request, seen: at };
    if (!text && !navOnly && at === this.snap.seen) this.drafts.followChange(request, at);
    // Either the HTTP reply or the stream can arrive first. Both must finish before sending.
    if (rewrite) this.pendingRewrite = { ...rewrite, request };
    const failed = (failure: Failure) => {
      const draft = text && !this.snap.editing ? this.drafts.text : this.snap.draft;
      const notice = this.snap.notice ?? this.callError({ failure, call, rewrite }, draft, this.snap.seen);
      // A late HTTP failure cannot clear the next turn already on the stream.
      this.cancelRewrite(false);
      this.stopAuto();
      this.emit({ sending: false, generatingAlts: false, pendingSaid: null, draft, notice });
    };
    const draft = text && !this.snap.editing ? this.drafts.submit(this.snap.draft, text, request, at) : this.snap.draft;
    this.emit({
      draft,
      pendingSaid: text ?? null,
      notice: null,
      sending: true,
      idlePaused: false,
    });

    const info = this.host.getInfo();
    const hadModel = this.hadPublicModel();
    const result = await postApi<CallSuccess>(
      `${this.host.apiPrefix ?? "/games"}/${this.host.encodedId}/call`,
      call,
      AbortSignal.any([this.ac.signal, mine.cancel.signal]),
    );
    if (this.ac.signal.aborted || this.navigating || this.snap.removed) return false;

    if (!result.ok && info?.publicMode && result.error.code === "not_found" && statusOf(result) === 404) {
      mine.target = undefined;
      const restored = await this.restorePublicSession(true);
      if (!restored) return false;

      if (restored.ok) {
        if (hadModel) {
          const loss = await this.detectModelLoss(hadModel);
          if (this.ac.signal.aborted || this.navigating) return false;
          if (loss.lost) {
            this.navigateTo(restored.id, this.preserveHandoff({ modelLost: loss.notify }));
            return false;
          }
        }
        if (mine.stopped || mine.cancel.signal.aborted) {
          this.navigateTo(restored.id, this.preserveHandoff());
          return false;
        }
        // A stop belongs to this request, including the gap while the save has no live server id.
        mine.target = encodeURIComponent(restored.id);
        const again = await postApi<CallSuccess>(`/games/${mine.target}/call`, call, AbortSignal.any([this.ac.signal, mine.cancel.signal]));
        if (this.ac.signal.aborted || this.navigating) return false;
        if (again.ok) {
          if (text) this.drafts.confirm(request, again.seen > at);
          await persistLiveSave(restored.id, this.host.worldId, this.host.gameTitle);
        }
        if (this.ac.signal.aborted || this.navigating) return false;
        const error = !again.ok && !mine.cancel.signal.aborted ? { failure: again.error, call, rewrite } : undefined;
        this.navigateTo(restored.id, this.preserveHandoff({ error, rewrite: again.ok ? this.pendingRewrite : undefined }));
        return again.ok;
      }

      if (restored.code !== "not_found") {
        failed(this.restoreFailure(restored.code));
        return false;
      }
    }

    if (this.pendingRemap && !this.ac.signal.aborted && !this.navigating) {
      const nextId = this.pendingRemap;
      this.pendingRemap = undefined;
      const remapError = result.ok || mine.stopped || mine.cancel.signal.aborted ? undefined : { failure: result.error, call, rewrite };
      this.navigateTo(nextId, this.preserveHandoff(remapError ? { error: remapError } : undefined));
      return result.ok;
    }

    if (result.ok) {
      mine.arrived = true;
      if (text) this.drafts.confirm(request, result.seen > at);
      if (!navOnly) this.host.clearModelLost();
      const waiting = result.seen > this.snap.seen;
      this.emit({
        sending: false, waitingFor: waiting ? result.seen : undefined,
        working: this.snap.working || (waiting && this.pendingRewrite ? "updating_options" : false),
        pendingSaid: waiting ? this.snap.pendingSaid : null, needsModelConfirm: navOnly && this.snap.needsModelConfirm,
      });
      if (this.pendingRewrite) this.finishRewrite();
      else if (this.altNextPending && this.altState) {
        this.altNextPending = false;
        void this.rewrite(this.altState.parent, this.altState.text);
      }
      return true;
    }

    if (!mine.arrived) {
      failed(
        mine.stopped || mine.cancel.signal.aborted
          ? { code: "cancelled", message: this.host.t("cancelled"), retryable: false }
          : result.error,
      );
    } else {
      this.emit({ sending: false });
      if (this.pendingRewrite) this.finishRewrite();
    }
    return false;
  };

  /** Invokes a game contract from Game Settings, returning structured Result while sharing public-mode restore. */
  callDirect = async (
    name: string,
    input: Json,
    at = this.snap.seen,
    signal?: AbortSignal,
  ): Promise<GameCallResult> => {
    const kernelCall = name.startsWith("kernel@1/");
    if (kernelCall && !canAct(this.snap)) return { ok: false, code: "unavailable", message: this.host.t("unavailable") };
    const info = this.host.getInfo();
    const hadModel = this.hadPublicModel();
    const request = crypto.randomUUID();
    const reqSignal = signal ? AbortSignal.any([this.ac.signal, signal]) : this.ac.signal;
    if (name === "kernel@1/change" && at === this.snap.seen) this.drafts.followChange(request, at);
    const send = (targetEncoded: string) => {
      const url = withLanguage(`${this.host.apiPrefix ?? "/games"}/${targetEncoded}/call`, this.host.language);
      return postApi<CallSuccess>(url, { name, input, request, seen: at }, reqSignal);
    };
    const cancelled = () => ({ ok: false as const, code: "cancelled", message: this.host.t("cancelled") });
    let res = await send(this.host.encodedId);
    if (reqSignal.aborted || this.navigating) return cancelled();
    if (!res.ok && info?.publicMode && res.error.code === "not_found" && statusOf(res) === 404) {
      const restored = await this.restorePublicSession(true);
      if (!restored) return cancelled();
      if (!restored.ok) return { ok: false, code: restored.code, message: this.host.t(restored.code) };
      const loss = await this.detectModelLoss(hadModel);
      if (reqSignal.aborted || this.navigating) return cancelled();
      const handoff = this.preserveHandoff(loss.lost && loss.notify ? { modelLost: true } : undefined);
      // Never silently run LLM-invoking contract calls (e.g. propose@1/propose) on the demo model after visitor model loss.
      if (loss.lost && !kernelCall) {
        this.navigateTo(restored.id, handoff);
        return { ok: false, code: "unavailable", message: this.host.t("session_model_lost") };
      }
      res = await send(encodeURIComponent(restored.id));
      if (reqSignal.aborted || this.navigating) return cancelled();
      if (res.ok) {
        await persistLiveSave(restored.id, this.host.worldId, this.host.gameTitle);
        if (reqSignal.aborted || this.navigating) return cancelled();
      }
      this.navigateTo(restored.id, handoff);
    }
    if (res.ok) {
      if (res.seen > this.snap.seen) this.emit({ waitingFor: res.seen });
      return { ok: true, value: res.value, seen: res.seen };
    }
    const err = res.error ?? { code: "unavailable", message: "" };
    return { ok: false, code: err.code, message: err.message || this.host.t(err.code) };
  };

  private finishRewrite(): void {
    const rw = this.pendingRewrite;
    if (!rw || !canAct(this.snap)) return;
    this.pendingRewrite = undefined;
    const { editing, seen, steps } = this.snap;
    const head = this.screenHead;
    const submit = rw.text && !rw.stopped && head?.request === rw.request && head.parent === rw.parent && head.seq === seen;
    if (submit) this.drafts.beginRewrite(seen, editing?.request);
    if (editing || submit) this.emit({ editing: null, draft: this.drafts.text });
    if (!rw.text) return;
    if (!submit) {
      const onRoute = steps.some((step) => step.request === rw.request && step.parent === rw.parent);
      const extra = !onRoute || (this.snap.draft && this.snap.draft !== rw.text) ? rw.text : undefined;
      if (editing && extra) this.drafts.edits.set(editing.seq, { ...editing, text: extra });
      this.cancelRewrite();
      if (onRoute && !this.snap.draft) this.setDraft(rw.text);
      if (rw.stopped && !extra) return;
      const code = rw.stopped ? "cancelled" : "conflict";
      this.emit({ notice: { kind: "error", failure: { code, message: this.host.t(code), retryable: false }, extra } });
      return;
    }
    void this.call("main@1/respond", { text: rw.text }, seen);
    if (this.altState) {
      this.altState.respondRequest = this.lastCall?.request;
      this.altState.narrativeSeq = undefined;
    }
  }

  rewrite = (parent: number, text?: string, retryId?: string) =>
    this.call("kernel@1/goto", { step: parent }, this.snap.seen, { parent, text }, retryId);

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
    if (this.lastCall && step.request === this.lastCall.request) this.lastCall.arrived = true;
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
      case "preview":
      case "reasoning": {
        if (event.type === "preview") this.rawPreview += event.text;
        else this.rawReasoning += event.text;
        if (!this.snap.working || this.snap.working === "updating_options") this.emit({ working: "generating_story" });
        this.schedulePreviewFlush();
        return;
      }
      case "discard":
        this.resetPreview({
          working: this.snap.working ? "updating_options" : false,
          pendingSaid: event.request === this.lastCall?.request ? null : this.snap.pendingSaid,
        });
        return;
      case "generating_story":
        this.resetPreview({ working: event.type });
        return;
      case "settling":
        this.emit({ working: event.type });
        return;
      case "removed": {
        const info = this.host.getInfo();
        if (info?.publicMode && this.host.isRemoving()) return;
        moveActionDrafts(this.host.gameId);
        const wasOpen = this.snap.steps.length > 0 || this.snap.views !== null;
        this.interruptTurn({ removed: true, removedWasOpen: wasOpen, sending: false, notice: null });
        return;
      }
      case "idle": {
        this.liveStepPending = false;
        const lost = this.hadPublicModel() && !readStoredPublicModel();
        if (lost) void this.host.refreshStart();
        this.interruptTurn({
          idlePaused: true, disconnected: false,
          needsModelConfirm: lost || this.snap.needsModelConfirm,
          notice: lost ? { kind: "model_lost", withContinue: true } : { kind: "idle" },
        });
        return;
      }
      case "screen": {
        this.stopAuto(false);
        this.liveStepPending = false;
        this.sound?.resetScreen();
        this.screenHead = event.steps.at(-1);
        for (const s of event.steps) this.markStepArrived(s);

        const turnReasoning: Record<number, string> = {};
        for (const s of event.steps) {
          const saved = s.reasoning?.trim() || this.snap.turnReasoning[s.seq];
          if (saved) turnReasoning[s.seq] = saved;
        }
        const turnCount = event.steps.filter((s) => s.said || s.shows.some((x) => x.story)).length;
        this.resetPreview({
          steps: event.steps,
          views: this.screenHead?.seq === this.snap.views?.seen ? this.snap.views : null,
          screenGen: this.snap.screenGen + 1,
          turnReasoning,
          autoCompareSeq: null,
          pendingSaid: null,
          working: event.phase ?? "updating_options",
          notice: null,
          turnCount,
        });
        return;
      }
      case "step": {
        this.screenHead = event.step;
        this.markStepArrived(event.step);
        const stepReasoning = event.step.reasoning?.trim();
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
        this.resetPreview({
          steps: [...this.snap.steps, event.step],
          ...(stepReasoning ? { turnReasoning: { ...this.snap.turnReasoning, [event.step.seq]: stepReasoning } } : {}),
          autoCompareSeq: null,
          pendingSaid: null,
          working: "updating_options",
          notice: null,
          turnCount: this.snap.turnCount + (event.step.said || hasStory ? 1 : 0),
        });
        return;
      }
      case "failed": {
        this.liveStepPending = false;
        this.interruptTurn({ notice: { kind: "error", failure: event.error, retry: this.reconnect, fromResume: true } });
        return;
      }
      case "views": {
        if (event.seen < Math.max(this.snap.waitingFor ?? 0, this.screenHead?.seq ?? 0)) return;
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
        const { draft, editing } = this.selectDraft(event, fromLiveStep);
        let nextNotice = this.snap.notice;
        if (this.pendingError) {
          nextNotice = this.callError(this.pendingError, draft, event.seen);
          if (nextNotice.kind === "error" && this.snap.draft && this.snap.draft !== draft) {
            nextNotice.extra = this.snap.draft;
          }
          this.pendingError = undefined;
        } else if (this.snap.needsModelConfirm && info?.publicMode) {
          nextNotice = { kind: "model_lost", withContinue: false };
        }

        this.resetPreview({
          views: event,
          editing,
          draft,
          cast,
          hasScene,
          seen: event.seen,
          waitingFor: undefined, disconnected: false,
          repeatAction,
          working: false,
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
          this.finishRewrite();
        } else if (this.altState) {
          if (fromLiveStep) {
            const alt = this.altState;
            alt.remaining -= 1;
            if (alt.remaining > 0) {
              if (this.snap.sending) this.altNextPending = true;
              else void this.rewrite(alt.parent, alt.text);
            } else {
              const compareSeq = alt.narrativeSeq ?? this.screenHead?.seq ?? null;
              this.altState = null;
              this.altNextPending = false;
              this.emit({ generatingAlts: false, autoCompareSeq: compareSeq });
            }
          } else if (!this.snap.sending) {
            this.cancelRewrite();
          }
        } else this.scheduleAuto();
      }
    }
  }

  dispose(): void {
    this.stopStream();
    this.resetPreview();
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
    const carry = prev?.key === sessionKey && prev.session !== session ? prev.session : undefined;
    prevRef.current = { key: sessionKey, session };
    session.start(carry);
    return () => session.dispose();
  }, [session, sessionKey]);

  const snap = useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot);
  return { session, snap };
}
