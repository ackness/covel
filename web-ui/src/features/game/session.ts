import type { Failure, Json, Result } from "#kernel";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import {
  fetchStart, hasPublicModelFlag, postApi, statusOf, streamGameEvents, syncPublicModelFlag, withLanguage,
  type OpenHandoff, type PendingEdit, type ScreenEvent, type ShownStep, type Start, type ViewBlock, type ViewsEvent,
} from "@/api/client.ts";
import {
  castFromScene, isLiveOnServer, persistLiveSave, restoreBrowserSave,
  subscribeBrowserSaves, type CastMember, type SaveIssue,
} from "@/lib/headless.ts";
import { createSoundPlayer } from "@/lib/sound.ts";

export type SessionNotice =
  | { kind: "error"; failure: Failure; retry?: () => void; extra?: string }
  | { kind: "offline" }
  | { kind: "idle" }
  | { kind: "model_lost"; withContinue: boolean };

export type EditState = { seq: number; parent: number; said?: string; request?: string };

export type GameSessionSnapshot = {
  steps: readonly ShownStep[];
  screenGen: number;
  pendingSaid: string | null;
  preview: string;
  views: ViewsEvent | null;
  cast: readonly CastMember[];
  hasScene: boolean;
  turnCount: number;
  seen: number;
  undoable: boolean;
  isSpectator: boolean;
  working: boolean;
  sending: boolean;
  removed: boolean;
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
  language: string;
  worldId: string | null;
  gameTitle?: string;
  getInfo: () => Start | null;
  refreshStart: () => Promise<Start | null>;
  consumeHandoff: () => OpenHandoff | undefined;
  navigateGame: (gameId: string, handoff?: OpenHandoff) => void;
  clearModelLost: () => void;
  modelLostInitial: boolean;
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
  views: null,
  cast: [],
  hasScene: false,
  turnCount: 0,
  seen: 0,
  undoable: false,
  isSpectator: false,
  working: true,
  sending: false,
  removed: false,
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

/**
 * Single authoritative session controller for one open game.
 * Owns POST fetch SSE streaming, rAF-batched preview rendering, optimistic pending bubble,
 * edit/rewrite target verification, public-mode E2/E3 recovery & IndexedDB saves,
 * spectator bounded auto-advance, bar share trends, and SoundPlayer lifecycle.
 */
export class GameSession {
  private host: SessionHost;
  private ac = new AbortController();
  private listeners = new Set<() => void>();
  private snap: GameSessionSnapshot;

  private rawPreview = "";
  private previewRaf: number | null = null;
  private screenHead: ShownStep | undefined;
  private lastCall: { what: string; request: string; text?: string; arrived: boolean } | undefined;
  private afterViews: (() => void) | undefined;
  private afterAuto: (() => void) | undefined;
  private pendingError: Failure | undefined;
  private pendingRewrite: OpenHandoff["rewrite"] | undefined;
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

  updateHost(host: SessionHost): void {
    this.host = host;
  }

  /** Starts SSE streaming, listeners, and SoundPlayer inside an effect (StrictMode-safe). */
  start(): void {
    this.ac = new AbortController();
    this.sound = createSoundPlayer(this.ac.signal);
    if (!this.handoffConsumed) {
      this.handoffConsumed = true;
      const handoff = this.host.consumeHandoff();
      const info = this.host.getInfo();
      const needsModelConfirm = Boolean(info?.publicMode && !info.hasModel && (handoff?.modelLost || this.host.modelLostInitial));
      if (this.host.modelLostInitial) this.host.clearModelLost();
      this.pendingError = handoff?.error;
      this.pendingRewrite = handoff?.rewrite;
      this.pendingEdit = handoff?.edit;
      if (needsModelConfirm !== this.snap.needsModelConfirm) {
        this.emit({ needsModelConfirm });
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
    if (this.ac.signal.aborted) return;
    this.snap = { ...this.snap, ...patch };
    this.syncDocumentState();
    for (const fn of this.listeners) fn();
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
    if (this.snap.preview !== "") this.emit({ preview: "" });
  }

  private schedulePreviewFlush(): void {
    if (this.previewRaf !== null || this.ac.signal.aborted) return;
    this.previewRaf = requestAnimationFrame(() => {
      this.previewRaf = null;
      if (this.ac.signal.aborted) return;
      if (this.snap.preview !== this.rawPreview) {
        this.emit({ preview: this.rawPreview, working: true });
      }
    });
  }

  private currentEdit(fallbackText?: string): PendingEdit | undefined {
    const ed = this.snap.editing;
    return ed ? { ...ed, text: this.host.getDraft() || fallbackText || "" } : undefined;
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
      () => {
        const info = this.host.getInfo();
        if (!info?.hasModel) return;
        const nextNotice = this.snap.notice?.kind === "model_lost" ? (this.snap.idlePaused ? { kind: "idle" as const } : null) : this.snap.notice;
        this.emit({ needsModelConfirm: false, notice: nextNotice });
      },
      { signal: sig },
    );
    const info = this.host.getInfo();
    if (info?.publicMode) {
      subscribeBrowserSaves((msg) => {
        if (sig.aborted) return;
        if (msg.type === "deleted") {
          if (msg.ids.includes(this.host.gameId)) this.receive({ type: "removed" });
        } else if (msg.type === "remapped") {
          if (msg.oldId === this.host.gameId || msg.oldId === this.pendingRemap) {
            if (this.snap.sending) this.pendingRemap = msg.newId;
            else this.host.navigateGame(msg.newId, this.preserveHandoff());
          }
        }
      }, sig);
    }
  }

  private async boot(): Promise<void> {
    this.syncDocumentState();
    const info = this.host.getInfo();
    if (info?.publicMode && !isLiveOnServer(this.host.gameId)) {
      const restored = await restoreBrowserSave(this.host.gameId);
      if (this.ac.signal.aborted) return;
      if (restored.ok) {
        this.host.navigateGame(restored.id, this.preserveHandoff());
        return;
      }
      if (restored.code !== "not_found") {
        this.emit({
          working: false,
          notice: {
            kind: "error",
            failure: {
              code: restored.code,
              message: restored.code,
              retryable: restored.code === "unavailable" || restored.code === "rate_limited" || restored.code === "conflict",
            },
            retry: () => this.reconnect(),
          },
        });
        return;
      }
    }
    this.connect();
  }

  private connect(): void {
    if (this.ac.signal.aborted || this.snap.idlePaused || this.snap.removed) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    void streamGameEvents(
      this.host.encodedId,
      this.host.language,
      {
        onEvent: (ev) => this.receive(ev),
        onHttpError: ({ status, failure }) => {
          if (this.ac.signal.aborted) return;
          if (status === 404 && failure.code === "not_found") {
            const info = this.host.getInfo();
            if (info?.publicMode && !this.restoring) {
              this.restoring = true;
              void restoreBrowserSave(this.host.gameId).then((restored) => {
                this.restoring = false;
                if (this.ac.signal.aborted) return;
                if (restored.ok) {
                  if (this.snap.sending) {
                    this.pendingRemap = restored.id;
                    return;
                  }
                  this.host.navigateGame(restored.id, this.preserveHandoff());
                  return;
                }
                if (restored.code !== "not_found") {
                  this.emit({
                    working: false,
                    notice: {
                      kind: "error",
                      failure: {
                        code: restored.code,
                        message: restored.code,
                        retryable: restored.code === "unavailable" || restored.code === "rate_limited" || restored.code === "conflict",
                      },
                      retry: () => this.reconnect(),
                    },
                  });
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
          if (this.ac.signal.aborted || this.snap.idlePaused || this.snap.removed) return;
          this.emit({ notice: { kind: "offline" } });
          this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = undefined;
            if (!this.ac.signal.aborted && !this.snap.idlePaused && !this.snap.removed) this.connect();
          }, 2000);
        },
      },
      this.ac.signal,
    );
  }

  reconnect = (): void => {
    this.emit({ idlePaused: false, notice: null, working: true });
    this.connect();
  };

  stopRequest = (): void => {
    void postApi(`/games/${this.host.encodedId}/stop`, null);
  };

  stopAuto = (abort = false): void => {
    this.autoGen += 1;
    this.afterAuto = undefined;
    if (this.autoTimer) {
      clearTimeout(this.autoTimer);
      this.autoTimer = undefined;
    }
    if (abort && this.busy()) this.stopRequest();
    if (this.snap.autoLeft !== 0 || this.snap.autoRunning) {
      this.emit({ autoLeft: 0, autoRunning: false });
    }
  };

  startAuto = (count: number): void => {
    if (!this.snap.isSpectator || this.needsChoice() || this.busy()) return;
    const n = Math.min(20, Math.max(1, Math.trunc(count || 3)));
    this.autoGen += 1;
    this.emit({ autoLeft: n, autoRunning: true });
    void this.stepAuto(this.autoGen, this.snap.seen);
  };

  private async stepAuto(gen: number, expectedSeen: number): Promise<void> {
    if (gen !== this.autoGen || this.snap.autoLeft <= 0 || !this.snap.isSpectator || this.ac.signal.aborted || this.needsChoice() || this.busy()) {
      return;
    }
    if (this.snap.seen !== expectedSeen) {
      this.stopAuto(false);
      return;
    }
    const before = this.snap.seen;
    const ok = await this.call("main@1/respond", { text: this.host.t("auto_prompt") }, undefined, expectedSeen);
    if (!ok || gen !== this.autoGen) return;
    const nextLeft = Math.max(0, this.snap.autoLeft - 1);
    this.emit({ autoLeft: nextLeft, autoRunning: nextLeft > 0 });
    const schedule = () => {
      if (
        gen !== this.autoGen ||
        this.snap.autoLeft <= 0 ||
        this.autoTimer !== undefined ||
        !this.snap.isSpectator ||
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
    this.stopAuto(false);
    const editing: EditState | null =
      step && step.parent !== null ? { seq: step.seq, parent: step.parent, said: step.said, request: step.request } : null;
    if (editing && step?.said) this.host.setDraft(step.said);
    else if (clearDraft) this.host.setDraft("");
    this.emit({ editing });
  };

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
    if (text && this.host.getDraft().trim() === text) this.host.setDraft("");
    this.emit({
      pendingSaid: text ?? null,
      notice: null,
      sending: true,
      idlePaused: false,
    });

    const info = this.host.getInfo();
    const hadModel = Boolean(info?.publicMode && (info.hasModel || hasPublicModelFlag()));
    const result = await postApi<Result>(`/games/${this.host.encodedId}/call`, { name, input: value, request: mine.request, seen: at });
    if (this.ac.signal.aborted) return false;

    if (!result.ok && info?.publicMode && result.error.code === "not_found" && statusOf(result) === 404) {
      const targetId = this.pendingRemap ?? (await restoreBrowserSave(this.host.gameId));
      const restored = typeof targetId === "string" ? { ok: true as const, id: targetId } : targetId;
      this.pendingRemap = undefined;
      if (this.ac.signal.aborted) return false;

      if (restored.ok) {
        if (hadModel) {
          const fresh = await fetchStart(this.host.language, this.ac.signal);
          if (this.ac.signal.aborted) return false;
          if (!fresh.ok || !fresh.data.hasModel) {
            if (fresh.ok) syncPublicModelFlag(false);
            const editHandoff = this.currentEdit(rewriteText);
            const nextDraft = this.host.getDraft() || text || rewriteText || "";
            if (nextDraft) this.host.setDraft(nextDraft);
            this.host.navigateGame(restored.id, {
              ...(fresh.ok ? { modelLost: true } : {}),
              ...(editHandoff ? { edit: editHandoff } : {}),
            });
            return false;
          }
        }
        const again = await postApi<Result>(`/games/${encodeURIComponent(restored.id)}/call`, {
          name, input: value, request: mine.request, seen: at,
        });
        if (this.ac.signal.aborted) return false;
        if (again.ok) {
          mine.arrived = true;
          await persistLiveSave(restored.id, this.host.worldId, this.host.gameTitle);
        }
        if (this.ac.signal.aborted) return false;
        const nextDraft = again.ok
          ? (rewriteText && this.host.getDraft().trim() === rewriteText ? "" : this.host.getDraft())
          : (this.host.getDraft() || text || rewriteText || "");
        this.host.setDraft(nextDraft);
        const rewriteParent =
          name === "kernel@1/goto" && value && typeof value === "object" && "step" in value
            ? Number((value as { step: number }).step)
            : -1;
        const nextHandoff: OpenHandoff | undefined = again.ok
          ? rewriteText
            ? { rewrite: { text: rewriteText, request: mine.request, parent: rewriteParent } }
            : undefined
          : this.preserveHandoff({ error: again.error }, rewriteText);
        this.host.navigateGame(restored.id, nextHandoff);
        return again.ok;
      }

      if (restored.code !== "not_found") {
        if (text || rewriteText) this.host.setDraft(this.host.getDraft() || text || rewriteText!);
        this.emit({
          sending: false,
          pendingSaid: null,
          notice: {
            kind: "error",
            failure: {
              code: restored.code,
              message: restored.code,
              retryable: restored.code === "unavailable" || restored.code === "rate_limited" || restored.code === "conflict",
            },
            retry: retry ?? (() => void this.call(name, value, undefined, at, rewriteText)),
          },
        });
        return false;
      }
    }

    if (this.pendingRemap && !this.ac.signal.aborted) {
      const nextId = this.pendingRemap;
      this.pendingRemap = undefined;
      this.host.navigateGame(nextId, this.preserveHandoff(undefined, rewriteText));
      return result.ok;
    }

    if (result.ok) {
      mine.arrived = true;
      this.emit({ sending: false, needsModelConfirm: false });
      return true;
    }

    if (!mine.arrived) {
      this.stopAuto(false);
      if (text || rewriteText) this.host.setDraft(this.host.getDraft() || text || rewriteText!);
      this.emit({
        sending: false,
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
    const request = crypto.randomUUID();
    const send = (targetEncoded: string) =>
      postApi<Result>(withLanguage(`/games/${targetEncoded}/call`, this.host.language), {
        name,
        input,
        request,
        ...(at !== undefined ? { seen: at } : {}),
      });
    let res = await send(this.host.encodedId);
    if (this.ac.signal.aborted) return { ok: false, code: "cancelled", message: this.host.t("cancelled") };
    if (!res.ok && info?.publicMode && res.error.code === "not_found" && statusOf(res) === 404) {
      const targetId = this.pendingRemap ?? (await restoreBrowserSave(this.host.gameId));
      const restored = typeof targetId === "string" ? { ok: true as const, id: targetId } : targetId;
      this.pendingRemap = undefined;
      if (this.ac.signal.aborted) return { ok: false, code: "cancelled", message: this.host.t("cancelled") };
      if (!restored.ok) return { ok: false, code: restored.code, message: this.host.t(restored.code) };
      res = await send(encodeURIComponent(restored.id));
      if (res.ok) await persistLiveSave(restored.id, this.host.worldId, this.host.gameTitle);
      this.host.navigateGame(restored.id);
    }
    if ("ok" in res && res.ok) return { ok: true, value: res.value };
    const err = "error" in res ? res.error : { code: "unavailable", message: this.host.t("unavailable") };
    return { ok: false, code: err.code, message: err.message || this.host.t(err.code) };
  };

  rewrite = async (parent: number, text: string): Promise<void> => {
    const before = this.snap.seen;
    const ok = await this.call("kernel@1/goto", { step: parent }, () => void this.rewrite(parent, text), this.snap.seen, text);
    if (!ok || this.ac.signal.aborted) return;
    this.setEditing(undefined, false);
    const sendNext = () => void this.call("main@1/respond", { text });
    if (this.snap.seen !== before) sendNext();
    else this.afterViews = sendNext;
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
      if (!this.snap.sending && this.host.getDraft() === this.lastCall.text) this.host.setDraft("");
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
      case "removed": {
        const info = this.host.getInfo();
        if (info?.publicMode && this.host.isRemoving()) return;
        this.stopAuto(false);
        this.clearPreviewNow();
        this.emit({ removed: true, working: false, sending: false, pendingSaid: null, notice: null });
        return;
      }
      case "idle": {
        this.stopAuto(false);
        this.clearPreviewNow();
        this.liveStepPending = false;
        const info = this.host.getInfo();
        const lostModel = Boolean(info?.publicMode && (info.hasModel || this.snap.needsModelConfirm));
        if (lostModel) {
          void this.host.refreshStart();
          this.emit({
            idlePaused: true,
            working: false,
            pendingSaid: null,
            needsModelConfirm: true,
            notice: { kind: "model_lost", withContinue: true },
          });
        } else {
          this.emit({
            idlePaused: true,
            working: false,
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
            this.pendingError ??= { code: "conflict", message: "The edited message is no longer on the current route", retryable: false };
          }
        } else if (nextEditing && !event.steps.some((s) => matchesEdit(nextEditing!, s))) {
          nextEditing = null;
        }

        const turnCount = event.steps.filter((s) => s.said || s.shows.some((x) => x.story)).length;
        this.emit({
          steps: event.steps,
          screenGen: this.snap.screenGen + 1,
          preview: "",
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
        this.rawPreview = "";
        this.liveStepPending = true;
        for (const s of event.step.shows) {
          if (s.block.type === "sound" && !s.block.loop) this.sound?.playOnce(s.block.asset);
        }
        const hasStory = event.step.shows.some((s) => s.story);
        this.emit({
          steps: [...this.snap.steps, event.step],
          preview: "",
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
        this.stopAuto(false);
        this.clearPreviewNow();
        this.liveStepPending = false;
        this.emit({
          working: false,
          pendingSaid: null,
          notice: { kind: "error", failure: event.error, retry: () => this.reconnect() },
        });
        return;
      }
      case "views": {
        this.cancelPreviewRaf();
        this.rawPreview = "";
        const fromLiveStep = this.liveStepPending;
        this.liveStepPending = false;
        const cast = castFromScene(event.scene);
        const hasScene = event.scene.some((v) => v.block.type === "card");
        const isSpectator = event.main === "official.narrator-spectator";
        this.sound?.syncViews([...event.scene, ...event.panel, ...event.focus], fromLiveStep);
        const trends = this.computeTrends([...event.status, ...event.panel, ...event.focus]);
        const focusBlocks = event.focus.filter((item) => item.block.type !== "sound");
        if (!isSpectator || focusBlocks.length > 0) this.stopAuto(false);

        const info = this.host.getInfo();
        let nextNotice = this.snap.notice;
        if (this.pendingError) {
          nextNotice = { kind: "error", failure: this.pendingError, retry: () => this.reconnect() };
          this.pendingError = undefined;
        } else if (this.snap.needsModelConfirm && info?.publicMode && !info.hasModel) {
          nextNotice = { kind: "model_lost", withContinue: false };
        }

        this.emit({
          views: event,
          cast,
          hasScene,
          seen: event.seen,
          undoable: event.undo,
          isSpectator,
          working: false,
          preview: "",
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
          if (this.screenHead && this.screenHead.request === rw.request && this.screenHead.parent === rw.parent && event.seen === this.screenHead.seq) {
            void this.call("main@1/respond", { text: rw.text });
          } else {
            if (!this.host.getDraft()) this.host.setDraft(rw.text);
            this.emit({
              notice: {
                kind: "error",
                failure: { code: "conflict", message: "The game moved to another step before the edit was sent", retryable: false },
                retry: () => this.reconnect(),
              },
            });
          }
        } else {
          if (this.afterViews) {
            const next = this.afterViews;
            this.afterViews = undefined;
            next();
          }
          if (this.afterAuto) {
            const next = this.afterAuto;
            this.afterAuto = undefined;
            next();
          }
        }
      }
    }
  }

  dispose(): void {
    this.cancelPreviewRaf();
    this.stopAuto(false);
    if (this.saveTimer) clearTimeout(this.saveTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.trendTimer) clearTimeout(this.trendTimer);
    this.sound = null;
    this.ac.abort();
    delete document.documentElement.dataset.state;
  }
}

/** React 19 hook binding one authoritative GameSession per `(encodedId, language)`. */
export function useGameSession(host: SessionHost): { session: GameSession; snap: GameSessionSnapshot } {
  // Constructor is pure (zero side effects); start/dispose live in useEffect for React 19 StrictMode safety.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const session = useMemo(() => new GameSession(host), [host.encodedId, host.language]);

  useEffect(() => {
    session.updateHost(host);
  });

  useEffect(() => {
    session.start();
    return () => session.dispose();
  }, [session]);

  const snap = useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot);
  return { session, snap };
}
