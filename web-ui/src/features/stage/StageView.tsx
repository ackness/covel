import { ChevronLeft, ChevronRight, FastForward, History, Loader2, Maximize2, Minimize2, Pause, Play, RotateCcw, Square, Volume2 } from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { withLanguage, type ShownStep, type ViewBlock, type WorldInfo } from "@/api/client.ts";
import { AssetImage } from "@/components/AssetImage.tsx";
import { Button, type ButtonProps } from "@/components/ui/button.tsx";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog.tsx";
import { ScrollArea } from "@/components/ui/scroll-area.tsx";
import { useReadingPrefs } from "@/hooks/use-reading-prefs.ts";
import { castFromScene, parseDialogue, parseInline, parseSpeechLine, stageAutoDelayMs } from "@/lib/headless.ts";
import { playExclusiveSpeech, stopExclusiveSpeech } from "@/lib/sound.ts";
import { cn } from "@/lib/utils";
import { useApp } from "@/state/app.tsx";
import { renderInline } from "@/features/story/Prose.tsx";

type CardBlock = Extract<ViewBlock["block"], { type: "card" }>;

const norm = (name: string) => name.trim().replace(/\s+/g, " ").toLowerCase();
const textOf = (step: ShownStep, story: boolean) =>
  step.shows.flatMap((s) => s.story === story && s.block.type === "text" && s.block.text.trim() ? [s.block.text] : []);
const storyTextOf = (step: ShownStep) => textOf(step, true).join("\n\n");

function StageButton({ label, children, className, ...props }: ButtonProps & { label: string }) {
  return (
    <Button size="xs" title={label} aria-label={label} {...props} className={cn(
      "stage-btn border-[var(--stage-hud-border)] [background:var(--stage-hud-bg)] text-[var(--stage-hud-text)] [backdrop-filter:var(--stage-hud-blur)] hover:border-[var(--line-strong)] hover:opacity-95 pointer-coarse:min-h-11 pointer-coarse:min-w-11",
      props["aria-pressed"] && "border-transparent [background:var(--stage-speaker-bg)] text-[var(--stage-speaker-text)]",
      className,
    )}>
      {children}
      <span className="hidden @xl/hud:inline">{label}</span>
    </Button>
  );
}

export type StageViewProps = {
  gameId?: string;
  world: WorldInfo | undefined;
  scene: readonly ViewBlock[];
  steps: readonly ShownStep[];
  preview: string;
  screenGen: number;
  busy: boolean;
  statusKey: string;
  prompting?: boolean;
  immersive?: boolean;
  onRewind?: (parent: number) => void;
  onToggleImmersive?: () => void;
};

/**
 * Full-canvas visual-novel stage driven 100% by theme `--stage-*` CSS tokens and stable `data-slot` hooks:
 * widescreen backdrop, tall cast portraits anchored to the dialogue frame, line-by-line reader, auto-play, and history dialog.
 */
