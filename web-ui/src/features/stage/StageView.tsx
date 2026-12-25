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

/**
 * Full-canvas visual-novel stage driven 100% by theme `--stage-*` CSS tokens and stable `data-slot` hooks:
 * widescreen backdrop, tall cast portraits anchored to the dialogue frame, line-by-line reader, auto-play, and history dialog.
 */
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

  const hudBtnClass =
    "stage-btn border-[var(--stage-hud-border)] [background:var(--stage-hud-bg)] text-[var(--stage-hud-text)] [backdrop-filter:var(--stage-hud-blur)] hover:border-[var(--line-strong)] hover:opacity-95";

  return (
    <div
      data-slot="stage"
      className="stage-view @container/stage relative flex min-h-[24rem] w-full flex-1 flex-col justify-between overflow-hidden rounded-[var(--stage-radius)] border border-[var(--stage-border)] bg-[var(--ground)] shadow-[var(--card-shadow)]"
    >
      {/* Full-Canvas Crossfading Stage Viewport & Backdrop */}
      <div
        data-slot="stage-viewport"
        className="stage-backdrop pointer-events-none absolute inset-0 z-0 overflow-hidden"
        aria-hidden="true"
      >
        {bgRef ? (
          <AssetImage
            key={bgRef}
            assetRef={bgRef}
            alt=""
            data-slot="stage-backdrop"
            loadingLabel={loadingLabel}
            failedLabel={failedLabel}
            className="stage-bg anim-backdrop size-full object-cover"
          />
        ) : null}
        <div className="stage-scrim absolute inset-0 [background:var(--stage-scrim)]" />
      </div>

      {/* Stage Topbar HUD */}
      <div
        data-slot="stage-topbar"
        className="stage-head relative z-10 flex flex-wrap items-center justify-between gap-2 px-3.5 py-3 sm:px-5"
      >
        {meta ? (
          <span className="stage-meta max-w-full truncate rounded-[var(--radius-sm)] border border-[var(--stage-hud-border)] [background:var(--stage-hud-bg)] px-3 py-1 text-xs font-medium text-[var(--stage-hud-text)] [backdrop-filter:var(--stage-hud-blur)]">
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
              hudBtnClass,
              auto && "border-transparent [background:var(--stage-speaker-bg)] text-[var(--stage-speaker-text)]",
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
            className={hudBtnClass}
          >
            <History aria-hidden="true" />
            {t("stage_history")}
          </Button>
        </div>
      </div>

      {/* Tall Visual-Novel Cast Lineup Anchored Cleanly Along the Dialogue Frame */}
      <div
        data-slot="stage-cast"
        className="stage-cast relative z-10 -mb-2 flex min-h-0 flex-1 flex-wrap items-end justify-center gap-4 px-4 pt-2 @md/stage:gap-10"
      >
        {castCards.map((card) => {
          const expr = card.rows[0]?.value;
          const speakerState = hasMatch ? (norm(card.title) === activeSpeaker ? "active" : "dim") : "idle";
          const monogram = (
            <div
              aria-hidden="true"
              className="stage-monogram flex aspect-[3/4] h-[clamp(11rem,32vh,20rem)] items-center justify-center rounded-[var(--radius)] border border-[var(--stage-hud-border)] [background:var(--stage-hud-bg)] text-3xl font-semibold text-[var(--stage-hud-text)] [backdrop-filter:var(--stage-hud-blur)]"
            >
              {card.title.slice(0, 1).toUpperCase()}
            </div>
          );

          return (
            <figure
              key={card.title}
              data-slot="stage-actor"
              data-speaker={speakerState}
              className={cn(
                "stage-actor anim-portrait relative flex flex-col items-center",
                speakerState === "active" && "z-10 scale-[1.04] opacity-100",
                speakerState === "dim" && "scale-[0.95] opacity-60 brightness-75",
                speakerState === "idle" && "opacity-95",
              )}
            >
              {card.image ? (
                <AssetImage
                  assetRef={card.image}
                  alt={card.title}
                  data-slot="stage-portrait"
                  loadingLabel={loadingLabel}
                  failedLabel={failedLabel}
                  className="stage-portrait h-[clamp(13rem,42vh,26rem)] w-auto max-w-[42vw] object-contain object-bottom drop-shadow-[0_14px_28px_rgba(0,0,0,0.42)] @md/stage:max-w-[22rem]"
                  fallback={monogram}
                />
              ) : (
                monogram
              )}
              <figcaption
                data-slot="stage-nameplate"
                className={cn(
                  "stage-actor-tag relative z-10 -mt-5 mb-2 flex items-center gap-1.5 rounded-[var(--radius-sm)] border px-2.5 py-0.5 text-[11px] [backdrop-filter:var(--stage-hud-blur)]",
                  speakerState === "active"
                    ? "border-transparent [background:var(--stage-speaker-bg)] text-[var(--stage-speaker-text)] shadow-[var(--shadow-sm)]"
                    : "border-[var(--stage-hud-border)] [background:var(--stage-hud-bg)] text-[var(--stage-hud-text)]",
                )}
              >
                <span className="stage-actor-name font-medium">{card.title}</span>
                {expr ? <span className="stage-actor-expr opacity-80">{expr}</span> : null}
              </figcaption>
            </figure>
          );
        })}
      </div>

      {/* Theme-Driven Visual-Novel Dialogue Box & Controls */}
      <div className="stage-reader relative z-20 px-3 pb-3 pt-2 sm:px-5 sm:pb-4">
        <div
          data-slot="stage-dialogue"
          className="stage-box mx-auto w-full max-w-4xl rounded-[var(--stage-box-radius)] border border-[var(--stage-box-border)] [background:var(--stage-box-bg)] px-4 py-3.5 text-[var(--stage-box-text)] shadow-[var(--stage-box-shadow)] [backdrop-filter:var(--stage-box-blur)] sm:px-5 sm:py-4"
        >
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
            className={cn("min-w-0", !atEnd && "cursor-pointer")}
          >
            {current?.speaker ? (
              <div
                data-slot="stage-speaker"
                className="stage-speaker mb-2 inline-block rounded-[var(--radius-sm)] [background:var(--stage-speaker-bg)] px-2.5 py-0.5 text-xs font-semibold tracking-tight text-[var(--stage-speaker-text)] shadow-[var(--shadow-sm)]"
              >
                {current.speaker}
              </div>
            ) : null}
            <p className="stage-line-text min-h-[3.5rem] font-[family-name:var(--story-font,var(--serif))] text-[length:var(--story-size,1.0625rem)] leading-[var(--story-leading,1.76)] text-[var(--stage-box-text)] [&_em]:text-[var(--em-color)]">
              {current ? renderInline(parseInline(current.text, showPreview && atEnd)) : t("stage_empty")}
              {showPreview && atEnd ? <span className="covel-caret" aria-hidden="true" /> : null}
            </p>
          </div>

          <div
            data-slot="stage-controls"
            className="stage-controls mt-2.5 flex flex-wrap items-center justify-end gap-2 border-t border-[var(--stage-hud-border)]/70 pt-2.5"
          >
            {lines.length > 1 ? (
              <span className="stage-progress covel-tabular me-auto text-xs text-[var(--muted)]">
                {lineIndex + 1} / {lines.length}
              </span>
            ) : null}
            <Button
              variant="secondary"
              size="xs"
              data-action="prev"
              disabled={atStart}
              onClick={() => stepBy(-1)}
              className={hudBtnClass}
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
              className={hudBtnClass}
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
                className={hudBtnClass}
              >
                <FastForward aria-hidden="true" />
                {t("stage_skip")}
              </Button>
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
                      <div key={idx} className="stage-history-said rounded-md border border-[var(--said-line)] [background:var(--said-bg)] px-3 py-2 text-sm text-foreground">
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
      </Dialog>
    </div>
  );
}
