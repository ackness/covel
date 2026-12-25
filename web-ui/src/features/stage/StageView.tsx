import { ChevronLeft, ChevronRight, FastForward, History, Play, Square } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ShownStep, ViewBlock, WorldInfo } from "@/api/client.ts";
import { AssetImage } from "@/components/AssetImage.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog.tsx";
import { ScrollArea } from "@/components/ui/scroll-area.tsx";
import { useReadingPrefs } from "@/hooks/use-reading-prefs.ts";
import { castFromScene, parseDialogue, parseInline, type DialogueLine } from "@/lib/headless.ts";
import { cn } from "@/lib/utils";
import { useApp } from "@/state/app.tsx";
import { renderInline } from "@/features/story/Prose.tsx";

type CardBlock = Extract<ViewBlock["block"], { type: "card" }>;

const norm = (name: string) => name.trim().replace(/\s+/g, " ").toLowerCase();
const storyTextOf = (step: ShownStep) =>
  step.shows
    .filter((s): s is { block: { type: "text"; text: string }; story: true } => s.story && s.block.type === "text")
    .map((s) => s.block.text)
    .join("\n\n");
const autoDelayMs = (line: DialogueLine) => Math.min(4000, Math.max(950, 650 + line.text.length * 28));

export type StageViewProps = {
  world: WorldInfo | undefined;
  scene: readonly ViewBlock[];
  steps: readonly ShownStep[];
  preview: string;
  screenGen: number;
};