export function StageView({ gameId, world, scene, steps, preview, screenGen, busy, statusKey, prompting, immersive = false, onRewind, onToggleImmersive }: StageViewProps) {
  const { info, language, openOverlays, t } = useApp();
  const { prefs } = useReadingPrefs();
  const lineId = useId();

  const [historyOpen, setHistoryOpen] = useState(false);
  const [auto, setAuto] = useState(false);
  const [voiceOn, setVoiceOn] = useState(false);
  const [voiceLoading, setVoiceLoading] = useState(false);
  const [cursor, setCursor] = useState<{ key: string; index: number }>({ key: "", index: 0 });
  const historyEndRef = useRef<HTMLDivElement | null>(null);
  const readerRef = useRef<HTMLDivElement | null>(null);
  const lineRef = useRef<HTMLParagraphElement | null>(null);
  const [lineFocused, setLineFocused] = useState(false);
  const prevBtnRef = useRef<HTMLButtonElement | null>(null);
  const advanceControlFocusedRef = useRef(false);
  const speechCacheRef = useRef(new Map<string, string>());
  const speechInFlightRef = useRef(new Map<string, Promise<string | null>>());
  const speechTokenRef = useRef<symbol | undefined>(undefined);
  const speechAbortRef = useRef<AbortController | null>(null);
  const prefetchAbortRef = useRef<AbortController | null>(null);
  const modelsGenRef = useRef(0);
  const voiceAdvanceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const spokenSigRef = useRef<string | null>(null);
  const autoRef = useRef(auto);
  autoRef.current = auto;

  const sceneCards = useMemo(
    () => scene.filter((v): v is ViewBlock & { block: CardBlock } => v.block.type === "card").map((v) => v.block),
    [scene],
  );
  const cast = useMemo(() => castFromScene(scene), [scene]);
  const showPreview = Boolean(preview && prefs.streamText);
  const streaming = showPreview && statusKey !== "settling";

  const latest = useMemo(() => {
    if (showPreview) return { seq: -2, text: preview, updates: [] };
    for (let i = steps.length - 1; i >= 0; i--) {
      const step = steps[i]!, text = storyTextOf(step);
      if (text) return { seq: step.seq, text, updates: textOf(step, false) };
    }
    return { seq: -1, text: "", updates: [] };
  }, [showPreview, preview, steps]);

  const lines = useMemo(
    () => (latest.text ? parseDialogue(latest.text, cast, streaming) : []),
    [latest.text, cast, streaming],
  );

  /* Scope line index to `(screenGen, seq)` while preserving reading position smoothly when a live preview commits. */
  const turnKey = `${screenGen}:${latest.seq >= 0 ? latest.seq : "live"}`;
  const liveCursorRef = useRef<{ gen: number; index: number } | null>(null);
  const rawIndex = cursor.key === turnKey ? cursor.index : 0;
  const lineIndex = lines.length > 0 ? Math.min(rawIndex, lines.length - 1) : 0;
  const atStart = lineIndex <= 0;
  const atEnd = lines.length === 0 || lineIndex >= lines.length - 1;
  const current = lines[lineIndex];
  const promptOnly = prompting && !current && !busy;
  const currentText = current?.text ?? "";
  const parsedCurrent = useMemo(() => (currentText ? parseSpeechLine(currentText) : null), [currentText]);
  const lineSig = currentText ? `${screenGen}:${lineIndex}:${currentText}` : "";
  const nextSettledText = !showPreview || lineIndex + 1 < lines.length - 1 ? (lines[lineIndex + 1]?.text ?? "") : "";
  const atEndRef = useRef(atEnd);
  atEndRef.current = atEnd;
  const hasSpeech = Boolean(info?.hasSpeech);

  const clearVoiceAdvance = useCallback(() => {
    if (voiceAdvanceRef.current !== null) (clearTimeout(voiceAdvanceRef.current), voiceAdvanceRef.current = null);
  }, []);
  const stopStageSpeech = useCallback((cancelPrefetch = false) => {
    speechAbortRef.current?.abort(); speechAbortRef.current = null;
    if (cancelPrefetch) (prefetchAbortRef.current?.abort(), prefetchAbortRef.current = null);
    clearVoiceAdvance();
    if (speechTokenRef.current) (stopExclusiveSpeech(speechTokenRef.current), speechTokenRef.current = undefined);
    setVoiceLoading(false);
  }, [clearVoiceAdvance]);
  const fetchSpeechAsset = useCallback((rawLine: string, signal?: AbortSignal): Promise<string | null> => {
    const parsed = parseSpeechLine(rawLine), clean = parsed.speechText.trim().slice(0, 4000);
    if (!clean) return Promise.resolve(null);
    const gen = modelsGenRef.current, key = `${gen}:${language}:${parsed.emotion ?? ""}:${parsed.instructions ?? ""}:${clean}`;
    const hit = speechCacheRef.current.get(key);
    if (hit) return Promise.resolve(hit);
    const pending = speechInFlightRef.current.get(key);
    if (pending) return pending;
    const body = JSON.stringify({ text: clean, ...(parsed.emotion && { emotion: parsed.emotion }), ...(parsed.instructions && { instructions: parsed.instructions }), ...(gameId && { gameId }) });
    const job: Promise<string | null> = fetch(withLanguage("/speech", language), { method: "POST", headers: { "content-type": "application/json" }, body, ...(signal && { signal }) })
      .then(async (res) => {
        const data = (await res.json()) as { ok?: boolean; asset?: string };
        return res.ok && data.ok && data.asset && modelsGenRef.current === gen ? (speechCacheRef.current.set(key, data.asset), data.asset) : null;
      })
      .catch(() => null)
      .finally(() => { if (speechInFlightRef.current.get(key) === job) speechInFlightRef.current.delete(key); });
    speechInFlightRef.current.set(key, job);
    return job;
  }, [gameId, language]);
  useEffect(() => {
    const onModels = () => { modelsGenRef.current += 1; speechCacheRef.current.clear(); speechInFlightRef.current.clear(); spokenSigRef.current = null; stopStageSpeech(true); };
    window.addEventListener("covel:models", onModels);
    return () => { window.removeEventListener("covel:models", onModels); stopStageSpeech(true); speechCacheRef.current.clear(); };
  }, [stopStageSpeech]);
  useEffect(() => { if (!hasSpeech && voiceOn) (setVoiceOn(false), stopStageSpeech(true)); }, [hasSpeech, voiceOn, stopStageSpeech]);
  const prevTurnRef = useRef({ preview: showPreview, seq: latest.seq });
  useEffect(() => {
    const prev = prevTurnRef.current;
    if ((!prev.preview && showPreview) || (!prev.preview && !showPreview && prev.seq !== latest.seq)) spokenSigRef.current = null;
    prevTurnRef.current = { preview: showPreview, seq: latest.seq };
    if (showPreview) liveCursorRef.current = { gen: screenGen, index: lineIndex };
    else if (liveCursorRef.current?.gen === screenGen && latest.seq >= 0) {
      const carry = Math.min(liveCursorRef.current.index, Math.max(0, lines.length - 1));
      liveCursorRef.current = null;
      if (carry > 0) setCursor({ key: turnKey, index: carry });
    } else if (liveCursorRef.current && liveCursorRef.current.gen !== screenGen) liveCursorRef.current = null;
  }, [showPreview, screenGen, lineIndex, latest.seq, lines.length, turnKey]);
  const prevGenRef = useRef(screenGen);
  useEffect(() => {
    if (prevGenRef.current === screenGen) return;
    prevGenRef.current = screenGen; liveCursorRef.current = null; spokenSigRef.current = null;
    setAuto(false); setVoiceOn(false); setHistoryOpen(false); stopStageSpeech(true);
  }, [screenGen, stopStageSpeech]);

  /* Human-paced auto-play timer (yields to live TTS when Stage voice narration is active). */
  const liveMetaRef = useRef({ len: lines.length, showPreview, turnKey });
  liveMetaRef.current = { len: lines.length, showPreview, turnKey };
  const advanceFromTimer = useCallback(() => {
    clearVoiceAdvance();
    const { len, showPreview: streaming, turnKey: key } = liveMetaRef.current;
    setCursor((prev) => {
      const cur = prev.key === key ? prev.index : 0;
      const next = Math.min(len - 1, cur + 1);
      if (next >= len - 1 && !streaming) setAuto(false);
      return { key, index: next };
    });
  }, [clearVoiceAdvance]);

  useEffect(() => {
    if (!auto) { clearVoiceAdvance(); return; }
    if (historyOpen || atEnd || !currentText) return;
    if (voiceOn) {
      if (spokenSigRef.current === lineSig) (clearVoiceAdvance(), voiceAdvanceRef.current = setTimeout(advanceFromTimer, 400));
      return clearVoiceAdvance;
    }
    const timer = setTimeout(advanceFromTimer, stageAutoDelayMs({ text: parsedCurrent?.displayText ?? currentText }));
    return () => clearTimeout(timer);
  }, [auto, voiceOn, historyOpen, atEnd, currentText, lineSig, parsedCurrent?.displayText, advanceFromTimer, clearVoiceAdvance]);

  useEffect(() => {
    prefetchAbortRef.current?.abort(); prefetchAbortRef.current = null;
    if (!voiceOn || !hasSpeech || historyOpen || !nextSettledText) return;
    const ac = new AbortController();
    prefetchAbortRef.current = ac;
    void fetchSpeechAsset(nextSettledText, ac.signal);
    return () => { ac.abort(); if (prefetchAbortRef.current === ac) prefetchAbortRef.current = null; };
  }, [voiceOn, hasSpeech, historyOpen, nextSettledText, fetchSpeechAsset]);

  const lineSettled = Boolean(currentText) && !(showPreview && atEnd);
  useEffect(() => {
    stopStageSpeech(false);
    if (!voiceOn || !hasSpeech || historyOpen || !lineSettled || !lineSig) return;
    if (spokenSigRef.current === lineSig) {
      if (autoRef.current && !atEndRef.current) voiceAdvanceRef.current = setTimeout(advanceFromTimer, 400);
      return clearVoiceAdvance;
    }
    const ac = new AbortController();
    speechAbortRef.current = ac;
    setVoiceLoading(true);
    void fetchSpeechAsset(currentText, ac.signal).then(async (asset) => {
      if (ac.signal.aborted) return;
      setVoiceLoading(false);
      if (!asset) { spokenSigRef.current = lineSig; if (autoRef.current && !atEndRef.current) voiceAdvanceRef.current = setTimeout(advanceFromTimer, 1500); return; }
      const finish = (advance: boolean) => {
        if (speechTokenRef.current === token) speechTokenRef.current = undefined;
        spokenSigRef.current = lineSig;
        if (advance && !ac.signal.aborted && autoRef.current && !atEndRef.current) (clearVoiceAdvance(), voiceAdvanceRef.current = setTimeout(advanceFromTimer, 400));
      };
      const { token, ready } = playExclusiveSpeech(`/assets/${encodeURIComponent(asset)}`, {
        onEnded: () => finish(true), onError: () => finish(true),
        onStop: () => { if (speechTokenRef.current === token) speechTokenRef.current = undefined; },
      });
      speechTokenRef.current = token;
      try { await ready; } catch { if (speechTokenRef.current === token) speechTokenRef.current = undefined; if (!ac.signal.aborted) finish(false); }
    });
    return () => stopStageSpeech(false);
  }, [voiceOn, hasSpeech, historyOpen, lineSettled, lineSig, currentText, fetchSpeechAsset, stopStageSpeech, advanceFromTimer, clearVoiceAdvance]);

  const stepBy = useCallback((delta: number) => {
    clearVoiceAdvance(); setAuto(false); spokenSigRef.current = null;
    setCursor({ key: turnKey, index: Math.max(0, Math.min(lines.length - 1, lineIndex + delta)) });
  }, [clearVoiceAdvance, lineIndex, lines.length, turnKey]);
  const skipAll = useCallback(() => stepBy(lines.length), [stepBy, lines.length]);
  const toggleAuto = useCallback(() => {
    clearVoiceAdvance();
    setAuto((prev) => {
      if (prev) return false;
      if (lines.length > 1 && lineIndex >= lines.length - 1) (spokenSigRef.current = null, setCursor({ key: turnKey, index: 0 }));
      return true;
    });
  }, [clearVoiceAdvance, lineIndex, lines.length, turnKey]);

  useLayoutEffect(() => {
    if (lineRef.current) lineRef.current.scrollTop = 0;
    // A short stage may have scrolled the dialogue above the controls.
    const reader = readerRef.current;
    const stage = reader?.parentElement;
    if (reader && stage?.scrollTop && stage.scrollTop > reader.offsetTop) stage.scrollTop = reader.offsetTop;
  }, [turnKey, lineIndex]);

  /* Keep keyboard focus off <body> when reaching the final line removes tabIndex or disables/unmounts advance controls. */
  useLayoutEffect(() => {
    if (!atEnd || !advanceControlFocusedRef.current) return;
    advanceControlFocusedRef.current = false;
    if (prevBtnRef.current && !prevBtnRef.current.disabled) {
      prevBtnRef.current.focus();
    } else {
      const composer = document.querySelector<HTMLElement>("[data-slot='composer-input']");
      composer?.focus();
    }
  }, [atEnd]);

  /* Keyboard shortcuts gated strictly by `openOverlays === 0`, non-input/form focus, and RTL-aware Arrow keys. */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.isComposing || event.keyCode === 229) return;
      if (openOverlays > 0 || historyOpen) return;
      const activeEl = document.activeElement;
      if (
        activeEl?.matches("input, textarea, select, [contenteditable]") ||
        activeEl?.closest("[data-slot='form-block'], [data-slot='point-buy'], [role='combobox'], [role='listbox']")
      ) {
        return;
      }
      const rtl = getComputedStyle(document.documentElement).direction === "rtl";
      const nextKey = rtl ? "ArrowLeft" : "ArrowRight";
      const prevKey = rtl ? "ArrowRight" : "ArrowLeft";
      if (event.key === nextKey || ((event.key === " " || event.key === "Enter") && activeEl?.tagName !== "BUTTON")) {
        if (lineIndex < lines.length - 1) {
          event.preventDefault();
          stepBy(1);
        }
      } else if (event.key === prevKey && lineIndex > 0) {
        event.preventDefault();
        stepBy(-1);
      } else if (event.key === "Escape") {
        if (auto) {
          event.preventDefault();
          setAuto(false);
        } else if (immersive && onToggleImmersive) {
          event.preventDefault();
          onToggleImmersive();
        } else if (lineIndex < lines.length - 1) {
          event.preventDefault();
          skipAll();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [openOverlays, historyOpen, auto, immersive, onToggleImmersive, lineIndex, lines.length, stepBy, skipAll]);

  useEffect(() => {
    if (historyOpen) {
      requestAnimationFrame(() => historyEndRef.current?.scrollIntoView({ block: "end" }));
    }
  }, [historyOpen]);

  const placeCard = sceneCards[0];
  const castCards = useMemo(() => sceneCards.slice(1), [sceneCards]);
  const [roster, setRoster] = useState<{ card: CardBlock; leaving: boolean }[]>(() => castCards.map((card) => ({ card, leaving: false })));
  const rosterGenRef = useRef(screenGen);
  useEffect(() => {
    const reset = rosterGenRef.current !== screenGen;
    rosterGenRef.current = screenGen;
    if (reset || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return setRoster(castCards.map((card) => ({ card, leaving: false })));
    const activeByKey = new Map(castCards.map((card) => [norm(card.title), card]));
    setRoster((prev) => {
      const seen = new Set<string>();
      const next: { card: CardBlock; leaving: boolean }[] = [];
      for (const item of prev) {
        const key = norm(item.card.title);
        const fresh = activeByKey.get(key);
        if (fresh) (seen.add(key), next.push({ card: fresh, leaving: false }));
        else next.push({ card: item.card, leaving: true });
      }
      for (const card of castCards) if (!seen.has(norm(card.title))) next.push({ card, leaving: false });
      return next;
    });
  }, [castCards, screenGen]);
  const leavingKey = roster.filter((item) => item.leaving).map((item) => norm(item.card.title)).join("\0");
  useEffect(() => {
    if (!leavingKey) return;
    const timer = setTimeout(() => setRoster((prev) => prev.filter((item) => !item.leaving)), 260);
    return () => clearTimeout(timer);
  }, [leavingKey]);
  const activeSpeaker = current?.speaker ? norm(current.speaker) : "";
  const hasMatch = activeSpeaker !== "" && castCards.some((c) => norm(c.title) === activeSpeaker);
  const bgRef = placeCard?.image ?? world?.cover;
  const fgRef = placeCard?.media?.kind === "image" ? placeCard.media.src : undefined;
  const bgGenRef = useRef(screenGen);
  const bgSceneRef = useRef(scene);
  const bgResetPendingRef = useRef(false);
  const [bgStack, setBgStack] = useState<{ prev?: string; current?: string; curReady: boolean }>({ current: bgRef, curReady: true });
  useEffect(() => {
    const genChanged = bgGenRef.current !== screenGen;
    const sceneChanged = bgSceneRef.current !== scene;
    if (genChanged) {
      bgGenRef.current = screenGen;
      bgResetPendingRef.current = true;
    }
    if (sceneChanged) bgSceneRef.current = scene;
    const fromReset = genChanged || (sceneChanged && bgResetPendingRef.current);
    if (sceneChanged && bgResetPendingRef.current) bgResetPendingRef.current = false;
    const immediate = fromReset || !bgRef || window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    setBgStack((prev) => {
      if (prev.current === bgRef) return immediate && prev.prev ? { current: bgRef, curReady: true } : prev;
      const keepPrev = !immediate && Boolean(prev.current);
      return { prev: keepPrev ? prev.current : undefined, current: bgRef, curReady: !keepPrev };
    });
  }, [bgRef, scene, screenGen]);
  const clearPrevBg = useCallback(() => setBgStack((s) => (s.prev ? { current: s.current, curReady: true } : s)), []);
  const clearPrevBgIfReady = useCallback(() => setBgStack((s) => (s.prev && s.curReady ? { current: s.current, curReady: true } : s)), []);
  const markCurBgReady = useCallback(() => setBgStack((s) => (s.prev && !s.curReady ? { ...s, curReady: true } : s)), []);
  useEffect(() => {
    if (!bgStack.prev || !bgStack.curReady) return;
    const timer = setTimeout(clearPrevBg, 550);
    return () => clearTimeout(timer);
  }, [bgStack.prev, bgStack.current, bgStack.curReady, clearPrevBg]);
  const meta = placeCard
    ? [placeCard.title, ...placeCard.rows.map((r) => r.value)].filter(Boolean).join(" \u00b7 ")
    : world?.title ?? "";

  const loadingLabel = t("asset_loading");
  const failedLabel = t("asset_failed");

  const historyEntries = useMemo(() => {
    if (!historyOpen) return [];
    const out: ({ kind: "said"; text: string; parent: number | null } | { kind: "line"; speaker?: string; text: string } | { kind: "note"; text: string })[] = [];
    for (const step of steps) {
      if (step.said) out.push({ kind: "said", text: step.said, parent: step.parent });
      const story = storyTextOf(step);
      if (story) for (const item of parseDialogue(story, cast)) out.push({ kind: "line", speaker: item.speaker, text: item.text });
      for (const text of textOf(step, false)) out.push({ kind: "note", text });
    }
    return out;
  }, [historyOpen, steps, cast]);

  const openHistory = () => { setAuto(false); setHistoryOpen(true); };
  const advanceFocus = {
    onFocus: () => { advanceControlFocusedRef.current = true; },
    onBlur: () => { if (!atEndRef.current) advanceControlFocusedRef.current = false; },
  };

  return (
    <div
      data-slot="stage"
      className={cn(
        "stage-view @container-size/stage relative min-h-0 w-full flex-1 overflow-x-hidden overflow-y-auto rounded-[var(--stage-radius)] border border-[var(--stage-border)] bg-[var(--ground)] shadow-[var(--card-shadow)]",
        promptOnly ? "flex flex-col" : "grid grid-cols-2 grid-rows-[auto_1fr_auto]",
        immersive && "rounded-none border-0",
      )}
    >
      {/* Full-Canvas Crossfading Stage Viewport & Backdrop (keeps prior backdrop underneath to avoid flash) */}
      <div data-slot="stage-viewport" className="stage-backdrop pointer-events-none absolute inset-0 z-0 col-span-full row-span-full overflow-hidden" aria-hidden="true">
        {bgStack.prev && bgStack.prev !== bgStack.current ? (
          <AssetImage key={`prev:${bgStack.prev}`} assetRef={bgStack.prev} alt="" loadingLabel={loadingLabel} failedLabel={failedLabel} className="stage-bg absolute inset-0 size-full object-cover" />
        ) : null}
        {bgStack.current ? (
          <AssetImage
            key={`cur:${bgStack.current}`}
            assetRef={bgStack.current}
            alt=""
            data-slot="stage-backdrop"
            loadingLabel={loadingLabel}
            failedLabel={failedLabel}
            onLoad={markCurBgReady}
            onError={clearPrevBg}
            onAnimationEnd={clearPrevBgIfReady}
            className="stage-bg anim-backdrop absolute inset-0 size-full object-cover"
          />
        ) : null}
        <div className="stage-scrim absolute inset-0 [background:var(--stage-scrim)]" />
      </div>

      {/* Stage Topbar HUD */}
      <div
        data-slot="stage-topbar"
        className="stage-head @container/hud relative z-20 col-span-full flex shrink-0 items-center justify-between gap-2 p-2 @md/stage:px-5 @md/stage:py-3 stage-short:px-1 stage-short:py-0.5 stage-split:col-span-1"
      >
        {meta ? (
          <span className="stage-meta max-w-full truncate rounded-[var(--radius-sm)] border border-[var(--stage-hud-border)] [background:var(--stage-hud-bg)] px-3 py-1 text-xs font-medium text-[var(--stage-hud-text)] [backdrop-filter:var(--stage-hud-blur)]">
            {meta}
          </span>
        ) : (
          <span />
        )}
        <div className="stage-head-actions flex shrink-0 items-center gap-1.5">
          {hasSpeech ? (
            <StageButton label={t(voiceOn ? "stage_voice_stop" : "stage_voice")} data-action="voice" aria-pressed={voiceOn} onClick={() => { spokenSigRef.current = null; setVoiceOn((v) => !v); }}>
              {voiceLoading ? <Loader2 className="animate-spin" aria-hidden="true" /> : voiceOn ? <Square aria-hidden="true" /> : <Volume2 aria-hidden="true" />}
            </StageButton>
          ) : null}
          <StageButton label={t("stage_history")} data-action="history" onClick={openHistory}>
            <History aria-hidden="true" />
          </StageButton>
          {onToggleImmersive ? (
            <StageButton label={t(immersive ? "stage_exit_immersive" : "stage_immersive")} data-slot="stage-immersive-toggle" aria-pressed={immersive} onClick={onToggleImmersive}>
              {immersive ? <Minimize2 aria-hidden="true" /> : <Maximize2 aria-hidden="true" />}
            </StageButton>
          ) : null}
        </div>
      </div>

      {/* Reserve separate space for portraits, captions and the variable-height reader. */}
      <div
        data-slot="stage-cast"
        className={cn(
          "stage-cast @container-size/cast relative z-10 col-span-full flex min-h-22 flex-1 items-end justify-center gap-1 overflow-hidden px-2 @md/stage:gap-4 @md/stage:px-5 stage-split:col-span-1 stage-split:min-h-27 stage-split:gap-1 stage-split:px-1 stage-split:pb-2",
          promptOnly && "[@container_stage_(height<16rem)]:hidden",
        )}
      >
        {roster.map(({ card, leaving }) => {
          const key = norm(card.title);
          const expr = card.rows[0]?.value;
          const speakerState = hasMatch ? (key === activeSpeaker ? "active" : "dim") : "idle";
          const monogram = (
            <div
              aria-hidden="true"
              className="stage-monogram flex aspect-[3/4] max-h-full h-[clamp(10rem,50%,22rem)] max-w-full items-center justify-center rounded-[var(--radius)] border border-[var(--stage-hud-border)] [background:var(--stage-hud-bg)] text-3xl font-semibold text-[var(--stage-hud-text)] [backdrop-filter:var(--stage-hud-blur)]"
            >
              {card.title.slice(0, 1).toUpperCase()}
            </div>
          );

          return (
            <figure
              key={key}
              data-slot={leaving ? "stage-sprite" : "stage-actor"}
              data-leaving={leaving ? "true" : undefined}
              data-speaker={leaving ? undefined : speakerState}
              aria-hidden={leaving || undefined}
              onTransitionEnd={leaving ? (e) => { if (e.propertyName === "opacity") setRoster((prev) => prev.filter((item) => !item.leaving || norm(item.card.title) !== key)); } : undefined}
              className={cn(
                "@container/actor relative flex h-full min-w-0 max-w-[min(24rem,80cqh)] origin-bottom flex-1 flex-col items-center justify-end transition-[opacity,transform,filter] duration-[var(--dur-base)] ease-[var(--ease-out)]",
                leaving
                  ? "pointer-events-none scale-95 opacity-0"
                  : cn(
                      "stage-actor anim-portrait",
                      speakerState === "active" && "z-10",
                      speakerState === "dim" && "scale-[0.95] [&>img]:brightness-75",
                      speakerState === "idle" && "opacity-95",
                    ),
              )}
            >
              {card.image ? (
                <AssetImage
                  assetRef={card.image}
                  alt={card.title}
                  data-slot="stage-portrait"
                  loadingLabel={loadingLabel}
                  failedLabel={failedLabel}
                  className="stage-portrait min-h-0 max-h-[265cqw] w-full flex-1 object-cover object-top"
                  fallback={monogram}
                />
              ) : (
                monogram
              )}
              <figcaption
                data-slot="stage-nameplate"
                className={cn(
                  "stage-actor-tag z-10 flex max-w-full shrink-0 items-center justify-center gap-1.5 @max-[7rem]/actor:min-h-[calc(2lh+6px)] @max-[7rem]/actor:w-full rounded-[var(--radius-sm)] border px-1 py-0.5 text-center text-xs [backdrop-filter:var(--stage-hud-blur)] @[9rem]/actor:px-2.5",
                  speakerState === "active"
                    ? "border-transparent [background:var(--stage-speaker-bg)] text-[var(--stage-speaker-text)] shadow-[var(--shadow-sm)]"
                    : "border-[var(--stage-hud-border)] [background:var(--stage-hud-bg)] text-[var(--stage-hud-text)]",
                )}
              >
                <span className="stage-actor-name text-balance font-medium [overflow-wrap:anywhere]">{card.title}</span>
                {expr ? <span className="stage-actor-expr hidden truncate opacity-80 @[11rem]/actor:inline">{expr}</span> : null}
              </figcaption>
            </figure>
          );
        })}
      </div>

      {/* Optional transparent foreground depth layer rendered in front of cast and behind HUD/dialogue */}
      {fgRef ? (
        <div aria-hidden="true" className="pointer-events-none absolute inset-0 z-[15] overflow-hidden">
          <AssetImage key={`fg:${fgRef}`} assetRef={fgRef} alt="" loadingLabel="" failedLabel="" className="anim-backdrop size-full object-cover" />
        </div>
      ) : null}

      {/* Theme-Driven Visual-Novel Dialogue Box & Controls */}
      <div ref={readerRef} hidden={promptOnly} className="stage-reader relative z-20 col-span-full flex max-h-[max(12rem,calc(100cqh-9rem))] flex-col self-end p-2 @md/stage:px-6 @md/stage:pb-5 stage-short:p-1.5 stage-split:col-start-2 stage-split:row-span-full stage-split:max-h-none stage-split:self-center-safe stage-split:p-1">
        <div
          data-slot="stage-dialogue"
          className="stage-box mx-auto flex min-h-0 w-full max-w-3xl flex-col rounded-[var(--stage-box-radius)] border border-[var(--stage-box-border)] [background:var(--stage-box-bg)] px-4 py-3.5 text-[var(--stage-box-text)] shadow-[var(--stage-box-shadow)] [backdrop-filter:var(--stage-box-blur)] @md/stage:px-6 @md/stage:py-4 stage-short:px-3 stage-short:py-1"
        >
          <div
            {...advanceFocus}
            role={atEnd ? undefined : "button"}
            tabIndex={atEnd ? undefined : 0}
            aria-label={atEnd ? undefined : t("stage_next")}
            aria-describedby={atEnd ? undefined : lineId}
            onClick={() => {
              if (atEnd) return;
              if (window.getSelection()?.toString().trim()) return;
              stepBy(1);
            }}
            onKeyDown={(e) => {
              if (!atEnd && (e.key === "Enter" || e.key === " ")) {
                e.preventDefault();
                stepBy(1);
              }
            }}
            className={cn(
              "flex min-h-8 min-w-0 flex-col text-[length:var(--story-size,1.0625rem)] leading-[var(--story-leading,1.76)]",
              lines.length > 1 && "h-[calc(3lh+1.75rem)] [@container_stage_(height<34rem)]:h-[calc(2lh+1.75rem)]",
              !atEnd && "cursor-pointer",
            )}
          >
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2 stage-short:mb-1">
              <div className="flex flex-wrap items-center gap-1.5 empty:hidden">
                {current?.speaker ? (
                  <div data-slot="stage-speaker" className="stage-speaker inline-block rounded-[var(--radius-sm)] [background:var(--stage-speaker-bg)] px-2.5 py-0.5 text-xs font-semibold tracking-tight text-[var(--stage-speaker-text)] shadow-[var(--shadow-sm)]">
                    {current.speaker}
                  </div>
                ) : null}
                {parsedCurrent?.emotion && parsedCurrent.emotion !== "custom" ? (
                  <span className="stage-tone rounded-[var(--radius-sm)] border border-[var(--stage-hud-border)] [background:var(--stage-hud-bg)] px-2 py-0.5 text-[11px] text-[var(--stage-hud-text)] opacity-85">
                    {parsedCurrent.emotion}
                  </span>
                ) : null}
              </div>
              {busy ? (
                <span role="status" aria-live="polite" className="ms-auto inline-flex items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--stage-hud-border)] [background:var(--stage-hud-bg)] px-2 py-0.5 text-xs font-medium text-[var(--stage-hud-text)]">
                  <Loader2 className="size-3 animate-spin" aria-hidden="true" />
                  <span>{t(statusKey)}</span>
                </span>
              ) : null}
            </div>
            {/* A focused scroll area loses its native tab stop when a shorter line replaces the text. */}
            <p id={lineId} ref={lineRef} tabIndex={lineFocused ? 0 : undefined} onFocus={() => setLineFocused(true)} onBlur={() => setLineFocused(false)}
              className="stage-line-text covel-scroll max-h-[clamp(3lh,round(down,28cqh,1lh),7lh)] overscroll-contain break-words font-[family-name:var(--story-font,var(--serif))] text-[var(--stage-box-text)] [&_em]:text-[var(--em-color)]">
              {parsedCurrent ? (parsedCurrent.displayText ? renderInline(parseInline(parsedCurrent.displayText, streaming && atEnd)) : "") : (busy ? t(statusKey) : t("stage_empty"))}
              {streaming && atEnd ? <span className="covel-caret" aria-hidden="true" /> : null}
            </p>
          </div>

          {latest.updates.length > 0 ? (
            <div key={turnKey} className="turn-updates mt-2 max-h-24 shrink-0 overflow-y-auto overscroll-contain stage-short:mt-1 stage-short:max-h-14" aria-live="polite">
              <Button variant="ghost" size="sm" onClick={openHistory} aria-haspopup="dialog" title={t("stage_history")}
                className="h-auto min-h-11 w-full justify-start whitespace-normal bg-secondary/75 px-2.5 py-1.5 text-start text-xs leading-relaxed text-foreground stage-short:py-0.5 stage-short:leading-4">
                <History aria-hidden="true" />
                <span className="min-w-0 flex-1 whitespace-pre-line break-words">{latest.updates.join("\n")}</span>
                <ChevronRight className="rtl:rotate-180" aria-hidden="true" />
              </Button>
            </div>
          ) : null}
          <div data-slot="stage-controls" className="stage-controls @container/hud mt-2 flex shrink-0 items-center justify-end gap-1.5 border-t border-[var(--stage-hud-border)]/70 pt-2 stage-short:mt-1 stage-short:pt-1">
            {lines.length > 1 ? <span className="stage-progress covel-tabular me-auto text-xs text-[var(--muted)]">{lineIndex + 1} / {lines.length}</span> : null}
            <StageButton label={t(auto ? "stage_auto_pause" : "stage_auto")} data-action="auto" aria-pressed={auto} onClick={toggleAuto}>
              {auto ? <Pause aria-hidden="true" /> : <Play aria-hidden="true" />}
            </StageButton>
            <StageButton ref={prevBtnRef} label={t("stage_prev")} data-action="prev" disabled={atStart} onClick={() => stepBy(-1)}>
              <ChevronLeft className="rtl:rotate-180" aria-hidden="true" />
            </StageButton>
            <StageButton label={t("stage_next")} data-action="next" disabled={atEnd} {...advanceFocus} onClick={() => stepBy(1)} className="flex-row-reverse">
              <ChevronRight className="rtl:rotate-180" aria-hidden="true" />
            </StageButton>
            {!atEnd ? (
              <StageButton label={t("stage_skip")} data-action="skip" {...advanceFocus} onClick={skipAll}>
                <FastForward className="rtl:rotate-180" aria-hidden="true" />
              </StageButton>
            ) : null}
          </div>
        </div>
      </div>

      {/* Stage History Dialog (automatically tracked by OverlayTracker inside DialogPortal) */}
      <Dialog open={historyOpen} onOpenChange={setHistoryOpen}>
        <DialogContent closeLabel={t("close")} className="stage-history max-w-2xl">
          <DialogHeader>
            <DialogTitle>{t("stage_history")}</DialogTitle>
          </DialogHeader>
          <ScrollArea className="stage-history-body max-h-[65dvh] px-5 py-4">
            <div className="space-y-3">
              {historyEntries.length === 0 ? (
                <p className="stage-history-note text-xs text-muted-foreground">{t("stage_empty")}</p>
              ) : (
                historyEntries.map((item, idx) => {
                  if (item.kind === "said") {
                    return (
                      <div key={idx} className="stage-history-said flex items-start justify-between gap-2 rounded-md border border-[var(--said-line)] [background:var(--said-bg)] px-3 py-2 text-sm text-foreground">
                        <span className="min-w-0 whitespace-pre-wrap break-words">{item.text}</span>
                        {onRewind && item.parent !== null ? (
                          <Button variant="ghost" size="xs" disabled={busy} onClick={() => { setHistoryOpen(false); onRewind(item.parent!); }} className="h-6 shrink-0 px-1.5 text-[11px] text-muted-foreground hover:text-foreground">
                            <RotateCcw className="size-3" aria-hidden="true" />
                            <span>{t("rewind_here")}</span>
                          </Button>
                        ) : null}
                      </div>
                    );
                  }
                  if (item.kind === "note") {
                    return (
                      <p key={idx} className="stage-history-note text-xs text-muted-foreground">
                        {item.text}
                      </p>
                    );
                  }
                  return (
                    <div key={idx} className="stage-history-line space-y-0.5">
                      {item.speaker ? (
                        <span className="stage-history-speaker text-xs font-semibold text-primary">
                          {item.speaker}
                        </span>
                      ) : null}
                      <p className="covel-prose text-sm">{renderInline(parseInline(item.text))}</p>
                    </div>
                  );
                })
              )}
              <div ref={historyEndRef} />
            </div>
          </ScrollArea>
        </DialogContent>
      </Dialog>
    </div>
  );
}
