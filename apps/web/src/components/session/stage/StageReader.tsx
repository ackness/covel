/**
 * Reads a new story one line at a time, like a visual novel's text box: a
 * nameplate for dialogue, progress, and a marker when more follows. It heads
 * the decision panel, so choices and input stay available at every line;
 * "Show all" or Escape switches to the whole story.
 *
 * It also reads a story still being written. Then the last line waits for
 * the next one instead of finishing, and a revision starts again at the
 * first line.
 */
import { clsx } from "clsx";
import { ChevronDown } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { Markdown } from "@/components/ui/markdown.js";
import type { StreamMessage } from "@/stores/session-store.js";
import {
  readerPageDelayMs,
  storyReaderUnits,
} from "./stage-dialogue-selectors.js";

export interface StageReaderProps {
  readonly sessionId?: string;
  readonly message: Pick<StreamMessage, "id" | "content" | "segments">;
  readonly autoPlay: boolean;
  readonly reducedMotion?: boolean;
  /** The speaking character of the current line, or undefined. */
  readonly onSpeakerChange?: (characterId: string | undefined) => void;
  /** The player read past the last line or asked for the whole story. */
  readonly onFinish: () => void;
  /** The current page, when the parent keeps it across remounts. */
  readonly index?: number;
  readonly onIndexChange?: (index: number) => void;
  /** More lines are coming: the last line waits instead of finishing. */
  readonly writing?: boolean;
  /** What was shown is void and the model is writing it again. */
  readonly revising?: boolean;
}

const NEXT_KEYS = new Set([" ", "Enter", "ArrowRight", "PageDown"]);
const PREVIOUS_KEYS = new Set(["ArrowLeft", "PageUp"]);

/** Keys typed into a field or pressed on a control belong to that element. */
function ownsKeys(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      ["INPUT", "TEXTAREA", "SELECT", "BUTTON", "A"].includes(target.tagName))
  );
}

