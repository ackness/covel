import type { Json } from "#kernel";
import {
  ArrowLeft, BookOpen, Check, Download, FileText, GitBranch, Lightbulb, Loader2, Mic, MoreVertical, Music2, PanelRight, Play, RotateCcw,
  Save, Search, Send, Sparkles, Square, Trash2, Volume2, VolumeX, X,
} from "lucide-react";
import { Popover } from "radix-ui";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { postApi, statusOf, withLanguage, type ShownStep } from "@/api/client.ts";
import { useConfirm } from "@/components/ConfirmDialog.tsx";
import { ErrorBoundary } from "@/components/ErrorBoundary.tsx";
import { MediaLightboxHost } from "@/components/MediaLightbox.tsx";
import { NotFoundView } from "@/components/NotFoundView.tsx";
import { StatusBadge } from "@/components/patterns.tsx";
import { Alert } from "@/components/ui/alert.tsx";
import { Button, IconButton } from "@/components/ui/button.tsx";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.tsx";
import { Input } from "@/components/ui/input.tsx";
import { Textarea } from "@/components/ui/textarea.tsx";
import { SidePanel } from "@/features/side/index.ts";
import type { WorldWorkbenchDraft } from "@/features/side/StudioWorldWorkbench.tsx";
import { StageView } from "@/features/stage/index.ts";
import { viewBlockKeys } from "@/features/story/FormBlock.tsx";
import { BlockView, StoryView } from "@/features/story/index.ts";
import { useDeleteGame } from "@/hooks/use-delete-game.tsx";
import { useSoundPrefs } from "@/hooks/use-sound-prefs.ts";
import { persistLiveSave, readBrowserSave, saveIssueKey } from "@/lib/headless.ts";
import { cn, downloadBlob, formatDateTime } from "@/lib/utils";
import { useApp } from "@/state/app.tsx";
import { guardCloseAutoFocus, OverlayTracker } from "@/state/overlays.tsx";
import { useToast } from "@/state/toast.tsx";
import { canAct, useGameSession } from "./session.ts";
import { HistoryDialog } from "./HistoryDialog.tsx";
import { SessionNoticeAlert } from "./SessionNoticeAlert.tsx";
import { formatStoryMarkdown, markdownFilename } from "../../../../web/shared/export-markdown.ts";

/**
 * Complete Covel Game Workspace:
 * - Authoritative POST fetch SSE session (`useGameSession`)
 * - Read (StoryView) & Stage (StageView) toggle with scoped `<ErrorBoundary>`s
 * - Collapsible desktop Side Panel + mobile Sheet (`SidePanel`) + Relations SVG Graph
 * - Focus cards / choices, Idea quick-chips, Spectator auto-advance, Edit-rewrite banner,
 *   auto-growing Composer, Public-mode E2/E3 recovery banners, and keyboard shortcuts gated by `openOverlays`.
 */