/** Atmospheric visual-novel stage: crossfading backdrop, spotlighted cast portraits, line-by-line reader, auto-play, and history dialog. */
export function StageView({ world, scene, steps, preview, screenGen }: StageViewProps) {
  const { openOverlays, t } = useApp();
  const { prefs } = useReadingPrefs();

  const [historyOpen, setHistoryOpen] = useState(false);
  const [auto, setAuto] = useState(false);
  const [cursor, setCursor] = useState<{ key: string; index: number }>({ key: "", index: 0 });
  const historyEndRef = useRef<HTMLDivElement | null>(null);

  const sceneCards = useMemo(
    () => scene.filter((v): v is ViewBlock & { block: CardBlock } => v.block.type === "card").map((v) => v.block),
    [scene],
  );
  const cast = useMemo(() => castFromScene(sceneCards.map((block) => ({ plugin: "", block }))), [sceneCards]);
  const showPreview = Boolean(preview && prefs.streamText);

  const latest = useMemo<{ seq: number; text: string; streaming: boolean }>(() => {
    if (showPreview) return { seq: -2, text: preview, streaming: true };
    for (let i = steps.length - 1; i >= 0; i--) {
      const text = storyTextOf(steps[i]!);
      if (text) return { seq: steps[i]!.seq, text, streaming: false };
    }
    return { seq: -1, text: "", streaming: false };
  }, [showPreview, preview, steps]);

  const lines = useMemo(
    () => (latest.text ? parseDialogue(latest.text, cast, latest.streaming) : []),
    [latest.text, cast, latest.streaming],
  );

  /* Scope line index to `(screenGen, seq)` so new story turns start at line 0 while hidden preview chunks never reset it. */
  const turnKey = `${screenGen}:${latest.seq >= 0 ? latest.seq : "live"}`;
  const rawIndex = cursor.key === turnKey ? cursor.index : 0;
  const lineIndex = lines.length > 0 ? Math.min(rawIndex, lines.length - 1) : 0;
  const atStart = lineIndex <= 0;
  const atEnd = lines.length === 0 || lineIndex >= lines.length - 1;
  const current = lines[lineIndex];

  /* Reset auto-play & close History whenever full screen resets (undo / branch switch). */
  const prevGenRef = useRef(screenGen);
  useEffect(() => {
    if (prevGenRef.current !== screenGen) {
      prevGenRef.current = screenGen;
      setAuto(false);
      setHistoryOpen(false);
    }
  }, [screenGen]);

  /* Auto-play line-by-line timer (never triggered by hidden preview chunks when streamText is OFF). */
  useEffect(() => {
    if (!auto || historyOpen || atEnd || !current) return;
    const timer = setTimeout(() => {
      setCursor((prev) => {
        const cur = prev.key === turnKey ? prev.index : 0;
        const next = Math.min(lines.length - 1, cur + 1);
        if (next >= lines.length - 1 && !showPreview) setAuto(false);
        return { key: turnKey, index: next };
      });
    }, autoDelayMs(current));
    return () => clearTimeout(timer);
  }, [auto, historyOpen, atEnd, current, lines.length, showPreview, turnKey]);

  const stepBy = useCallback(
    (delta: number) => {
      setAuto(false);
      setCursor({ key: turnKey, index: Math.max(0, Math.min(lines.length - 1, lineIndex + delta)) });
    },
    [lineIndex, lines.length, turnKey],
  );

  const skipAll = useCallback(() => {
    setAuto(false);
    if (lines.length > 0) setCursor({ key: turnKey, index: lines.length - 1 });
  }, [lines.length, turnKey]);

  const toggleAuto = useCallback(() => {
    setAuto((prev) => {
      if (prev) return false;
      if (lines.length > 1 && lineIndex >= lines.length - 1) {
        setCursor({ key: turnKey, index: 0 });
      }
      return true;
    });
  }, [lineIndex, lines.length, turnKey]);

  /* Keyboard shortcuts gated strictly by `openOverlays === 0` and non-input focus. */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
      if (openOverlays > 0 || historyOpen) return;
      const activeEl = document.activeElement;
      if (activeEl?.matches("input, textarea, select, [contenteditable]")) return;
      if (event.key === "ArrowRight" || ((event.key === " " || event.key === "Enter") && activeEl?.tagName !== "BUTTON")) {
        if (lineIndex < lines.length - 1) {
          event.preventDefault();
          stepBy(1);
        }
      } else if (event.key === "ArrowLeft" && lineIndex > 0) {
        event.preventDefault();
        stepBy(-1);
      } else if (event.key === "Escape" && lineIndex < lines.length - 1) {
        event.preventDefault();
        skipAll();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [openOverlays, historyOpen, lineIndex, lines.length, stepBy, skipAll]);

  useEffect(() => {
    if (historyOpen) {
      requestAnimationFrame(() => historyEndRef.current?.scrollIntoView({ block: "end" }));
    }
  }, [historyOpen]);

  const placeCard = sceneCards[0];
  const castCards = sceneCards.slice(1);
  const activeSpeaker = current?.speaker ? norm(current.speaker) : "";
  const hasMatch = activeSpeaker !== "" && castCards.some((c) => norm(c.title) === activeSpeaker);
  const bgRef = placeCard?.image ?? world?.cover;
  const meta = placeCard
    ? [placeCard.title, ...placeCard.rows.map((r) => r.value)].filter(Boolean).join(" \u00b7 ")
    : world?.title ?? "";

  const loadingLabel = t("asset_loading");
  const failedLabel = t("asset_failed");

  const historyEntries = useMemo(() => {
    if (!historyOpen) return [];
    const out: ({ kind: "said"; text: string } | { kind: "line"; speaker?: string; text: string } | { kind: "note"; text: string })[] = [];
    for (const step of steps) {
      if (step.said) out.push({ kind: "said", text: step.said });
      const story = storyTextOf(step);
      if (story) {
        for (const item of parseDialogue(story, cast)) {
          out.push({ kind: "line", speaker: item.speaker, text: item.text });
        }
      }
      for (const s of step.shows) {
        if (!s.story && s.block.type === "text") out.push({ kind: "note", text: s.block.text });
      }
    }
    return out;
  }, [historyOpen, steps, cast]);

  return (
    <div className="stage-view @container/stage relative flex min-h-[24rem] flex-1 flex-col justify-between overflow-hidden rounded-lg border border-border bg-card shadow-[var(--shadow-md)]">
      {/* Crossfading Stage Backdrop */}
      <div className="stage-backdrop pointer-events-none absolute inset-0 z-0 overflow-hidden" aria-hidden="true">
        {bgRef ? (
          <AssetImage
            key={bgRef}
            assetRef={bgRef}
            alt=""
            loadingLabel={loadingLabel}
            failedLabel={failedLabel}
            className="stage-bg anim-backdrop size-full object-cover"
          />
        ) : null}
        <div className="stage-scrim absolute inset-0 bg-gradient-to-b from-black/55 via-black/25 to-black/82" />
      </div>

      {/* Stage Header */}
      <div className="stage-head relative z-10 flex flex-wrap items-center justify-between gap-2 px-4 py-3">
        {meta ? (
          <span className="stage-meta max-w-full truncate rounded-full border border-white/15 bg-black/45 px-3 py-1 text-xs font-medium text-white backdrop-blur-sm">
            {meta}
          </span>
        ) : (
          <span />
        )}
        <div className="stage-head-actions flex items-center gap-1.5">
          <Button
            variant="secondary"
            size="xs"
            data-action="auto"
            aria-pressed={auto}
            onClick={toggleAuto}
            className={cn(
              "stage-btn border-white/20 bg-black/50 text-white backdrop-blur-sm hover:bg-black/70",
              auto && "border-primary bg-primary text-primary-foreground hover:bg-primary/90",
            )}
          >
            {auto ? <Square aria-hidden="true" /> : <Play aria-hidden="true" />}
            {t("stage_auto")}
          </Button>
          <Button
            variant="secondary"
            size="xs"
            data-action="history"
            onClick={() => {
              setAuto(false);
              setHistoryOpen(true);
            }}
            className="stage-btn border-white/20 bg-black/50 text-white backdrop-blur-sm hover:bg-black/70"
          >
            <History aria-hidden="true" />
            {t("stage_history")}
          </Button>
        </div>
      </div>

      {/* Cast Portraits Lineup */}
      <div className="stage-cast relative z-10 flex flex-1 flex-wrap items-end justify-center gap-4 px-4 pt-2 @md/stage:gap-8">
        {castCards.map((card) => {
          const expr = card.rows[0]?.value;
          const speakerState = hasMatch ? (norm(card.title) === activeSpeaker ? "active" : "dim") : "idle";
          const monogram = (
            <div
              aria-hidden="true"
              className="stage-monogram flex aspect-[3/4] w-28 items-center justify-center rounded-md border border-white/15 bg-black/45 text-2xl font-semibold text-white/85 backdrop-blur-sm @md/stage:w-36"
            >
              {card.title.slice(0, 1).toUpperCase()}
            </div>
          );

          return (
            <figure
              key={card.title}
              data-speaker={speakerState}
              className={cn(
                "stage-actor anim-portrait flex flex-col items-center gap-1.5",
                speakerState === "active" && "scale-[1.05] opacity-100",
                speakerState === "dim" && "scale-95 opacity-55 brightness-75",
                speakerState === "idle" && "opacity-95",
              )}
            >
              {card.image ? (
                <AssetImage
                  assetRef={card.image}
                  alt={card.title}
                  loadingLabel={loadingLabel}
                  failedLabel={failedLabel}
                  className="stage-portrait h-44 w-32 object-contain object-bottom drop-shadow-[0_12px_24px_rgba(0,0,0,0.48)] @md/stage:h-60 @md/stage:w-44"
                  fallback={monogram}
                />
              ) : (
                monogram
              )}
              <figcaption className="stage-actor-tag flex items-center gap-1.5 rounded-full border border-white/15 bg-black/65 px-2.5 py-0.5 text-[11px] text-white backdrop-blur-sm">
                <span className="stage-actor-name font-medium">{card.title}</span>
                {expr ? <span className="stage-actor-expr text-white/75">{expr}</span> : null}
              </figcaption>
            </figure>
          );
        })}
      </div>

      {/* Stage Reader Box */}
      <div className="stage-reader relative z-10 space-y-2.5 bg-gradient-to-t from-black/88 via-black/78 to-transparent px-4 pb-4 pt-5">
        <div
          role={atEnd ? undefined : "button"}
          tabIndex={atEnd ? undefined : 0}
          onClick={() => !atEnd && stepBy(1)}
          onKeyDown={(e) => {
            if (!atEnd && (e.key === "Enter" || e.key === " ")) {
              e.preventDefault();
              stepBy(1);
            }
          }}
          className={cn(
            "stage-box rounded-lg border border-white/20 bg-black/78 px-4 py-3.5 text-white shadow-[var(--shadow-md)] backdrop-blur-md transition-colors",
            !atEnd && "cursor-pointer hover:border-white/35",
          )}
        >
          {current?.speaker ? (
            <div className="stage-speaker mb-1.5 inline-block rounded-sm bg-primary px-2 py-0.5 text-xs font-semibold tracking-tight text-primary-foreground shadow-[var(--shadow-sm)]">
              {current.speaker}
            </div>
          ) : null}
          <p className="stage-line-text min-h-[3.2rem] font-[family-name:var(--story-font,var(--serif))] text-[length:var(--story-size,1.0625rem)] leading-[var(--story-leading,1.72)] text-white [&_em]:text-amber-200">
            {current ? renderInline(parseInline(current.text, showPreview && atEnd)) : t("stage_empty")}
            {showPreview && atEnd ? <span className="covel-caret" aria-hidden="true" /> : null}
          </p>
        </div>

        <div className="stage-controls flex flex-wrap items-center justify-end gap-2">
          {lines.length > 1 ? (
            <span className="stage-progress covel-tabular me-auto text-xs text-white/80">
              {lineIndex + 1} / {lines.length}
            </span>
          ) : null}
          <Button
            variant="secondary"
            size="xs"
            data-action="prev"
            disabled={atStart}
            onClick={() => stepBy(-1)}
            className="stage-btn border-white/20 bg-black/55 text-white hover:bg-black/75"
          >
            <ChevronLeft aria-hidden="true" />
            {t("stage_prev")}
          </Button>
          <Button
            variant="secondary"
            size="xs"
            data-action="next"
            disabled={atEnd}
            onClick={() => stepBy(1)}
            className="stage-btn border-white/20 bg-black/55 text-white hover:bg-black/75"
          >
            {t("stage_next")}
            <ChevronRight aria-hidden="true" />
          </Button>
          {!atEnd ? (
            <Button
              variant="secondary"
              size="xs"
              data-action="skip"
              onClick={skipAll}
              className="stage-btn border-white/20 bg-black/55 text-white hover:bg-black/75"
            >
              <FastForward aria-hidden="true" />
              {t("stage_skip")}
            </Button>
          ) : null}
        </div>
      </div>

      {/* Stage History Dialog (automatically tracked by useTrackOverlay inside DialogContent) */}
      <Dialog open={historyOpen} onOpenChange={setHistoryOpen}>
        {historyOpen ? (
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
                        <div key={idx} className="stage-history-said rounded-md border border-[var(--said-line)] bg-[var(--said-bg)] px-3 py-2 text-sm text-foreground">
                          {item.text}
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
        ) : null}
      </Dialog>
    </div>
  );
}