export function StageReader({
  sessionId,
  message,
  autoPlay,
  reducedMotion = false,
  onSpeakerChange,
  onFinish,
  index: controlledIndex,
  onIndexChange,
  writing = false,
  revising = false,
}: StageReaderProps): ReactElement | null {
  const { t } = useTranslation();
  const units = useMemo(() => storyReaderUnits(message), [message]);
  const [ownIndex, setOwnIndex] = useState(0);
  const pending = writing || revising;
  const index = Math.max(
    0,
    Math.min(controlledIndex ?? ownIndex, units.length - 1),
  );
  const setIndex = (value: number) => {
    setOwnIndex(value);
    onIndexChange?.(value);
  };
  const unit = units[index];
  const last = index >= units.length - 1;

  // Asking for the next line while it is still being written shows it as
  // soon as it arrives.
  const [asked, setAsked] = useState(false);
  const advanceButtonRef = useRef<HTMLButtonElement>(null);

  // Handlers read the latest position without re-subscribing every page.
  const latest = useRef({ index, last, pending, onFinish, setIndex });
  latest.current = { index, last, pending, onFinish, setIndex };
  const next = () => {
    if (!latest.current.last) latest.current.setIndex(latest.current.index + 1);
    // The last line of a story still being written waits for the next one.
    else if (latest.current.pending) setAsked(true);
    else latest.current.onFinish();
  };
  const previous = () => {
    setAsked(false);
    latest.current.setIndex(Math.max(0, latest.current.index - 1));
  };

  useEffect(() => {
    if (!asked || last) return;
    setAsked(false);
    latest.current.setIndex(index + 1);
  }, [asked, last, index]);
  // A revision starts again at the first line; nothing was asked of it yet.
  useEffect(() => {
    if (revising) setAsked(false);
  }, [revising]);

  useEffect(() => {
    if (units.length === 0 && !pending) onFinish();
  }, [units.length, pending, onFinish]);

  useEffect(() => {
    onSpeakerChange?.(unit?.speakerId);
  }, [unit?.speakerId, onSpeakerChange]);
  useEffect(() => () => onSpeakerChange?.(undefined), [onSpeakerChange]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.repeat ||
        event.isComposing ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        // The advance button fills the reader box, so a click leaves focus
        // on it; the reader's own keys still apply there.
        (ownsKeys(event.target) && event.target !== advanceButtonRef.current)
      )
        return;
      if (NEXT_KEYS.has(event.key)) next();
      else if (PREVIOUS_KEYS.has(event.key)) previous();
      else if (event.key === "Escape") latest.current.onFinish();
      else return;
      event.preventDefault();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    if (!autoPlay || !unit || (last && pending)) return;
    const timer = setTimeout(next, readerPageDelayMs(unit.text));
    return () => clearTimeout(timer);
  }, [autoPlay, index, unit, last, pending]);

  const status = revising
    ? t("session.draftRevising")
    : writing
      ? t("session.draftWriting")
      : undefined;
  if (!unit && !status) return null;
  return (
    <section
      className="border-b border-border/50 px-4 pt-5 pb-2.5"
      data-testid="stage-reader"
      aria-label={t("stage.readerLabel")}
    >
      <div className="relative">
        {unit?.speaker && (
          <span
            data-testid="stage-reader-speaker"
            className="ui-stage-panel ui-stage-nameplate absolute -top-3.5 left-3 z-1 rounded-(--radius-card) px-3 py-0.5 text-sm font-semibold"
          >
            {unit.speaker}
          </span>
        )}
        <div
          data-testid="stage-reader-box"
          data-speaking={Boolean(unit?.speaker) || undefined}
          onClick={(event) => {
            if (
              event.target === advanceButtonRef.current ||
              ownsKeys(event.target) ||
              window.getSelection()?.toString()
            ) {
              return;
            }
            next();
          }}
          className="ui-stage-reader-box relative min-h-24 cursor-pointer rounded-(--radius-card) px-4 pt-5 pb-6 text-left has-[>button:focus-visible]:outline-2 has-[>button:focus-visible]:outline-offset-2 has-[>button:focus-visible]:outline-(--accent-primary)"
        >
          <button
            ref={advanceButtonRef}
            type="button"
            data-testid="stage-reader-advance"
            aria-label={
              last && !pending
                ? t("stage.readerShowAll")
                : t("stage.nextParagraph")
            }
            onClick={next}
            className="absolute inset-0 z-0 cursor-pointer rounded-(--radius-card) focus-visible:outline-none"
          />
          <div aria-live="polite" className="relative z-1">
            {!unit && (
              <p className="ui-eyebrow animate-pulse text-sm text-muted-foreground">
                {status}
              </p>
            )}
            {unit && (
              <div
                key={index}
                data-testid="stage-reader-line"
                data-narration={unit.narration || undefined}
                className={clsx(
                  "ui-stage-reader-text",
                  unit.narration && "text-muted-foreground",
                  !reducedMotion && "ui-stage-line",
                )}
              >
                <Markdown themeSessionId={sessionId} themePart="dialogue">
                  {unit.text}
                </Markdown>
              </div>
            )}
          </div>
          {unit && !last && (
            <ChevronDown
              aria-hidden="true"
              className="ui-stage-next-hint pointer-events-none absolute right-4 bottom-3 z-1 h-4 w-4 text-(--accent-primary)"
            />
          )}
        </div>
        <nav
          aria-label={t("stage.readerNavigation", "Story navigation")}
          data-covel-host-controls=""
          className="mt-2 flex items-center justify-between gap-2 px-0.5 text-xs text-muted-foreground"
        >
          <div className="flex min-w-0 items-center gap-2.5">
            {units.length > 1 && (
              <span
                data-testid="stage-reader-progress"
                className="tabular-nums opacity-85"
              >
                {t("stage.readerProgress", {
                  current: index + 1,
                  total: units.length,
                })}
              </span>
            )}
            {unit && status && (
              <span
                role="status"
                data-testid="stage-reader-status"
                className="animate-pulse"
              >
                {status}
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {index > 0 && (
              <button
                type="button"
                className="ui-stage-nav-btn"
                onClick={previous}
              >
                {t("stage.previousParagraph")}
              </button>
            )}
            <button
              type="button"
              className="ui-stage-nav-btn"
              data-testid="stage-reader-show-all"
              onClick={onFinish}
            >
              {t("stage.readerShowAll")}
            </button>
          </div>
        </nav>
      </div>
    </section>
  );
}