export default function GameView({ encodedId, isStudio = false }: { encodedId: string; isStudio?: boolean }) {
  const {
    info, language, activeWorld, gameId: routeGameId, modelLost, openOverlays,
    navigateHome, navigateGame, consumeHandoff, clearModelLost,
    openSettings, setActiveGame, refreshStart, t,
  } = useApp();
  const deleteGame = useDeleteGame();
  const { confirm } = useConfirm();
  const { toast } = useToast();

  const gameId = routeGameId ?? encodedId;

  const gameMeta = useMemo(() => (isStudio ? undefined : info?.games.find((g) => g.id === gameId)), [info?.games, gameId, isStudio]);
  const studioMeta = useMemo(() => (isStudio ? info?.studioSessions?.find((s) => s.id === gameId) : undefined), [info?.studioSessions, gameId, isStudio]);
  const [studioAction, setStudioAction] = useState<"save" | "reload" | "play" | null>(null);
  const studioOpRef = useRef(0);
  const studioWorkbenchDraftRef = useRef<WorldWorkbenchDraft | null>(null);
  const [studioSavedBanner, setStudioSavedBanner] = useState<{ kind: "world" | "theme" | "plugin"; id: string; savedSeen?: number; reloadError?: string } | null>(null);
  const [ideaUndoDraft, setIdeaUndoDraft] = useState<string | null>(null);
  const [pendingChoiceKey, setPendingChoiceKey] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);
  const [forkingSeq, setForkingSeq] = useState<number | null>(null);
  const [musicOpen, setMusicOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [musicMenu, setMusicMenu] = useState<{ mode: "auto" | "manual" | "muted"; track: string | null; tracks: { id: string; title?: string; loop: boolean }[] } | null>(null);
  const [voiceState, setVoiceState] = useState<"idle" | "requesting" | "recording" | "transcribing">("idle");
  const recorderRef = useRef<MediaRecorder | null>(null);
  const voiceStreamRef = useRef<MediaStream | null>(null);
  const voiceAbortRef = useRef<AbortController | null>(null);
  const voiceSessionRef = useRef<{ target: string; text?: string } | null>(null);
  const stoppingRef = useRef(false);
  const forkingRef = useRef(false);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const focusRef = useRef<HTMLDivElement | null>(null);
  const infoRef = useRef(info);
  const removingRef = useRef(false);
  const mountedRef = useRef(true);
  const activeEncodedRef = useRef(encodedId);
  activeEncodedRef.current = encodedId;

  const cancelVoiceInput = useCallback(() => {
    voiceSessionRef.current = null;
    const rec = recorderRef.current;
    recorderRef.current = null;
    if (rec) {
      rec.onstop = rec.ondataavailable = null;
      if (rec.state === "recording") try { rec.stop(); } catch {}
    }
    voiceStreamRef.current?.getTracks().forEach((tr) => tr.stop());
    voiceStreamRef.current = null;
    voiceAbortRef.current?.abort();
    voiceAbortRef.current = null;
    if (mountedRef.current) setVoiceState("idle");
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelVoiceInput();
    };
  }, [cancelVoiceInput]);

  useLayoutEffect(() => {
    infoRef.current = info;
  }, [info]);

  /* Refresh `/start` once if this open game id is missing from `info.games` (e.g. after public-mode remap or deep link). */
  const refreshedForRef = useRef<string | null>(null);
  useEffect(() => {
    if (!info || gameMeta || refreshedForRef.current === gameId) return;
    refreshedForRef.current = gameId;
    void refreshStart();
  }, [info, gameMeta, gameId, refreshStart]);

  /* Cancel any recording and pending studio actions when leaving a game. */
  const prevEncodedRef = useRef(encodedId);
  useEffect(() => {
    if (prevEncodedRef.current === encodedId) return;
    prevEncodedRef.current = encodedId;
    studioOpRef.current += 1;
    studioWorkbenchDraftRef.current = null;
    setStudioAction(null);
    setStudioSavedBanner(null);
    cancelVoiceInput();
    setIdeaUndoDraft(null);
  }, [encodedId, cancelVoiceInput]);

  const [viewPref, setViewPref] = useState<"read" | "stage">(() =>
    localStorage.getItem("viewMode") === "stage" ? "stage" : "read",
  );
  const [immersive, setImmersive] = useState(false);
  const [desktopSideOpen, setDesktopSideOpen] = useState(() => localStorage.getItem("panelClosed") !== "1");
  const [mobileSideOpen, setMobileSideOpen] = useState(false);
  const [isDesktop, setIsDesktop] = useState(() => window.matchMedia("(min-width: 64rem)").matches);
  const [autoTurns, setAutoTurns] = useState(3);
  const sound = useSoundPrefs();

  useEffect(() => {
    const mq = window.matchMedia("(min-width: 64rem)");
    const onChange = (e: MediaQueryListEvent) => setIsDesktop(e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  /* React to external settings imports/resets cleanly. */
  useEffect(() => {
    const onSettings = () => {
      setDesktopSideOpen(localStorage.getItem("panelClosed") !== "1");
      setViewPref(localStorage.getItem("viewMode") === "stage" ? "stage" : "read");
    };
    window.addEventListener("covel:settings", onSettings);
    return () => window.removeEventListener("covel:settings", onSettings);
  }, []);

  const { session, snap } = useGameSession({
    encodedId,
    gameId,
    apiPrefix: isStudio ? "/studio" : "/games",
    language,
    worldId: isStudio ? null : (activeWorld?.id ?? gameMeta?.world ?? null),
    gameTitle: studioMeta?.title ?? gameMeta?.title,
    getInfo: () => infoRef.current,
    refreshStart,
    consumeHandoff,
    navigateGame,
    clearModelLost,
    modelLost,
    isRemoving: () => removingRef.current,
    t,
  });
  const { draft } = snap;
  const updateDraft = session.setDraft;
  const canSubmit = canAct(snap);
  const canUndo = canSubmit && Boolean(snap.views?.undo);

  /* Share live steps, views & direct call bridge with GameSettingsSheet and CommandPalette (never runs on preview frames). */
  const sessionError = snap.notice?.kind === "error" ? t(snap.notice.failure.code) : "";
  useEffect(() => {
    setActiveGame({
      encodedId,
      removed: snap.removed,
      steps: snap.removed ? [] : snap.steps,
      hasScene: !snap.removed && snap.hasScene,
      undoable: canUndo,
      muted: !sound.enabled,
      views: snap.removed ? null : snap.views,
      error: snap.removed ? "" : sessionError,
      call: session.callDirect,
    });
  }, [encodedId, snap.removed, snap.steps, snap.hasScene, canUndo, sound.enabled, snap.views, sessionError, session, setActiveGame]);
  useEffect(() => () => setActiveGame(null), [setActiveGame]);

  /* Always attempt live `/games/:id/save` first so quota/storage failures never lose the latest turn; fall back with timestamp or error toast. */
  const handleDownloadSave = useCallback(async () => {
    try {
      const res = await fetch(`/games/${encodedId}/save`);
      if (res.ok) {
        downloadBlob(await res.blob(), `${gameId}.json`);
        return;
      }
    } catch {
      // Offline or evicted on server: fall back to browser IndexedDB snapshot below.
    }
    const local = await readBrowserSave(gameId);
    if (local) {
      downloadBlob(new Blob([JSON.stringify(local.save)], { type: "application/json" }), `${gameId}.json`);
      const stamp = local.time ? formatDateTime(local.time, language) : "";
      toast({
        title: t("data_backup_at"),
        description: stamp || t("browser_save_unavailable"),
        variant: "warning",
        durationMs: 6500,
      });
      return;
    }
    toast({
      title: t("save_failed"),
      description: t("unavailable"),
      variant: "destructive",
      durationMs: 6500,
    });
  }, [encodedId, gameId, language, t, toast]);

  /* Focus composer and place caret at end once synchronously on entering edit mode (never clobbering subsequent selection). */
  const lastFocusedEditSeqRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    const seq = snap.editing?.seq ?? null;
    if (seq === null) {
      lastFocusedEditSeqRef.current = null;
      return;
    }
    if (lastFocusedEditSeqRef.current === seq) return;
    lastFocusedEditSeqRef.current = seq;
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    const len = input.value.length;
    input.setSelectionRange(len, len);
  }, [snap.editing?.seq]);

  const busy = snap.sending || Boolean(snap.working);
  const statusKey = isStudio ? "studio_working" : snap.working || (snap.pendingSaid ? "generating_story" : "waiting");
  const focusBlocks = useMemo(
    () => (snap.views?.focus ?? []).filter((item) => item.block.type !== "sound"),
    [snap.views?.focus],
  );
  const ideaBlocks = snap.views?.ideas ?? [];
  const needsChoice = focusBlocks.length > 0;
  const composerHidden = needsChoice && !snap.editing;
  const showAutoBar = Boolean(snap.repeatAction) && !needsChoice;
  const autoRunning = snap.autoLeft > 0;
  const inStage = snap.hasScene && viewPref === "stage";
  const stageImmersive = inStage && immersive;
  const hasIdeaForm = ideaBlocks.some(({ block }) => block.type === "form");
  const hideIdeas = !hasIdeaForm && (!canSubmit || stageImmersive);
  const prompts = needsChoice ? focusBlocks : hideIdeas ? [] : ideaBlocks;
  const stageIdeas = inStage && !needsChoice && prompts.every(({ block }) =>
    block.type === "choices" && block.options.every((choice) => choice.call === "main@1/respond"));
  const promptKeys = viewBlockKeys(prompts, needsChoice ? "focus:" : "idea:");
  const composerPrompt = t(isStudio ? "studio_prompt" : hasIdeaForm ? "ideas_form_prompt" : "say");

  // The keyboard can shrink the prompt after the browser has already focused a field.
  useEffect(() => {
    const viewport = window.visualViewport ?? window;
    const revealField = () => {
      const field = document.activeElement;
      if (field?.matches("input, textarea") && focusRef.current?.contains(field)) field.scrollIntoView({ block: "nearest" });
    };
    viewport.addEventListener("resize", revealField);
    return () => viewport.removeEventListener("resize", revealField);
  }, []);

  useEffect(() => {
    if (!inStage && immersive) setImmersive(false);
  }, [inStage, immersive]);

  /* Clear in-flight choice / stop cues once the turn settles. */
  useEffect(() => {
    if (!busy) {
      setPendingChoiceKey(null);
      if (stoppingRef.current) {
        stoppingRef.current = false;
        setStopping(false);
      }
    }
  }, [busy]);

  /* Close mobile side drawer on screen reset (undo / branch switch). */
  const prevScreenGen = useRef(snap.screenGen);
  useEffect(() => {
    if (prevScreenGen.current !== snap.screenGen) {
      prevScreenGen.current = snap.screenGen;
      setIdeaUndoDraft(null);
      setMobileSideOpen(false);
    }
  }, [snap.screenGen]);

  const setViewMode = useCallback((mode: "read" | "stage") => {
    localStorage.setItem("viewMode", mode);
    setViewPref(mode);
  }, []);

  const toggleSidePanel = useCallback(() => {
    if (window.matchMedia("(min-width: 64rem)").matches) {
      setDesktopSideOpen((prev) => {
        const next = !prev;
        localStorage.setItem("panelClosed", next ? "0" : "1");
        return next;
      });
    } else {
      setMobileSideOpen((prev) => !prev);
    }
  }, []);

  const enterEdit = useCallback(
    (step: ShownStep) => {
      setIdeaUndoDraft(null);
      session.setEditing(step);
    },
    [session],
  );

  const cancelEdit = useCallback(() => session.setEditing(), [session]);

  const rewindTo = useCallback((parent: number) => {
    if (!canSubmit) return;
    void session.stopAuto(false);
    void session.rewrite(parent);
  }, [canSubmit, session]);

  // A language switch replaces the session, but keeps the same turn and edit target.
  const voiceTarget = JSON.stringify([encodedId, snap.seen, snap.editing?.seq]);
  useLayoutEffect(() => {
    const recording = voiceSessionRef.current;
    if (!recording || !snap.views || busy) return;
    if (recording.target !== voiceTarget) return cancelVoiceInput();
    if (!recording.text) return;
    voiceSessionRef.current = null;
    session.setDraft([session.getSnapshot().draft.trim(), recording.text].filter(Boolean).join(" "));
    inputRef.current?.focus();
  }, [voiceTarget, voiceState, snap.views, busy, session, cancelVoiceInput]);

  const toggleVoiceInput = useCallback(async () => {
    if (voiceState === "transcribing" || voiceState === "requesting") return;
    if (voiceState === "recording") { recorderRef.current?.stop(); return; }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      toast({ title: t("voice_mic_denied"), variant: "warning" });
      return;
    }
    const recording: NonNullable<typeof voiceSessionRef.current> = { target: voiceTarget };
    voiceSessionRef.current = recording;
    const current = () => voiceSessionRef.current === recording;
    setVoiceState("requesting");
    let stream: MediaStream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
    catch {
      if (!current()) return;
      setVoiceState("idle");
      toast({ title: t("voice_mic_denied"), variant: "warning" });
      return;
    }
    if (!current()) {
      stream.getTracks().forEach((tr) => tr.stop());
      return;
    }
    const mime = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/ogg", "audio/mp4"].find((m) => MediaRecorder.isTypeSupported(m));
    const chunks: Blob[] = [];
    let rec: MediaRecorder;
    try {
      rec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      voiceStreamRef.current = stream;
      recorderRef.current = rec;
      rec.ondataavailable = (ev) => { if (ev.data.size > 0) chunks.push(ev.data); };
      rec.onstop = () => {
        stream.getTracks().forEach((tr) => tr.stop());
        if (voiceStreamRef.current === stream) voiceStreamRef.current = null;
        if (recorderRef.current === rec) recorderRef.current = null;
        if (!current()) return;
        const blob = new Blob(chunks, { type: rec.mimeType || mime || "application/octet-stream" });
        if (blob.size === 0) { setVoiceState("idle"); return; }
        const ac = new AbortController();
        voiceAbortRef.current = ac;
        setVoiceState("transcribing");
        void fetch(withLanguage("/transcribe", language), { method: "POST", headers: { "content-type": blob.type || "application/octet-stream" }, body: blob, signal: ac.signal })
          .then(async (res) => {
            const data = (await res.json()) as { ok?: boolean; text?: string; error?: { message?: string } };
            if (!current()) return;
            if (!res.ok || !data.ok) { toast({ title: t("voice_failed"), description: data.error?.message, variant: "destructive" }); return; }
            recording.text = data.text?.trim();
          })
          .catch(() => {
            if (current()) toast({ title: t("voice_failed"), variant: "destructive" });
          })
          .finally(() => {
            if (voiceAbortRef.current === ac) voiceAbortRef.current = null;
            if (current()) setVoiceState("idle");
          });
      };
      setVoiceState("recording");
      rec.start();
    } catch {
      stream.getTracks().forEach((tr) => tr.stop());
      if (voiceStreamRef.current === stream) voiceStreamRef.current = null;
      recorderRef.current = null;
      if (current()) {
        setVoiceState("idle");
        toast({ title: t("voice_failed"), variant: "destructive" });
      }
    }
  }, [language, t, toast, voiceState, voiceTarget]);

  const handleStop = useCallback(() => {
    if (stoppingRef.current) return;
    stoppingRef.current = true;
    setStopping(true);
    void session.stopAuto(true).finally(() => (stoppingRef.current = false, setStopping(false)));
  }, [session]);
  const onVolumeChange = useCallback((pct: number) => {
    sound.setSoundVolume(pct / 100);
    if (pct === 0) sound.setSoundEnabled(false);
    else if (!sound.enabled) sound.setSoundEnabled(true);
  }, [sound]);
  const loadMusicMenu = useCallback(() => {
    void session.callDirect("music@1/current", null).then((res) => {
      if (mountedRef.current) setMusicMenu(res.ok ? (res.value as typeof musicMenu) : { mode: "auto", track: null, tracks: [] });
    });
  }, [session]);
  const runMusic = useCallback((method: string, input: Json, unmute = false) => {
    if (unmute && !sound.enabled) sound.setSoundEnabled(true);
    setMusicOpen(false);
    void session.callDirect(method, input).then((res) => { if (res.ok) loadMusicMenu(); });
  }, [loadMusicMenu, session, sound]);
  useEffect(() => { if (musicOpen) loadMusicMenu(); }, [musicOpen, loadMusicMenu]);

  const handleFork = useCallback(
    async (step?: number) => {
      if (forkingRef.current || !canSubmit) return;
      const originEncoded = encodedId;
      const originHash = `#/${originEncoded}`;
      forkingRef.current = true;
      setForkingSeq(step ?? -1);
      try {
        const payload: Json = step !== undefined ? { step } : {};
        const fork = (target: string) => postApi<{ id: string; world?: string | null; title?: string }>(
          `/games/${target}/fork`, payload,
        );
        let res = await fork(originEncoded);
        if (infoRef.current?.publicMode && "error" in res && res.error.code === "not_found" && statusOf(res) === 404) {
          const restored = await session.restorePublicSession();
          if (!restored) return;
          if (!restored.ok) {
            toast({ title: t(restored.code), variant: "destructive" });
            return;
          }
          res = await fork(encodeURIComponent(restored.id));
        }
        if (!("id" in res) || typeof res.id !== "string") {
          const err = "error" in res ? res.error : undefined;
          const code = err?.code ?? "unavailable";
          toast({
            title: t(code),
            description: err?.message && err.message !== code ? err.message : undefined,
            variant: "destructive",
          });
          return;
        }
        const persisted = infoRef.current?.publicMode
          ? await persistLiveSave(res.id, res.world ?? activeWorld?.id ?? gameMeta?.world ?? null, res.title ?? gameMeta?.title)
          : undefined;
        const issue = persisted && (persisted.issue ?? (!persisted.saved ? "unavailable" : undefined));
        toast({ title: t("fork_success"), description: issue ? t(saveIssueKey(issue)) : undefined, variant: issue ? "warning" : "success" });
        await refreshStart();
        if (mountedRef.current && activeEncodedRef.current === originEncoded && location.hash === originHash) {
          navigateGame(res.id);
        }
      } finally {
        forkingRef.current = false;
        if (mountedRef.current) setForkingSeq(null);
      }
    },
    [activeWorld?.id, canSubmit, encodedId, gameMeta?.title, gameMeta?.world, navigateGame, refreshStart, session, t, toast],
  );

  const handleChoose = useCallback(
    ({ call: method, input: value }: { call: string; input: Json }, choiceKey?: string, fromFocus = false) => {
      if (method !== "main@1/respond" || fromFocus) {
        if (choiceKey) setPendingChoiceKey(choiceKey);
        return session.call(method, value).finally(() => {
          if (choiceKey) setPendingChoiceKey((prev) => (prev === choiceKey ? null : prev));
        }).then(() => undefined);
      }
      const next = (value as { text: string }).text;
      const existing = session.getSnapshot().draft;
      if (existing.trim() && existing.trim() !== next.trim()) {
        setIdeaUndoDraft(existing);
      } else {
        setIdeaUndoDraft(null);
      }
      updateDraft(next);
      inputRef.current?.focus();
    },
    [session, updateDraft],
  );

  const handleFocusChoose = useCallback(
    (option: { call: string; input: Json }, choiceKey?: string) => handleChoose(option, choiceKey, true),
    [handleChoose],
  );

  const handleSubmit = useCallback(
    (e?: React.FormEvent) => {
      e?.preventDefault();
      const text = session.getSnapshot().draft.trim();
      if (!text || !canSubmit) return;
      setIdeaUndoDraft(null);
      void session.stopAuto(false);
      if (snap.editing) {
        void session.rewrite(snap.editing.parent, text);
      } else {
        void session.call("main@1/respond", { text });
      }
    },
    [canSubmit, session, snap.editing],
  );

  /* The ideas popover owns its own number shortcuts. Other overlays block game shortcuts. */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.isComposing || event.keyCode === 229) return;
      const activeEl = document.activeElement;
      if (openOverlays > 0 && !(openOverlays === 1 && stageIdeas && focusRef.current?.contains(activeEl))) return;
      if (event.key === "Escape" && snap.editing) {
        event.preventDefault();
        cancelEdit();
        return;
      }
      if (!/^[1-9]$/.test(event.key) || !canSubmit || snap.editing) return;
      if (
        activeEl?.matches("input, textarea, select, [contenteditable]") ||
        activeEl?.closest("[data-slot='form-block'], [data-slot='point-buy'], [role='combobox'], [role='listbox']")
      ) {
        return;
      }
      if (!needsChoice && session.getSnapshot().draft.trim().length > 0) return;
      const index = Number(event.key) - 1;
      if (stageIdeas) {
        const option = prompts.flatMap(({ block }) => block.type === "choices" ? block.options : [])[index];
        if (option) {
          event.preventDefault();
          void handleChoose(option);
        }
        return;
      }
      // Spatial nodes and their fallback row need not follow option order.
      const target = focusRef.current?.querySelector<HTMLButtonElement>(`[data-choice-number="${event.key}"]`);
      if (target && !target.disabled) {
        event.preventDefault();
        target.click();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [canSubmit, cancelEdit, handleChoose, needsChoice, openOverlays, prompts, session, snap.editing, stageIdeas]);

  /* CommandPalette bridge: handle game actions via `covel:game-command` without cross-feature prop drilling. */
  useEffect(() => {
    const onCommand = (event: Event) => {
      const action = (event as CustomEvent<{ action?: string }>).detail?.action;
      if (action === "undo" && canUndo) (void session.stopAuto(false), void session.call("kernel@1/undo", null));
      else if (action === "toggle-view" && snap.hasScene) setViewMode(inStage ? "read" : "stage");
      else if (action === "immersive" && snap.hasScene) {
        if (!inStage) setViewMode("stage");
        setImmersive((prev) => (inStage ? !prev : true));
        setMobileSideOpen(false);
      } else if (action === "mute") sound.setSoundEnabled(!sound.enabled);
      else if (action === "history" && !isStudio && snap.views?.canSearchHistory) setHistoryOpen(true);
    };
    window.addEventListener("covel:game-command", onCommand);
    return () => window.removeEventListener("covel:game-command", onCommand);
  }, [canUndo, inStage, isStudio, session, setViewMode, snap.hasScene, snap.views?.canSearchHistory, sound]);

  const runStudioOp = useCallback(async (opKind: "save" | "reload" | "play", fn: (originEncoded: string, isCurrent: () => boolean) => Promise<void>) => {
    if (!isStudio || studioAction) return;
    const originEncoded = encodedId, op = ++studioOpRef.current;
    const isCurrent = () => mountedRef.current && activeEncodedRef.current === originEncoded && studioOpRef.current === op;
    setStudioAction(opKind);
    try { await fn(originEncoded, isCurrent); }
    finally { if (isCurrent()) setStudioAction(null); }
  }, [encodedId, isStudio, studioAction]);

  const handleSaveStudio = useCallback(() => runStudioOp("save", async (originEncoded, isCurrent) => {
    const res = await postApi<{ ok: true; id: string; kind: "world" | "theme" | "plugin"; title: string; needsConsent?: boolean; reloadFailed?: boolean; reloadError?: string }>(
      withLanguage(`/studio/${originEncoded}/save`, language),
      { expectedSeen: snap.seen },
    );
    if (!isCurrent()) return;
    if ("ok" in res && res.ok) {
      const savedKind = res.kind ?? studioMeta?.kind ?? "world";
      if (res.reloadFailed) {
        setStudioSavedBanner({ kind: savedKind, id: res.id, savedSeen: snap.seen, reloadError: res.reloadError ?? "" });
        toast({ title: t("studio_saved_reload_failed"), description: res.reloadError || res.id, variant: "warning", durationMs: 7000 });
        return;
      }
      await refreshStart();
      if (!isCurrent()) return;
      if (savedKind === "plugin" || res.needsConsent) {
        setStudioSavedBanner({ kind: "plugin", id: res.id, savedSeen: snap.seen });
        toast({ title: t("studio_saved_plugin"), description: res.id, variant: "success" });
      } else if (savedKind === "theme") {
        setStudioSavedBanner({ kind: "theme", id: res.id, savedSeen: snap.seen });
        toast({ title: t("studio_saved_theme"), description: res.id, variant: "success" });
      } else {
        setStudioSavedBanner({ kind: "world", id: res.id, savedSeen: snap.seen });
        toast({ title: t("studio_saved"), description: res.id, variant: "success" });
      }
    } else {
      const err = "error" in res ? res.error : { code: "invalid_input", message: "" };
      toast({ title: t(err.code), description: err.message, variant: "destructive" });
    }
  }), [language, refreshStart, runStudioOp, snap.seen, studioMeta?.kind, t, toast]);

  const handlePlaySavedWorld = useCallback(async (worldId: string) => {
    if (!isStudio || studioAction) return;
    const originEncoded = encodedId;
    if (studioWorkbenchDraftRef.current?.dirty) {
      const discard = await confirm({
        title: t("unsaved_changes"),
        description: t("editor_discard_title"),
        confirmLabel: t("discard_changes"),
        cancelLabel: t("keep_editing"),
        variant: "destructive",
      });
      if (!discard || !mountedRef.current || activeEncodedRef.current !== originEncoded) return;
    }
    await runStudioOp("play", async (_originEncoded, isCurrent) => {
      const res = await postApi<{ id: string }>(withLanguage("/games", language), { world: worldId, language });
      if (!isCurrent()) return;
      if ("id" in res && typeof res.id === "string") {
        await refreshStart();
        if (!isCurrent()) return;
        navigateGame(res.id);
      } else {
        const err = "error" in res ? res.error : { code: "unavailable", message: "" };
        toast({ title: t(err.code), description: err.message, variant: "destructive" });
      }
    });
  }, [confirm, encodedId, isStudio, language, navigateGame, refreshStart, runStudioOp, studioAction, t, toast]);

  const handleRetryStudioReload = useCallback(() => runStudioOp("reload", async (originEncoded, isCurrent) => {
    const res = await postApi<{ ok: true }>(withLanguage(`/studio/${originEncoded}/reload`, language), null);
    if (!isCurrent()) return;
    if ("ok" in res && res.ok) {
      await refreshStart();
      if (!isCurrent()) return;
      setStudioSavedBanner((prev) => (prev ? { kind: prev.kind, id: prev.id, savedSeen: prev.savedSeen } : null));
      toast({ title: t("studio_saved"), variant: "success" });
    } else {
      const err = "error" in res ? res.error : { code: "unavailable", message: "" };
      toast({ title: t(err.code), description: err.message, variant: "destructive" });
    }
  }), [language, refreshStart, runStudioOp, t, toast]);

  const loadingLabel = t("asset_loading");
  const failedLabel = t("asset_failed");
  const titleText = isStudio
    ? (studioMeta?.title ?? t("studio_title"))
    : (activeWorld?.title || gameMeta?.title || gameId);

  let nextChoice = 1;
  const promptArea = !snap.editing && prompts.length > 0 ? (
    <div ref={focusRef} data-slot={needsChoice ? "focus-area" : "ideas-bar"} className={cn(
      "focus min-h-0 scroll-py-1 space-y-2.5 overflow-y-auto overscroll-contain",
      "pointer-coarse:[&_button]:min-h-11 pointer-coarse:[&_button]:min-w-11 pointer-coarse:[&_input]:text-base pointer-coarse:[&_textarea]:text-base",
      !needsChoice && "ideas",
    )}>
      {!needsChoice ? (
        <p className="ideas-intro flex items-center gap-1.5 text-xs text-muted-foreground">
          <Sparkles className="size-3.5 shrink-0 text-primary/80" aria-hidden="true" />
          <span>{t(isStudio ? "studio_ideas_intro" : hasIdeaForm ? "ideas_form_intro" : "ideas_intro")}</span>
        </p>
      ) : null}
      {prompts.map(({ block, plugin }, i) => {
        const firstChoice = nextChoice;
        if (block.type === "choices") nextChoice += block.options.length;
        return (
          <BlockView key={promptKeys[i]!} block={block} plugin={plugin} trends={snap.trends} disabled={!canSubmit}
            firstChoice={firstChoice} showKeyCaps={needsChoice} pendingChoiceKey={pendingChoiceKey}
            onChoose={needsChoice ? handleFocusChoose : handleChoose} loadingLabel={loadingLabel} failedLabel={failedLabel} />
        );
      })}
    </div>
  ) : null;

  if (snap.removed) {
    return (
      <NotFoundView
        title={snap.removedWasOpen ? t("removed") : t("not_found_title")}
        description={snap.removedWasOpen ? "" : t("not_found_body")}
        path={isStudio ? `#/studio/${gameId}` : `#/${gameId}`}
        onReturnHome={navigateHome}
      />
    );
  }

  return (
    <div
      aria-busy={busy}
      data-immersive={stageImmersive ? "true" : undefined}
      className={cn(
        "game anim-view-swap flex min-h-0 flex-1 flex-col",
        inStage && "in-stage",
        !desktopSideOpen && "panel-closed",
      )}
    >
      {/* Top Bar */}
      <header
        data-slot="topbar"
        className={cn(
          "topbar sticky top-0 z-[var(--z-sticky)] flex items-center justify-between gap-2 border-b border-border bg-[var(--header-bg)]/88 px-3 py-2 backdrop-blur-md sm:px-4",
          inStage && "short-landscape:py-1",
          stageImmersive && "hidden",
        )}
      >
        <div className="flex min-w-0 items-center gap-2">
          <Button variant="ghost" size="sm" onClick={navigateHome} className="back-link shrink-0 px-2">
            <ArrowLeft className="rtl:rotate-180" aria-hidden="true" />
            <span className="sr-only sm:not-sr-only">{t("worlds")}</span>
          </Button>
          {!isStudio && activeWorld?.cover ? (
            <img
              src={`/worlds/${activeWorld.cover}`}
              alt=""
              className="session-thumb hidden size-6 shrink-0 rounded-sm border border-border object-cover sm:block"
            />
          ) : null}
          <h1 className="truncate text-sm font-semibold text-foreground">{titleText}</h1>
          {isStudio ? (
            <StatusBadge tone="active" className="hidden sm:inline-flex">{t("studio_title")}</StatusBadge>
          ) : snap.turnCount > 0 ? (
            <StatusBadge tone={busy ? "active" : "idle"} className="turn-badge covel-tabular hidden shrink-0 whitespace-nowrap md:inline-flex">
              {t("turn", { count: snap.turnCount })}
            </StatusBadge>
          ) : null}
        </div>

        <div className="topbar-actions flex shrink-0 items-center gap-1 sm:gap-1.5">
          {isStudio ? (
            <Button variant="primary" size="xs" disabled={!canSubmit || studioAction !== null} loading={studioAction === "save"} onClick={() => void handleSaveStudio()}>
              <Save aria-hidden="true" />
              {t("studio_save")}
            </Button>
          ) : null}
          {!isStudio && snap.hasScene ? (
            <div
              role="group"
              data-slot="segmented-control"
              data-size="sm"
              aria-label={t("view_stage")}
              onKeyDown={(event) => {
                if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                event.preventDefault();
                setViewMode(inStage ? "read" : "stage");
              }}
              className="view-toggle inline-flex min-w-0 items-center gap-0.5 rounded-md border border-border bg-secondary/75 p-0.5"
            >
              {([
                ["read", !inStage, BookOpen, "view_read"],
                ["stage", inStage, Sparkles, "view_stage"],
              ] as const).map(([modeKey, active, Icon, labelKey]) => (
                <button
                  key={modeKey}
                  type="button"
                  data-slot="segmented-control-item"
                  data-state={active ? "active" : "inactive"}
                  aria-pressed={active}
                  aria-label={t(labelKey)}
                  title={t(labelKey)}
                  onClick={() => setViewMode(modeKey)}
                  className={cn(
                    "inline-flex h-7 cursor-pointer select-none items-center gap-1.5 rounded-[var(--radius-inner)] px-2 text-xs font-medium transition-[background-color,color,box-shadow] duration-[var(--dur-fast)] ease-[var(--ease-out)]",
                    active ? "bg-popover text-foreground shadow-[var(--shadow-sm)]" : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <Icon className="size-3.5" aria-hidden="true" />
                  <span className="hidden sm:inline">{t(labelKey)}</span>
                </button>
              ))}
            </div>
          ) : null}

          {!isStudio && snap.views?.canSearchHistory ? (
            <IconButton variant={historyOpen ? "secondary" : "ghost"} size="icon-sm" data-slot="history-trigger" aria-label={t("history_title")} onClick={() => setHistoryOpen(true)}>
              <Search aria-hidden="true" />
            </IconButton>
          ) : null}

          {!isStudio ? (
          <div className="inline-flex items-center gap-1 rounded-md px-0.5 sm:border-s sm:border-border/70 sm:ps-1.5">
            <IconButton variant={sound.enabled ? "ghost" : "secondary"} size="icon-sm" data-slot="sound-toggle" aria-label={t(sound.enabled ? "sound_mute" : "sound_unmute")} aria-pressed={!sound.enabled} onClick={() => { if (!sound.enabled && sound.volume <= 0) sound.setSoundVolume(0.6); sound.setSoundEnabled(!sound.enabled); }}>
              {sound.enabled ? <Volume2 aria-hidden="true" /> : <VolumeX aria-hidden="true" />}
            </IconButton>
            <input
              type="range" min={0} max={100} step={5}
              value={sound.enabled ? Math.round(sound.volume * 100) : 0}
              aria-label={t("sound_volume")}
              title={`${t("sound_volume")}: ${sound.enabled ? Math.round(sound.volume * 100) : 0}%`}
              onChange={(e) => onVolumeChange(Number(e.target.value))}
              className={cn("hidden h-1 w-16 cursor-pointer accent-primary sm:block", !sound.enabled && "opacity-45")}
            />
            <Popover.Root modal open={musicOpen} onOpenChange={setMusicOpen}>
              <Popover.Trigger asChild>
                <IconButton variant={musicOpen ? "secondary" : "ghost"} size="icon-sm" aria-label={t("music_tracks")}>
                  <Music2 aria-hidden="true" />
                </IconButton>
              </Popover.Trigger>
              <Popover.Portal>
                <Popover.Content align="end" sideOffset={6} aria-label={t("music_tracks")} className="covel-popover z-[var(--z-popover)] w-56 overflow-hidden rounded-md bg-popover p-1 text-popover-foreground shadow-[var(--shadow-md)]">
                  <OverlayTracker />
                  <div className="flex items-center gap-2 px-2 py-1.5 sm:hidden">
                    <span className="text-xs text-muted-foreground">{t("sound_volume")}</span>
                    <input type="range" min={0} max={100} step={5} value={sound.enabled ? Math.round(sound.volume * 100) : 0} aria-label={t("sound_volume")} onChange={(e) => onVolumeChange(Number(e.target.value))} className="h-1 flex-1 cursor-pointer accent-primary" />
                  </div>
                  {musicMenu && musicMenu.tracks.length > 0 ? (() => {
                    const cls = "flex w-full cursor-pointer select-none items-center gap-2 rounded-[var(--radius-inner)] px-2.5 py-1.5 text-start text-xs hover:bg-accent focus-visible:bg-accent disabled:pointer-events-none disabled:opacity-50";
                    return (
                      <div role="menu" aria-label={t("music_tracks")} onKeyDown={(e) => {
                        if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
                        const items = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')];
                        if (!items.length) return;
                        e.preventDefault();
                        const i = items.indexOf(document.activeElement as HTMLButtonElement);
                        const next = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 : e.key === "ArrowDown" ? (i + 1) % items.length : (i - 1 + items.length) % items.length;
                        items[next]?.focus();
                      }}>
                        <button type="button" role="menuitem" disabled={!canSubmit} onClick={() => runMusic("music@1/auto", null)} className={cls}><Check className={cn("size-3.5 shrink-0", musicMenu.mode !== "auto" && "opacity-0")} aria-hidden="true" /><span>{t("music_auto")}</span></button>
                        <button type="button" role="menuitem" disabled={!canSubmit} onClick={() => runMusic("music@1/silence", null)} className={cls}><Check className={cn("size-3.5 shrink-0", musicMenu.mode !== "muted" && "opacity-0")} aria-hidden="true" /><span>{t("music_silence")}</span></button>
                        <div className="-mx-1 my-1 h-px bg-border" />
                        {musicMenu.tracks.map((tr) => (
                          <button key={tr.id} type="button" role="menuitem" disabled={!canSubmit} onClick={() => runMusic("music@1/play", { track: tr.id }, true)} className={cls}><Check className={cn("size-3.5 shrink-0", !(musicMenu.mode !== "muted" && musicMenu.track === tr.id) && "opacity-0")} aria-hidden="true" /><span className="truncate">{tr.title || tr.id}</span></button>
                        ))}
                      </div>
                    );
                  })() : (
                    <div className="px-2.5 py-1.5 text-xs text-muted-foreground">{t("music_none")}</div>
                  )}
                </Popover.Content>
              </Popover.Portal>
            </Popover.Root>
          </div>
          ) : null}

          {!isStudio ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <IconButton variant="ghost" size="icon-sm" aria-label={t("more")}>
                <MoreVertical aria-hidden="true" />
              </IconButton>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem
                disabled={!canUndo}
                onSelect={() => {
                  void session.stopAuto(false);
                  void session.call("kernel@1/undo", null);
                }}
              >
                <RotateCcw aria-hidden="true" />
                {t("undo")}
              </DropdownMenuItem>
              <DropdownMenuItem
                data-slot="fork-save-item"
                disabled={!canSubmit || forkingSeq !== null || snap.seen <= 0}
                onSelect={() => {
                  void handleFork(snap.steps.at(-1)?.seq);
                }}
              >
                <GitBranch aria-hidden="true" />
                {t("fork_save")}
              </DropdownMenuItem>
              <DropdownMenuItem
                onSelect={() => {
                  void handleDownloadSave();
                }}
              >
                <Download aria-hidden="true" />
                {t("download")}
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={snap.steps.length === 0}
                onSelect={() => {
                  downloadBlob(new Blob([formatStoryMarkdown(titleText, snap.steps)], { type: "text/markdown;charset=utf-8" }), markdownFilename(titleText, gameId));
                  toast({ title: t("export_markdown_done"), variant: "success" });
                }}
              >
                <FileText aria-hidden="true" />
                {t("export_markdown")}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                destructive
                onSelect={() => {
                  removingRef.current = true;
                  void deleteGame(gameId).finally(() => {
                    removingRef.current = false;
                  });
                }}
              >
                <Trash2 aria-hidden="true" />
                {t("delete")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          ) : null}

          <IconButton
            variant={(isDesktop ? desktopSideOpen : mobileSideOpen) ? "secondary" : "ghost"}
            size="icon-sm"
            aria-label={t("toggle_panel")}
            aria-expanded={isDesktop ? desktopSideOpen : mobileSideOpen}
            onClick={toggleSidePanel}
            className="panel-toggle"
          >
            <PanelRight aria-hidden="true" />
          </IconButton>
        </div>
      </header>

      {/* Main Split Workspace: Reading/Stage Column + Resizable Collapsible Side Panel */}
      <div data-slot="game-layout" className="flex min-h-0 flex-1 overflow-hidden">
        <div className="game-reading-stage flex min-h-0 min-w-0 flex-1 overflow-hidden">
          <section
            data-slot="reading-column"
            className="reading @container-size/reading flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
          >
            {inStage ? (
              <div className={cn("flex min-h-0 w-full flex-1 flex-col", stageImmersive ? "p-0" : "p-2 sm:p-3.5 short-landscape:p-0")}>
                <ErrorBoundary
                  resetKey={`stage:${encodedId}`}
                  title={t("error_boundary_title")}
                  description={t("unavailable")}
                  detailsLabel={t("developer")}
                  resetLabel={t("error_boundary_reset")}
                >
                  <StageView
                    key={gameId}
                    gameId={gameId}
                    world={activeWorld}
                    scene={snap.views?.scene ?? []}
                    steps={snap.steps}
                    preview={snap.preview}
                    screenGen={snap.screenGen}
                    busy={busy}
                    statusKey={statusKey}
                    prompting={needsChoice || hasIdeaForm}
                    immersive={stageImmersive}
                    onRewind={canSubmit ? rewindTo : undefined}
                    onToggleImmersive={() => { setImmersive((v) => !v); setMobileSideOpen(false); }}
                  />
                </ErrorBoundary>
              </div>
            ) : null}

            {/* Keep StoryView mounted while in Stage so session illustrations & active TTS survive Read <-> Stage toggles. */}
            <div className={cn("flex min-h-0 flex-1 flex-col", inStage && "hidden")}>
              <ErrorBoundary
                resetKey={`story:${encodedId}`}
                title={t("error_boundary_title")}
                description={t("unavailable")}
                detailsLabel={t("developer")}
                resetLabel={t("error_boundary_reset")}
              >
                <StoryView
                  key={gameId}
                  gameId={gameId}
                  active={!inStage}
                  isStudio={isStudio}
                  steps={snap.steps}
                  screenGen={snap.screenGen}
                  pendingSaid={snap.pendingSaid}
                  preview={snap.preview}
                  reasoning={snap.reasoning}
                  turnReasoning={snap.turnReasoning}
                  generatingAlts={snap.generatingAlts}
                  autoCompareSeq={snap.autoCompareSeq}
                  busy={busy || Boolean(snap.pendingSaid)}
                  statusKey={statusKey}
                  canAct={canSubmit}
                  editingSeq={snap.editing?.seq}
                  forkingSeq={forkingSeq}
                  cast={snap.cast}
                  scene={snap.views?.scene ?? []}
                  status={snap.views?.status ?? []}
                  sideOpen={desktopSideOpen}
                  onEdit={enterEdit}
                  onRewind={rewindTo}
                  onFork={(step) => void handleFork(step)}
                  onGenerateAlternatives={session.generateAlternatives}
                  onChoose={handleChoose}
                  onSwitchVersion={(target) => {
                    void session.stopAuto(false);
                    void session.call("kernel@1/goto", { step: target });
                  }}
                />
              </ErrorBoundary>
            </div>

            {/* Keep some scene context while long prompts scroll above the composer. */}
            <div data-slot="composer-dock" className="composer-dock flex min-h-0 max-h-[calc(100%-min(25%,7rem))] flex-col border-t border-border/80 bg-[var(--header-bg)]/88 backdrop-blur-md">
              <div className="mx-auto flex min-h-0 w-full max-w-[var(--measure)] flex-col gap-2 px-3.5 py-2 sm:gap-2.5 sm:px-6 sm:py-3 compact-dock:py-1 compact-dock:gap-1.5 compact-dock:has-[>div>p:only-child]:flex-row">
                <div className="flex min-h-0 flex-col gap-[inherit] overflow-y-auto empty:hidden [overflow-anchor:none] compact-dock:has-[>p:only-child]:max-w-2/5 compact-dock:has-[>p:only-child]:self-center">
                  {isStudio && studioSavedBanner && (studioSavedBanner.reloadError !== undefined || studioSavedBanner.kind !== "world" || studioSavedBanner.savedSeen === undefined || studioSavedBanner.savedSeen === snap.seen) ? (
                    <Alert
                      variant={studioSavedBanner.reloadError !== undefined ? "warning" : "info"}
                      action={
                        studioSavedBanner.reloadError !== undefined ? (
                          <Button variant="secondary" size="xs" disabled={studioAction !== null} loading={studioAction === "reload"} onClick={() => void handleRetryStudioReload()}>
                            <RotateCcw aria-hidden="true" />
                            {t("studio_retry_reload")}
                          </Button>
                        ) : studioSavedBanner.kind === "world" ? (
                          <Button variant="primary" size="xs" disabled={studioAction !== null} loading={studioAction === "play"} onClick={() => void handlePlaySavedWorld(studioSavedBanner.id)}>
                            <Play aria-hidden="true" />
                            {t("studio_play_world")}
                          </Button>
                        ) : (
                          <Button
                            variant="primary"
                            size="xs"
                            onClick={() => openSettings(studioSavedBanner.kind === "plugin" ? "permissions" : "appearance")}
                          >
                            {t(studioSavedBanner.kind === "plugin" ? "permissions" : "appearance")}
                          </Button>
                        )
                      }
                    >
                      {studioSavedBanner.reloadError !== undefined
                        ? `${t("studio_saved_reload_failed")}${studioSavedBanner.reloadError ? ` (${studioSavedBanner.reloadError})` : ""}`
                        : t(
                          studioSavedBanner.kind === "plugin"
                            ? "studio_saved_plugin_consent"
                            : studioSavedBanner.kind === "theme"
                              ? "studio_saved_theme_hint"
                              : "studio_saved_world_hint",
                        )}
                    </Alert>
                  ) : null}

                  {snap.notice ? (
                    <SessionNoticeAlert
                      notice={snap.notice}
                      canConfigureModels={!info?.publicMode || (info.publicModels?.allowed.length ?? 0) > 0}
                      onOpenSettings={openSettings}
                      onResumeIdle={() => void session.resumeIdle()}
                      t={t}
                    />
                  ) : null}

                  {snap.saveIssue ? (
                    <Alert
                      variant="warning"
                      action={
                        snap.saveIssue === "conflict" ? (
                          <Button variant="secondary" size="xs" onClick={() => void session.retrySaveConflict()}>{t("retry")}</Button>
                        ) : (
                          <Button variant="secondary" size="xs" onClick={() => void handleDownloadSave()}><Download aria-hidden="true" />{t("download")}</Button>
                        )
                      }
                    >
                      {t(saveIssueKey(snap.saveIssue))}
                    </Alert>
                  ) : null}

                  {stageIdeas ? null : promptArea}

                  {ideaUndoDraft !== null && !snap.editing ? (
                    <div data-slot="draft-undo-bar" className="flex items-center justify-between gap-2 rounded-md border border-border bg-secondary/60 px-3 py-1 text-xs text-muted-foreground">
                      <span className="truncate">{ideaUndoDraft}</span>
                      <div className="flex shrink-0 items-center gap-1">
                        <Button variant="ghost" size="xs" onClick={() => { updateDraft(ideaUndoDraft); setIdeaUndoDraft(null); inputRef.current?.focus(); }}>
                          <RotateCcw aria-hidden="true" />
                          {t("undo")}
                        </Button>
                        <IconButton variant="ghost" size="icon-sm" aria-label={t("close")} onClick={() => setIdeaUndoDraft(null)}>
                          <X aria-hidden="true" />
                        </IconButton>
                      </div>
                    </div>
                  ) : null}

                  {snap.editing ? (
                    <div data-slot="editing-banner" className="editing flex flex-wrap items-center justify-between gap-2 rounded-md border border-primary/40 bg-primary/10 px-3 py-1.5 text-xs text-foreground compact-dock:py-1">
                      <span>{t("editing")}</span>
                      <div className="flex shrink-0 items-center gap-1">
                        <Button variant="secondary" size="xs" disabled={!canSubmit} onClick={() => rewindTo(snap.editing!.parent)} className="editing-rewind">
                          <RotateCcw aria-hidden="true" />
                          {t("rewind_here")}
                        </Button>
                        <Button variant="ghost" size="xs" disabled={!canSubmit} onClick={cancelEdit}>
                          <X aria-hidden="true" />
                          {t("cancel")}
                        </Button>
                      </div>
                    </div>
                  ) : null}

                  {showAutoBar ? (
                    <div className="auto-bar flex flex-wrap items-center gap-2 rounded-md border border-border bg-secondary/50 px-3 py-2 compact-dock:py-1">
                      <Button variant="secondary" size="xs" disabled={!canSubmit || autoRunning} onClick={() => snap.repeatAction && void session.call(snap.repeatAction.call, snap.repeatAction.input)}>
                        <Play aria-hidden="true" />
                        {snap.repeatAction?.label || t("continue")}
                      </Button>
                      <Input
                        type="number" min={1} max={20} value={autoTurns} disabled={!canSubmit || autoRunning} aria-label={t("auto_limit")}
                        onChange={(e) => setAutoTurns(Math.min(20, Math.max(1, Math.trunc(Number(e.target.value) || 1))))}
                        className="covel-tabular h-7 w-16 px-2 text-center text-xs"
                      />
                      {!autoRunning ? (
                        <Button variant="primary" size="xs" disabled={!canSubmit} onClick={() => session.startAuto(autoTurns)}>{t("auto_start")}</Button>
                      ) : (
                        <StatusBadge tone="active" className="auto-status covel-tabular">{t("auto_progress", { count: snap.autoLeft })}</StatusBadge>
                      )}
                      {autoRunning || busy ? (
                        <Button variant="destructive" size="xs" loading={stopping} onClick={handleStop}>{!stopping ? <Square aria-hidden="true" /> : null}{t("stop")}</Button>
                      ) : null}
                    </div>
                  ) : null}

                  {!isStudio && info && !info.hasModel && !snap.notice && !snap.editing && !needsChoice && !hasIdeaForm && snap.turnCount > 0 ? (
                    <p role="status" className="text-xs leading-relaxed text-muted-foreground compact-dock:leading-4">
                      {t(snap.steps.some((step) => step.said) ? "demo_action" : "demo_opening")}
                    </p>
                  ) : null}
                </div>
                {!composerHidden ? (
                  <form
                    data-slot="composer"
                    onSubmit={handleSubmit}
                    className="composer-form @container/composer flex items-end compact-dock:min-w-0 compact-dock:grow gap-2 rounded-[var(--radius)] border border-input bg-[var(--input-bg)] px-2.5 py-1.5 shadow-[var(--shadow-sm)] transition-[border-color,box-shadow] duration-[var(--dur-fast)] focus-within:border-primary focus-within:ring-2 focus-within:ring-ring/25"
                  >
                    {stageIdeas && promptArea ? (
                      <Popover.Root>
                        <Popover.Trigger asChild>
                          <Button variant="ghost" size="sm" aria-label={t("stage_ideas")} title={t("stage_ideas")} className="shrink-0 px-2 text-primary pointer-coarse:-my-1.5 pointer-coarse:h-11 pointer-coarse:min-w-11">
                            <Lightbulb aria-hidden="true" />
                            <span className="hidden @sm/composer:inline">{t("stage_ideas")}</span>
                          </Button>
                        </Popover.Trigger>
                        <Popover.Portal>
                          <Popover.Content side="top" align="start" sideOffset={10} collisionPadding={12} aria-label={t("stage_ideas")} onCloseAutoFocus={guardCloseAutoFocus}
                            className="covel-popover z-[var(--z-popover)] flex max-h-[min(60dvh,var(--radix-popover-content-available-height))] w-[min(28rem,90vw)] flex-col rounded-md bg-popover p-3 text-popover-foreground shadow-[var(--shadow-md)]">
                            <OverlayTracker />
                            {promptArea}
                          </Popover.Content>
                        </Popover.Portal>
                      </Popover.Root>
                    ) : null}
                    <Textarea
                      ref={inputRef}
                      data-slot="composer-input"
                      autoGrow
                      rows={1}
                      value={snap.views || snap.editing ? draft : ""}
                      readOnly={!snap.views || (busy && Boolean(snap.editing))}
                      placeholder={composerPrompt}
                      aria-label={composerPrompt}
                      onChange={(e) => {
                        if (ideaUndoDraft !== null) setIdeaUndoDraft(null);
                        updateDraft(e.target.value);
                      }}
                      onKeyDown={(event) => {
                        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                        if (event.key === "Escape" && snap.editing) {
                          event.preventDefault();
                          cancelEdit();
                          return;
                        }
                        if (event.key === "Enter" && !event.shiftKey) {
                          event.preventDefault();
                          handleSubmit();
                        }
                      }}
                      className={cn(
                        "min-h-8 flex-1 resize-none border-0 bg-transparent px-1 py-1.5 shadow-none focus-visible:outline-none focus-visible:ring-0",
                        inStage ? "max-h-[clamp(2rem,calc(100cqh-28rem),11rem)]" : "max-h-[clamp(2rem,calc(50cqh-3rem),11rem)]",
                      )}
                    />
                    {info?.hasTranscribe && typeof MediaRecorder !== "undefined" && !busy ? (
                      <IconButton
                        type="button"
                        variant={voiceState === "recording" ? "destructive" : "ghost"}
                        size="icon-sm"
                        disabled={voiceState === "transcribing" || voiceState === "requesting"}
                        aria-pressed={voiceState === "recording"}
                        aria-label={t(voiceState === "recording" ? "voice_input_stop" : voiceState === "transcribing" || voiceState === "requesting" ? "voice_transcribing" : "voice_input")}
                        onClick={() => void toggleVoiceInput()}
                        className={cn("voice-input-btn mb-0.5 shrink-0", voiceState === "recording" && "animate-pulse")}
                      >
                        {voiceState === "transcribing" || voiceState === "requesting" ? <Loader2 className="animate-spin" aria-hidden="true" /> : voiceState === "recording" ? <Square aria-hidden="true" /> : <Mic aria-hidden="true" />}
                      </IconButton>
                    ) : null}
                    {busy && !showAutoBar ? (
                      <div className="mb-0.5 flex shrink-0 items-center gap-2">
                        <span role="status" aria-live="polite" className="hidden items-center gap-1.5 text-xs text-muted-foreground sm:inline-flex">
                          <Loader2 className="size-3.5 animate-spin text-primary" aria-hidden="true" />
                          <span>{t(statusKey)}</span>
                        </span>
                        <Button variant="destructive" size="sm" loading={stopping} onClick={handleStop} className="stop shrink-0">
                          {!stopping ? <Square aria-hidden="true" /> : null}
                          {t("stop")}
                        </Button>
                      </div>
                    ) : (
                      <Button
                        type="submit"
                        data-slot="composer-send"
                        variant="primary"
                        size="sm"
                        disabled={!canSubmit || !draft.trim()}
                        className="mb-0.5 shrink-0 px-3.5"
                      >
                        <Send aria-hidden="true" />
                        {t("send")}
                      </Button>
                    )}
                  </form>
                ) : busy && !showAutoBar ? (
                  <div className="flex justify-end">
                    <Button variant="destructive" size="sm" loading={stopping} onClick={handleStop} className="stop">
                      {!stopping ? <Square aria-hidden="true" /> : null}
                      {t("stop")}
                    </Button>
                  </div>
                ) : null}
              </div>
            </div>
          </section>
        </div>

        <ErrorBoundary
          resetKey={`side:${encodedId}`}
          title={t("error_boundary_title")}
          description={t("unavailable")}
          detailsLabel={t("developer")}
          resetLabel={t("error_boundary_reset")}
        >
          <SidePanel
            key={gameId}
            world={activeWorld}
            studioKind={isStudio ? (studioMeta?.kind ?? "world") : undefined}
            workbenchDraftRef={isStudio ? studioWorkbenchDraftRef : undefined}
            relationsPlugin={snap.views?.relationsPlugin}
            encodedId={encodedId}
            seen={snap.seen}
            status={snap.views?.status ?? []}
            panel={snap.views?.panel ?? []}
            trends={snap.trends}
            busy={!canSubmit}
            pendingChoiceKey={pendingChoiceKey}
            desktopOpen={isDesktop && desktopSideOpen && !stageImmersive}
            mobileOpen={mobileSideOpen && !stageImmersive}
            onMobileOpenChange={setMobileSideOpen}
            onChoose={handleChoose}
            callDirect={session.callDirect}
          />
        </ErrorBoundary>
      </div>
      <MediaLightboxHost />
      {!isStudio && snap.views?.canSearchHistory ? (
        <HistoryDialog
          open={historyOpen}
          onOpenChange={setHistoryOpen}
          encodedId={encodedId}
          seen={snap.seen}
          callDirect={session.callDirect}
          t={t}
        />
      ) : null}
    </div>
  );
}
