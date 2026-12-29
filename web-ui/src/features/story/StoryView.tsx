import {
  ArrowDown, Brain, ChevronDown, ChevronLeft, ChevronRight, Columns2, GitBranch, ImagePlus, Loader2, Pencil, RotateCcw, Sparkles, Square, Volume2,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ShownStep, ViewBlock } from "@/api/client.ts";
import { withLanguage } from "@/api/client.ts";
import { AssetImage } from "@/components/AssetImage.tsx";
import { openLightboxFromElement } from "@/components/MediaLightbox.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible.tsx";
import { parseSpeechLine, visibleWindow, type CastMember } from "@/lib/headless.ts";
import { playExclusiveSpeech, stopExclusiveSpeech } from "@/lib/sound.ts";
import { cn } from "@/lib/utils";
import { useReadingPrefs } from "@/hooks/use-reading-prefs.ts";
import { useApp } from "@/state/app.tsx";
import { BlockView, Prose, type ChooseHandler } from "./Prose.tsx";

const STORY_TAG_RE = /^story:(\d+):(\d+)$/;
const hasVisibleContent = (step: ShownStep) => Boolean(step.said) || step.shows.some((s) => s.block.type !== "sound");

function ReasoningDisclosure({ text, title, streaming = false }: { text: string; title: string; streaming?: boolean }) {
  const [open, setOpen] = useState(streaming);
  return (
    <Collapsible open={open} onOpenChange={setOpen} data-slot="reasoning-disclosure" data-streaming={streaming ? "true" : undefined} className="rounded-md border border-border/75 bg-secondary/35 text-xs">
      <CollapsibleTrigger className="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-1.5 font-medium text-muted-foreground transition-colors hover:text-foreground">
        <span className="flex items-center gap-1.5">
          <Brain className={cn("size-3.5", streaming && "animate-pulse text-primary")} aria-hidden="true" />
          <span>{title}</span>
        </span>
        <ChevronDown className={cn("size-3.5 transition-transform duration-[var(--dur-fast)]", open && "rotate-180")} aria-hidden="true" />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="border-t border-border/60 px-3 py-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-muted-foreground">
          {text}
          {streaming ? <span className="covel-caret" aria-hidden="true" /> : null}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

export type StoryViewProps = {
  gameId: string;
  active?: boolean;
  isStudio?: boolean;
  steps: readonly ShownStep[];
  screenGen: number;
  pendingSaid: string | null;
  preview: string;
  reasoning?: string;
  turnReasoning?: Readonly<Record<number, string>>;
  generatingAlts?: boolean;
  autoCompareSeq?: number | null;
  busy: boolean;
  statusKey: string;
  canAct: boolean;
  editingSeq?: number;
  forkingSeq?: number | null;
  cast: readonly CastMember[];
  scene?: readonly ViewBlock[];
  status?: readonly ViewBlock[];
  sideOpen?: boolean;
  onEdit: (step: ShownStep) => void;
  onRewind?: (parent: number) => void;
  onFork?: (step: number) => void;
  onGenerateAlternatives?: (step: ShownStep) => void;
  onChoose: ChooseHandler;
  onSwitchVersion: (target: number) => void;
};

type SpeechState = { key: string; status: "loading" | "playing" };

export function StoryView({
  gameId,
  active = true,
  isStudio = false,
  steps,
  screenGen,
  pendingSaid,
  preview,
  reasoning = "",
  turnReasoning,
  generatingAlts = false,
  autoCompareSeq = null,
  busy,
  statusKey,
  canAct,
  editingSeq,
  forkingSeq = null,
  cast,
  scene = [],
  status = [],
  sideOpen = true,
  onEdit,
  onRewind,
  onFork,
  onGenerateAlternatives,
  onChoose,
  onSwitchVersion,
}: StoryViewProps) {
  const streaming = statusKey !== "settling";
  const { info, language, t } = useApp();
  const { prefs } = useReadingPrefs();

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const anchorRef = useRef<HTMLElement | null>(null);
  const preserveRef = useRef<{ fromBottom: number } | null>(null);
  const followingRef = useRef(true);
  const prevStepCountRef = useRef(0);
  const prevAnchoredGenRef = useRef(screenGen);
  const prevLimitRef = useRef(prefs.visibleMessages);

  const [extraShown, setExtraShown] = useState(0);
  const [showToEnd, setShowToEnd] = useState(false);
  const [comparingSeqs, setComparingSeqs] = useState<ReadonlySet<number>>(() => new Set());
  const [openUpdateMap, setOpenUpdateMap] = useState<Record<number, boolean>>({});
  const [illustrations, setIllustrations] = useState<Record<string, string>>({});
  const [drawingKeys, setDrawingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [entryErrors, setEntryErrors] = useState<Record<string, string>>({});
  const [speech, setSpeech] = useState<SpeechState | null>(null);

  const speechCacheRef = useRef(new Map<string, string>());
  const speechTokenRef = useRef<symbol | undefined>(undefined);
  const speechAbortRef = useRef<AbortController | null>(null);
  const speechKeyRef = useRef<string | null>(null);
  const imageAbortRef = useRef<AbortController | null>(null);
  const drawingRef = useRef(new Set<string>());
  const [liveAnnouncement, setLiveAnnouncement] = useState("");
  const lastAnnouncedSeqRef = useRef<number>(-1);

  const stopSpeech = useCallback(() => {
    speechKeyRef.current = null;
    speechAbortRef.current?.abort();
    speechAbortRef.current = null;
    if (speechTokenRef.current) {
      const tok = speechTokenRef.current;
      speechTokenRef.current = undefined;
      stopExclusiveSpeech(tok);
    }
    setSpeech(null);
  }, []);

  /* Hydrate persisted story illustrations for this private game from assets@1 tags without clobbering newer in-session draws. */
  useEffect(() => {
    if (isStudio || info?.publicMode || !gameId) return;
    const ac = new AbortController();
    void fetch(`/assets?game=${encodeURIComponent(gameId)}&kind=image`, { signal: ac.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { items?: { id: string; status: string; tags?: string[] }[] } | null) => {
        if (ac.signal.aborted || !data?.items) return;
        const hydrated: Record<string, string> = {};
        for (const item of data.items) {
          if (item.status === "failed" || !item.tags?.length) continue;
          for (const tag of item.tags) {
            const m = STORY_TAG_RE.exec(tag);
            if (!m) continue;
            const slot = `${m[1]}:${m[2]}`;
            if (!(slot in hydrated)) hydrated[slot] = item.id;
          }
        }
        if (Object.keys(hydrated).length > 0) setIllustrations((prev) => ({ ...hydrated, ...prev }));
      })
      .catch(() => {});
    return () => ac.abort();
  }, [gameId, info?.publicMode, isStudio]);

  /* Reset speech & image requests cleanly on unmount or when models config changes. */
  useEffect(() => {
    const onModels = () => {
      speechCacheRef.current.clear();
      stopSpeech();
    };
    window.addEventListener("covel:models", onModels);
    return () => {
      window.removeEventListener("covel:models", onModels);
      stopSpeech();
      imageAbortRef.current?.abort();
      speechCacheRef.current.clear();
    };
  }, [stopSpeech]);

  /* Reset transient compare panels on full screen resets (undo / branch switch). */
  const prevScreenGenRef = useRef(screenGen);
  useEffect(() => {
    if (prevScreenGenRef.current !== screenGen) {
      prevScreenGenRef.current = screenGen;
      setComparingSeqs(new Set());
    }
  }, [screenGen]);

  /* Auto-open Version Compare when multi-draft alternative generation completes. */
  useEffect(() => {
    if (autoCompareSeq !== null) {
      setComparingSeqs((prev) => (prev.has(autoCompareSeq) ? prev : new Set(prev).add(autoCompareSeq)));
    }
  }, [autoCompareSeq]);

  /* Reset extraShown when user changes visibleMessages limit in Reading settings. */
  const visibleSteps = useMemo(() => steps.filter(hasVisibleContent), [steps]);
  const effectiveExtra = prevLimitRef.current === prefs.visibleMessages ? extraShown : 0;
  useEffect(() => {
    if (prevLimitRef.current !== prefs.visibleMessages) {
      prevLimitRef.current = prefs.visibleMessages;
      setExtraShown(0);
    }
  }, [prefs.visibleMessages]);

  const { start, hidden } = visibleWindow(visibleSteps.length, prefs.visibleMessages, effectiveExtra);
  const shown = useMemo(() => visibleSteps.slice(start), [visibleSteps, start]);

  const latestStorySeq = useMemo(() => {
    for (let i = shown.length - 1; i >= 0; i--) {
      if (shown[i]!.shows.some((s) => s.story)) return shown[i]!.seq;
    }
    return -1;
  }, [shown]);

  /* Announce only newly completed story turns via a scoped sr-only live region (never dumping history on Show earlier). */
  useEffect(() => {
    const latestStep = visibleSteps.at(-1);
    if (!latestStep) return;
    if (lastAnnouncedSeqRef.current === -1) {
      lastAnnouncedSeqRef.current = latestStep.seq;
      return;
    }
    if (latestStep.seq === lastAnnouncedSeqRef.current) return;
    lastAnnouncedSeqRef.current = latestStep.seq;
    const text = latestStep.shows
      .filter((s) => s.story && s.block.type === "text")
      .map((s) => (s.block as { type: "text"; text: string }).text)
      .join(" ")
      .trim();
    if (text) setLiveAnnouncement(text.slice(0, 600));
  }, [visibleSteps]);

  /* Preserve scroll position on Show Earlier, follow bottom on full screen load, or anchor live replies at their opening line. */
  useLayoutEffect(() => {
    if (!active) return;
    const el = scrollRef.current;
    if (!el) return;
    if (preserveRef.current) {
      el.scrollTop = Math.max(0, el.scrollHeight - preserveRef.current.fromBottom);
      preserveRef.current = null;
    } else if (followingRef.current) {
      const bottom = Math.max(0, el.scrollHeight - el.clientHeight);
      const anchor = anchorRef.current;
      const isIncrementalLiveStep =
        prevStepCountRef.current > 0 &&
        prevAnchoredGenRef.current === screenGen &&
        visibleSteps.length > prevStepCountRef.current;
      if (anchor && anchor.isConnected && isIncrementalLiveStep) {
        const top = Math.max(0, el.scrollTop + anchor.getBoundingClientRect().top - el.getBoundingClientRect().top - 24);
        el.scrollTop = Math.min(bottom, top);
      } else {
        el.scrollTop = bottom;
      }
    }
    prevStepCountRef.current = visibleSteps.length;
    prevAnchoredGenRef.current = screenGen;
    setShowToEnd(el.scrollHeight - el.scrollTop - el.clientHeight >= 80);
  }, [active, shown, preview, reasoning, pendingSaid, busy, statusKey, visibleSteps.length, screenGen]);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    followingRef.current = dist < 120;
    setShowToEnd(dist >= 80);
  }, []);

  const jumpToEnd = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    anchorRef.current = null;
    followingRef.current = true;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollTo({ top: el.scrollHeight, behavior: reduced ? "instant" : "smooth" });
  }, []);

  const handleShowEarlier = useCallback(() => {
    const el = scrollRef.current;
    if (el) preserveRef.current = { fromBottom: el.scrollHeight - el.scrollTop };
    const inc = typeof prefs.visibleMessages === "number" ? prefs.visibleMessages : 100;
    setExtraShown((n) => n + inc);
  }, [prefs.visibleMessages]);

  const toggleCompare = useCallback((seq: number) => {
    setComparingSeqs((prev) => {
      const next = new Set(prev);
      if (next.has(seq)) next.delete(seq);
      else next.add(seq);
      return next;
    });
  }, []);

  const handleListen = useCallback(
    async (entryKey: string, text: string) => {
      if (speechKeyRef.current === entryKey) {
        stopSpeech();
        return;
      }
      stopSpeech();
      setEntryErrors((prev) => {
        if (!(entryKey in prev)) return prev;
        const copy = { ...prev };
        delete copy[entryKey];
        return copy;
      });
      let asset = speechCacheRef.current.get(entryKey);
      if (!asset) {
        const parsed = parseSpeechLine(text);
        const clean = parsed.speechText.trim().slice(0, 4000);
        if (!clean) return;
        const ac = new AbortController();
        speechAbortRef.current = ac;
        speechKeyRef.current = entryKey;
        setSpeech({ key: entryKey, status: "loading" });
        try {
          const body = JSON.stringify({ text: clean, ...(parsed.emotion && { emotion: parsed.emotion }), ...(parsed.instructions && { instructions: parsed.instructions }), ...(gameId && { gameId }) });
          const response = await fetch(withLanguage("/speech", language), { method: "POST", headers: { "content-type": "application/json" }, body, signal: ac.signal });
          const data = (await response.json()) as { ok?: boolean; asset?: string; error?: { message?: string } };
          if (speechKeyRef.current !== entryKey || ac.signal.aborted) return;
          if (!response.ok || !data.ok || !data.asset) {
            stopSpeech();
            setEntryErrors((prev) => ({ ...prev, [entryKey]: data.error?.message || t("speech_failed") }));
            return;
          }
          asset = data.asset;
          speechCacheRef.current.set(entryKey, asset);
        } catch {
          if (speechKeyRef.current === entryKey && !ac.signal.aborted) (stopSpeech(), setEntryErrors((prev) => ({ ...prev, [entryKey]: t("speech_failed") })));
          return;
        }
      }
      speechKeyRef.current = entryKey;
      setSpeech({ key: entryKey, status: "playing" });
      const clear = (err = false) => {
        if (speechTokenRef.current !== token) return;
        speechTokenRef.current = undefined; speechKeyRef.current = null; setSpeech(null);
        if (err) setEntryErrors((prev) => ({ ...prev, [entryKey]: t("speech_failed") }));
      };
      const { token, ready } = playExclusiveSpeech(`/assets/${encodeURIComponent(asset)}`, {
        onEnded: () => clear(),
        onError: () => { speechCacheRef.current.delete(entryKey); clear(true); },
        onStop: () => clear(),
      });
      speechTokenRef.current = token;
      try { await ready; } catch { clear(true); }
    },
    [gameId, language, stopSpeech, t],
  );

  const handleIllustrate = useCallback(
    async (slotKey: string, text: string) => {
      const prompt = text.trim().slice(0, 2000);
      if (!prompt || drawingRef.current.has(slotKey)) return;
      drawingRef.current.add(slotKey);
      setEntryErrors((prev) => {
        if (!(slotKey in prev)) return prev;
        const copy = { ...prev };
        delete copy[slotKey];
        return copy;
      });
      setDrawingKeys((prev) => new Set(prev).add(slotKey));
      if (!imageAbortRef.current || imageAbortRef.current.signal.aborted) {
        imageAbortRef.current = new AbortController();
      }
      const signal = imageAbortRef.current.signal;
      try {
        const response = await fetch(withLanguage("/image", language), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ prompt, ...(gameId ? { gameId, tags: [`story:${slotKey}`] } : {}) }),
          signal,
        });
        const data = (await response.json()) as { ok?: boolean; asset?: string; error?: { message?: string } };
        if (signal.aborted) return;
        if (!response.ok || !data.ok || !data.asset) {
          setEntryErrors((prev) => ({ ...prev, [slotKey]: data.error?.message || t("asset_failed") }));
          return;
        }
        setIllustrations((prev) => ({ ...prev, [slotKey]: data.asset! }));
      } catch {
        if (!signal.aborted) {
          setEntryErrors((prev) => ({ ...prev, [slotKey]: t("asset_failed") }));
        }
      } finally {
        drawingRef.current.delete(slotKey);
        setDrawingKeys((prev) => {
          const next = new Set(prev);
          next.delete(slotKey);
          return next;
        });
      }
    },
    [gameId, language, t],
  );

  const hasSpeech = !isStudio && Boolean(info?.hasSpeech);
  const hasImage = !isStudio && Boolean(info?.hasImage);
  const loadingLabel = t("asset_loading");
  const failedLabel = t("asset_failed");
  const blockProps = { disabled: !canAct, onChoose, loadingLabel, failedLabel };
  const placeCard = useMemo(() => {
    for (const item of scene) if (item.block.type === "card" && item.block.image) return item.block;
    return undefined;
  }, [scene]);
  const fgRef = placeCard?.media?.kind === "image" ? placeCard.media.src : undefined;
  const placeMeta = placeCard?.rows.map((r) => r.value).filter(Boolean).join(" / ");
  const compactStatus = useMemo(() => {
    if (sideOpen || isStudio || status.length === 0) return [];
    const pills: { label: string; value: string }[] = [];
    for (const item of status) {
      if (item.block.type === "card") {
        for (const r of item.block.rows) if (r.value) pills.push({ label: r.name || item.block.title, value: r.value });
      } else if (item.block.type === "text" && item.block.text.trim()) {
        pills.push({ label: "", value: item.block.text.trim() });
      }
      if (pills.length >= 3) break;
    }
    return pills.slice(0, 3);
  }, [sideOpen, isStudio, status]);

  return (
    <div className="story-wrap relative flex min-h-0 flex-1 flex-col">
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {liveAnnouncement}
      </div>
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        data-slot="story-feed"
        className="story covel-scroll min-h-0 flex-1"
      >
        {placeCard?.image ? (
          <div data-slot="reading-scene" className="covel-reading-scene relative isolate overflow-hidden">
            <AssetImage key={`scene:${placeCard.image}`} assetRef={placeCard.image} alt="" loadingLabel="" failedLabel="" className="covel-reading-scene-img anim-backdrop size-full object-cover" />
            {fgRef ? (
              <AssetImage key={`scene-fg:${fgRef}`} assetRef={fgRef} alt="" data-slot="scene-foreground" loadingLabel="" failedLabel="" className="pointer-events-none absolute inset-0 size-full object-cover opacity-80" />
            ) : null}
            <div aria-hidden="true" className="covel-reading-scene-scrim pointer-events-none absolute inset-0" />
            <div className="covel-reading-scene-caption relative z-10 mx-auto flex w-full max-w-[var(--measure)] flex-col justify-end px-4 pb-4 pt-12 sm:px-6">
              {placeMeta ? <span className="covel-reading-scene-meta text-xs font-medium">{placeMeta}</span> : null}
              {placeCard.title ? <h2 className="covel-reading-scene-title mt-1 font-display text-2xl font-semibold tracking-tight sm:text-3xl">{placeCard.title}</h2> : null}
            </div>
          </div>
        ) : null}
        {compactStatus.length > 0 ? (
          <div data-slot="status-summary" className="covel-status-summary mx-auto flex w-full max-w-[var(--measure)] flex-wrap items-center gap-2 px-4 pt-3 sm:px-6">
            {compactStatus.map((pill, i) => (
              <span key={i} className="inline-flex max-w-full items-center gap-1.5 rounded-[var(--radius-sm)] border border-border/80 bg-card px-2.5 py-1 text-xs">
                {pill.label ? <span className="text-muted-foreground">{pill.label}</span> : null}
                <span className="truncate font-medium text-foreground">{pill.value}</span>
              </span>
            ))}
          </div>
        ) : null}
        <div className="covel-story-stream mx-auto flex w-full max-w-[var(--measure)] flex-col gap-5 px-4 py-6 sm:px-6">
          {hidden > 0 ? (
            <div className="flex justify-center">
              <Button variant="outline" size="sm" onClick={handleShowEarlier} className="show-earlier rounded-full px-4">
                {t("show_earlier", { count: hidden })}
              </Button>
            </div>
          ) : null}

          {shown.map((step, idx) => {
            const visible = step.shows.filter((s) => s.block.type !== "sound");
            const storyShows = visible.filter((s) => s.story);
            const updateShows = visible.filter((s) => !s.story);
            const hasStory = storyShows.length > 0;
            const isLatestStep = idx === shown.length - 1;
            const isLatestStory = step.seq === latestStorySeq;
            const versions = step.versions && step.versions.length > 1 ? step.versions : undefined;
            const versionIndex = versions ? versions.findIndex((v) => v.seq === step.seq) : -1;
            const comparing = comparingSeqs.has(step.seq) && versionIndex >= 0;
            const updatesDefaultOpen = prefs.updatesOpen || isLatestStory;
            const updatesOpen = step.seq in openUpdateMap ? openUpdateMap[step.seq]! : updatesDefaultOpen;

            return (
              <article
                key={step.seq}
                data-seq={step.seq}
                ref={(node) => {
                  if (isLatestStep && hasStory) anchorRef.current = node;
                }}
                className="anim-prose-in space-y-3"
              >
                {step.said ? (
                  <div className="flex justify-end">
                    <div
                      data-slot="said-block"
                      data-seq={step.seq}
                      className={cn(
                        "said group/said relative flex max-w-[85%] items-start justify-between gap-2 rounded-lg border px-3.5 py-2.5 text-sm leading-relaxed shadow-[var(--card-shadow)] [background:var(--said-bg)]",
                        editingSeq === step.seq
                          ? "editing-target border-primary ring-2 ring-primary/25"
                          : "border-[var(--said-line)] text-foreground",
                      )}
                    >
                      <span className="said-text min-w-0 whitespace-pre-wrap break-words">{step.said}</span>
                      {step.parent !== null ? (
                        <div className="-me-1 -mt-0.5 flex shrink-0 items-center gap-0.5">
                          {onRewind ? (
                            <Button variant="ghost" size="xs" disabled={!canAct} onClick={() => onRewind(step.parent!)} aria-label={t("rewind_here")} className="said-rewind h-6 shrink-0 px-1.5 text-[11px] text-muted-foreground opacity-80 transition-opacity hover:text-foreground group-hover/said:opacity-100">
                              <RotateCcw className="size-3" aria-hidden="true" />
                              <span>{t("rewind_here")}</span>
                            </Button>
                          ) : null}
                          <Button variant="ghost" size="xs" disabled={!canAct} onClick={() => onEdit(step)} aria-label={t("edit")} className="said-edit h-6 shrink-0 px-1.5 text-[11px] text-muted-foreground opacity-80 transition-opacity hover:text-foreground group-hover/said:opacity-100">
                            <Pencil className="size-3" aria-hidden="true" />
                            <span>{t("edit")}</span>
                          </Button>
                        </div>
                      ) : null}
                    </div>
                  </div>
                ) : null}

                {hasStory ? (
                  <>
                    {turnReasoning?.[step.seq] ? (
                      <ReasoningDisclosure text={turnReasoning[step.seq]!} title={t("reasoning_title")} />
                    ) : null}
                    {!comparing
                      ? storyShows.map((item, sIdx) => {
                          const slotKey = `${step.seq}:${sIdx}`;
                          const text = item.block.type === "text" ? item.block.text : "";
                          const picAsset = illustrations[slotKey];
                          const isDrawing = drawingKeys.has(slotKey);
                          const speechState = speech?.key === slotKey ? speech.status : null;
                          const err = entryErrors[slotKey];
                          const showProseActions = (hasSpeech || hasImage) && Boolean(text.trim());
                          const showForkAction = !isStudio && Boolean(onFork && sIdx === storyShows.length - 1);
                          const showAltAction = !isStudio && Boolean(
                            onGenerateAlternatives && isLatestStory && sIdx === storyShows.length - 1 && step.parent !== null && step.said,
                          );
                          const showTurnActions = showForkAction || showAltAction;

                          return (
                            <div key={sIdx} className="space-y-2.5">
                              <BlockView block={item.block} isStory cast={cast} {...blockProps} />

                              {showProseActions || showTurnActions ? (
                                <div className="flex flex-wrap items-center gap-1.5">
                                  {showProseActions ? (
                                    <div className="prose-actions flex flex-wrap items-center gap-1.5">
                                      {hasSpeech ? (
                                        <Button
                                          variant="ghost"
                                          size="xs"
                                          aria-pressed={speechState !== null}
                                          onClick={() => void handleListen(slotKey, text)}
                                          className="prose-listen text-muted-foreground hover:text-foreground"
                                        >
                                          {speechState === "loading" ? (
                                            <Loader2 className="animate-spin" aria-hidden="true" />
                                          ) : speechState === "playing" ? (
                                            <Square aria-hidden="true" />
                                          ) : (
                                            <Volume2 aria-hidden="true" />
                                          )}
                                          {speechState === "loading"
                                            ? t("listen_loading")
                                            : speechState === "playing"
                                              ? t("listen_stop")
                                              : t("listen")}
                                        </Button>
                                      ) : null}
                                      {hasImage ? (
                                        <Button
                                          variant="ghost"
                                          size="xs"
                                          loading={isDrawing}
                                          disabled={isDrawing}
                                          onClick={() => void handleIllustrate(slotKey, text)}
                                          className="prose-illustrate text-muted-foreground hover:text-foreground"
                                        >
                                          {!isDrawing ? <ImagePlus aria-hidden="true" /> : null}
                                          {isDrawing ? t("illustrate_loading") : t("illustrate")}
                                        </Button>
                                      ) : null}
                                      {err ? (
                                        <small role="alert" className="speech-error text-xs text-destructive">
                                          {err}
                                        </small>
                                      ) : null}
                                    </div>
                                  ) : null}
                                  {showTurnActions ? (
                                    <div data-slot="turn-actions" className="flex flex-wrap items-center gap-1.5">
                                      {showForkAction ? (
                                        <Button
                                          variant="ghost"
                                          size="xs"
                                          data-slot="fork-step-btn"
                                          loading={forkingSeq === step.seq}
                                          disabled={!canAct || forkingSeq !== null}
                                          onClick={() => onFork?.(step.seq)}
                                          className="text-muted-foreground hover:text-foreground"
                                        >
                                          {forkingSeq !== step.seq ? <GitBranch aria-hidden="true" /> : null}
                                          {t("fork_from_step")}
                                        </Button>
                                      ) : null}
                                      {showAltAction ? (
                                        <Button variant="ghost" size="xs" data-slot="alt-replies-btn" loading={generatingAlts} disabled={!canAct || editingSeq !== undefined || generatingAlts || forkingSeq !== null} onClick={() => onGenerateAlternatives?.(step)} className="text-muted-foreground hover:text-foreground">
                                          {!generatingAlts ? <Sparkles aria-hidden="true" /> : null}
                                          {generatingAlts ? t("generating_alternatives") : t("generate_alternatives")}
                                        </Button>
                                      ) : null}
                                    </div>
                                  ) : null}
                                </div>
                              ) : null}

                              {picAsset ? (
                                <div className="prose-picture overflow-hidden rounded-md border border-border bg-secondary/40 shadow-[var(--shadow-sm)]">
                                  <button type="button" data-slot="lightbox-trigger" aria-label={t("illustrate")} onClick={(e) => openLightboxFromElement(e.currentTarget, t("illustrate"))} className="block w-full cursor-zoom-in p-0 text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                                    <AssetImage assetRef={picAsset} alt="" loadingLabel={loadingLabel} failedLabel={failedLabel} className="aspect-[16/10] w-full object-cover" />
                                  </button>
                                </div>
                              ) : null}
                            </div>
                          );
                        })
                      : null}

                    {versions && versionIndex >= 0 ? (
                      <div className="space-y-2.5">
                        <div className="reply-versions flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                          <Button
                            variant="outline"
                            size="xs"
                            aria-label={t("version_prev")}
                            title={t("version_prev")}
                            disabled={!canAct || versionIndex === 0}
                            onClick={() => {
                              const target = versions[versionIndex - 1]?.target;
                              if (target !== undefined) onSwitchVersion(target);
                            }}
                            className="h-7 px-1.5"
                          >
                            <ChevronLeft className="rtl:rotate-180" aria-hidden="true" />
                          </Button>
                          <span className="version-count covel-tabular px-1">
                            {versionIndex + 1} / {versions.length}
                          </span>
                          <Button
                            variant="outline"
                            size="xs"
                            aria-label={t("version_next")}
                            title={t("version_next")}
                            disabled={!canAct || versionIndex === versions.length - 1}
                            onClick={() => {
                              const target = versions[versionIndex + 1]?.target;
                              if (target !== undefined) onSwitchVersion(target);
                            }}
                            className="h-7 px-1.5"
                          >
                            <ChevronRight className="rtl:rotate-180" aria-hidden="true" />
                          </Button>
                          <Button
                            variant={comparing ? "secondary" : "ghost"}
                            size="xs"
                            aria-pressed={comparing}
                            onClick={() => toggleCompare(step.seq)}
                            className="version-compare-toggle"
                          >
                            <Columns2 aria-hidden="true" />
                            {t("version_compare")}
                          </Button>
                        </div>

                        {comparing ? (
                          <div className="version-compare grid grid-cols-1 gap-3 md:grid-cols-2">
                            {versions.map((v, vIdx) => {
                              const active = v.seq === step.seq;
                              const showSaid = new Set(versions.map((item) => item.said ?? "")).size > 1;
                              return (
                                <div
                                  key={v.seq}
                                  className={cn(
                                    "version-card flex flex-col gap-2.5 rounded-md border p-3.5 shadow-[var(--shadow-sm)]",
                                    active ? "active border-primary/60 bg-card" : "border-border bg-secondary/50",
                                  )}
                                >
                                  <div className="version-card-head flex items-center justify-between gap-2 border-b border-border pb-2">
                                    <strong className="text-xs font-semibold text-foreground">
                                      {t("version_label", { count: vIdx + 1 })}
                                    </strong>
                                    {active ? (
                                      <Badge variant="default">{t("current")}</Badge>
                                    ) : (
                                      <Button
                                        variant="secondary"
                                        size="xs"
                                        disabled={!canAct}
                                        onClick={() => onSwitchVersion(v.target)}
                                      >
                                        {t("version_use")}
                                      </Button>
                                    )}
                                  </div>
                                  {showSaid && v.said ? (
                                    <p className="version-said rounded-sm bg-[var(--said-bg)] px-2.5 py-1.5 text-xs text-foreground">
                                      {v.said}
                                    </p>
                                  ) : null}
                                  <div className="version-card-body space-y-2.5">
                                    {v.texts.map((txt, ti) => (
                                      <Prose
                                        key={ti}
                                        text={txt}
                                        cast={cast}
                                        loadingLabel={loadingLabel}
                                        failedLabel={failedLabel}
                                      />
                                    ))}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        ) : null}
                      </div>
                    ) : null}

                    {updateShows.length > 0 ? (
                      <Collapsible
                        open={updatesOpen}
                        onOpenChange={(open) => setOpenUpdateMap((prev) => ({ ...prev, [step.seq]: open }))}
                        className="turn-updates rounded-md border border-border/80 bg-secondary/35"
                      >
                        <CollapsibleTrigger className="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground">
                          <span>{t("turn_updates", { count: updateShows.length })}</span>
                          <ChevronDown
                            className={cn(
                              "size-3.5 transition-transform duration-[var(--dur-fast)]",
                              updatesOpen && "rotate-180",
                            )}
                            aria-hidden="true"
                          />
                        </CollapsibleTrigger>
                        <CollapsibleContent>
                          <div className="turn-updates-body space-y-2.5 border-t border-border/70 px-3 py-2.5">
                            {updateShows.map((u, ui) => (
                              <BlockView key={ui} block={u.block} {...blockProps} />
                            ))}
                          </div>
                        </CollapsibleContent>
                      </Collapsible>
                    ) : null}
                  </>
                ) : (
                  <div className="space-y-2.5">
                    {visible.map((item, vi) => (
                      <BlockView key={vi} block={item.block} isStory={item.story} cast={cast} {...blockProps} />
                    ))}
                  </div>
                )}
              </article>
            );
          })}

          {/* Live area: aria-live="off" so screen readers announce finished replies once instead of every chunk. */}
          <div className="live space-y-3" aria-live="off">
            {pendingSaid ? (
              <div className="flex justify-end">
                <p data-slot="said-block" className="said said-text max-w-[85%] rounded-lg border border-[var(--said-line)] [background:var(--said-bg)] px-3.5 py-2.5 text-sm leading-relaxed text-foreground opacity-85">
                  {pendingSaid}
                </p>
              </div>
            ) : null}
            {busy ? (
              <>
                {reasoning ? (
                  <ReasoningDisclosure text={reasoning} title={t(streaming ? "reasoning_streaming" : "reasoning_title")} streaming={streaming} />
                ) : null}
                {preview && prefs.streamText ? (
                  isStudio ? (
                    <div className="rounded-md border border-border/75 bg-secondary/25 px-3.5 py-2.5 text-xs leading-relaxed text-muted-foreground">
                      <Prose
                        text={preview}
                        streaming
                        cast={cast}
                        loadingLabel={loadingLabel}
                        failedLabel={failedLabel}
                        className="text-xs leading-relaxed text-muted-foreground"
                      />
                    </div>
                  ) : (
                    <Prose
                      text={preview}
                      streaming={streaming}
                      cast={cast}
                      loadingLabel={loadingLabel}
                      failedLabel={failedLabel}
                    />
                  )
                ) : null}
                {!streaming || !preview || !prefs.streamText ? (
                  <div className="waiting flex items-center gap-2.5 py-1 text-xs text-muted-foreground">
                    <div className="covel-working-bar h-0.5 w-16 rounded-full" aria-hidden="true" />
                    <span>{t(statusKey)}</span>
                  </div>
                ) : null}
              </>
            ) : null}
          </div>
        </div>
      </div>

      {showToEnd ? (
        <Button
          variant="secondary"
          size="sm"
          onClick={jumpToEnd}
          className="to-end absolute bottom-3 left-1/2 z-[var(--z-sticky)] -translate-x-1/2 rounded-full border-border bg-popover/95 px-3.5 shadow-[var(--shadow-md)] backdrop-blur-sm"
        >
          <ArrowDown aria-hidden="true" />
          {t("to_end")}
        </Button>
      ) : null}
    </div>
  );
}
