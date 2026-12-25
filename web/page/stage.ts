import type { ShownStep, ViewBlock } from "../messages.ts";
import { attachAssetImage, isAssetId } from "./assets.ts";
import { castFromScene, parseDialogue, type DialogueLine } from "./dialogue.ts";
import { el } from "./dom.ts";
import { parseInline, type Inline } from "./format.ts";
import { readReadingPrefs } from "./reading.ts";
import { t, type WorldInfo } from "./start.ts";

type CardBlock = Extract<ViewBlock["block"], { type: "card" }>;

const norm = (name: string) => name.trim().replace(/\s+/g, " ").toLowerCase();
const inlineNodes = (nodes: Inline[]) =>
  nodes.map((n) => (typeof n === "string" ? n : n.type === "br" ? el("br") : el(n.type, { textContent: n.text })));
const storyTextOf = (step: ShownStep) =>
  step.shows.filter((s): s is { block: { type: "text"; text: string }; story: true } => s.story && s.block.type === "text").map((s) => s.block.text).join("\n\n");
const autoDelayMs = (line: DialogueLine) => Math.min(4000, Math.max(950, 650 + line.text.length * 28));

/** Visual-novel stage view: backdrop, cast portraits with speaker highlight, line-by-line reader, auto-play and history. */
export function createStage(options: { world: WorldInfo | undefined; signal: AbortSignal }) {
  const { world, signal } = options;
  const root = el("div", { className: "stage-view", hidden: true });
  const historyBody = el("div", { className: "stage-history-body" });
  const historyDialog: HTMLDialogElement = el(
    "dialog",
    { className: "stage-history", ariaLabel: t("stage_history"), onclick: (e) => e.target === historyDialog && historyDialog.close() },
    el(
      "div",
      { className: "stage-history-inner" },
      el("div", { className: "drawer-head" }, el("h2", { textContent: t("stage_history") }), el("button", { type: "button", textContent: t("close"), onclick: () => historyDialog.close() })),
      historyBody,
    ),
  );

  let active = false;
  let sceneCards: CardBlock[] = [];
  let steps: ShownStep[] = [];
  let preview = "";
  let lines: DialogueLine[] = [];
  let lineIndex = 0;
  let lastStorySeq = -1;
  let auto = false;
  let autoTimer: ReturnType<typeof setTimeout> | undefined;
  let renderAbort: AbortController | undefined;

  const currentCast = () => castFromScene(sceneCards.map((block) => ({ plugin: "", block })));
  const clearAutoTimer = () => { if (autoTimer !== undefined) (clearTimeout(autoTimer), autoTimer = undefined); };
  const stopAuto = () => (clearAutoTimer(), auto = false);
  const resetRenderAbort = () => { renderAbort?.abort(); renderAbort = undefined; };

  const showPreview = () => Boolean(preview && readReadingPrefs().streamText);
  const scheduleAuto = () => {
    clearAutoTimer();
    if (!active || !auto) return;
    if (lineIndex >= lines.length - 1) return void (!showPreview() && (auto = false));
    const line = lines[lineIndex];
    if (!line) return;
    autoTimer = setTimeout(() => {
      autoTimer = undefined;
      if (!active || !auto || lineIndex >= lines.length - 1) return;
      lineIndex += 1;
      if (lineIndex >= lines.length - 1 && !showPreview()) auto = false;
      render();
      scheduleAuto();
    }, autoDelayMs(line));
  };

  const latestText = (): { seq: number; text: string; streaming: boolean } => {
    if (showPreview()) return { seq: -2, text: preview, streaming: true };
    for (let i = steps.length - 1; i >= 0; i--) {
      const text = storyTextOf(steps[i]!);
      if (text) return { seq: steps[i]!.seq, text, streaming: false };
    }
    return { seq: -1, text: "", streaming: false };
  };

  const recomputeLines = (reset: boolean) => {
    const { seq, text, streaming } = latestText();
    lines = text ? parseDialogue(text, currentCast(), streaming) : [];
    if (reset || (seq >= 0 && seq !== lastStorySeq)) {
      lineIndex = 0;
      if (seq >= 0) lastStorySeq = seq;
    } else lineIndex = lines.length ? Math.min(lineIndex, lines.length - 1) : 0;
  };

  const openHistory = () => {
    stopAuto();
    const cast = currentCast();
    const entries: HTMLElement[] = [];
    for (const step of steps) {
      if (step.said) entries.push(el("div", { className: "stage-history-said", textContent: step.said }));
      const story = storyTextOf(step);
      if (story)
        for (const item of parseDialogue(story, cast))
          entries.push(el("div", { className: "stage-history-line" }, item.speaker && el("span", { className: "stage-history-speaker", textContent: item.speaker }), el("p", {}, ...inlineNodes(parseInline(item.text)))));
      for (const show of step.shows)
        if (!show.story && show.block.type === "text") entries.push(el("p", { className: "stage-history-note", textContent: show.block.text }));
    }
    historyBody.replaceChildren(...(entries.length ? entries : [el("p", { className: "stage-history-note", textContent: t("stage_empty") })]));
    if (!historyDialog.open) historyDialog.showModal();
    historyBody.scrollTop = historyBody.scrollHeight;
    render();
  };

  const stepBy = (delta: number) => {
    stopAuto();
    const next = Math.max(0, Math.min(lines.length - 1, lineIndex + delta));
    if (next !== lineIndex) (lineIndex = next, render());
  };
  const skipAll = () => {
    stopAuto();
    if (lines.length > 0 && lineIndex !== lines.length - 1) (lineIndex = lines.length - 1, render());
  };
  const toggleAuto = () => {
    if (auto) return (stopAuto(), render());
    if (lines.length > 1 && lineIndex >= lines.length - 1) lineIndex = 0;
    auto = true;
    render();
    scheduleAuto();
  };

  function render(): void {
    resetRenderAbort();
    if (!active) return (root.hidden = true, root.replaceChildren());
    root.hidden = false;
    renderAbort = new AbortController();
    const assetSignal = renderAbort.signal;
    const placeCard = sceneCards[0];
    const castCards = sceneCards.slice(1);
    const current = lines[lineIndex];
    const activeSpeaker = current?.speaker ? norm(current.speaker) : "";
    const hasMatch = activeSpeaker !== "" && castCards.some((c) => norm(c.title) === activeSpeaker);
    const bgRef = placeCard?.image ?? world?.cover;
    const meta = placeCard ? [placeCard.title, ...placeCard.rows.map((r) => r.value)].filter(Boolean).join(" \u00b7 ") : world?.title ?? "";

    const btn = (action: string, label: string, onclick: () => void, extra: { disabled?: boolean; ariaPressed?: string } = {}) => {
      const node = el("button", { type: "button", className: "stage-btn", textContent: label, onclick, ...extra });
      node.dataset.action = action;
      return node;
    };
    let bgImg: HTMLImageElement | false = false;
    if (bgRef) {
      bgImg = el("img", { className: "stage-bg", alt: "" });
      attachAssetImage(bgImg, bgRef, { signal: assetSignal });
    }
    const backdrop = el("div", { className: "stage-backdrop" }, bgImg, el("div", { className: "stage-scrim" }));
    const head = el("div", { className: "stage-head" }, meta && el("span", { className: "stage-meta", textContent: meta }), el("div", { className: "stage-head-actions" }, btn("auto", t("stage_auto"), toggleAuto, { ariaPressed: String(auto) }), btn("history", t("stage_history"), openHistory)));
    const actors = el(
      "div",
      { className: "stage-cast" },
      ...castCards.map((card) => {
        const expr = card.rows[0]?.value;
        const monogram = el("div", { className: "stage-monogram", ariaHidden: "true", textContent: card.title.slice(0, 1).toUpperCase() });
        let portrait: HTMLElement[];
        if (!card.image) portrait = [monogram];
        else if (!isAssetId(card.image)) portrait = [el("img", { className: "stage-portrait", src: `/worlds/${card.image}`, alt: card.title })];
        else {
          const img = el("img", { className: "stage-portrait", alt: card.title });
          attachAssetImage(img, card.image, { signal: assetSignal, fallback: monogram });
          portrait = [img, monogram];
        }
        const figure = el(
          "figure",
          { className: "stage-actor" },
          ...portrait,
          el("figcaption", { className: "stage-actor-tag" }, el("span", { className: "stage-actor-name", textContent: card.title }), expr && el("span", { className: "stage-actor-expr", textContent: expr })),
        );
        figure.dataset.speaker = hasMatch ? (norm(card.title) === activeSpeaker ? "active" : "dim") : "idle";
        return figure;
      }),
    );

    const atStart = lineIndex <= 0;
    const atEnd = lines.length === 0 || lineIndex >= lines.length - 1;
    const livePreview = showPreview();
    const lineEl = el(
      "p",
      { className: "stage-line-text" },
      ...(current ? inlineNodes(parseInline(current.text, livePreview && atEnd)) : [t("stage_empty")]),
      livePreview && atEnd && el("span", { className: "caret", ariaHidden: "true" }),
    );
    const reader = el(
      "div",
      { className: "stage-reader" },
      el("div", { className: "stage-box", onclick: () => !atEnd && stepBy(1) }, current?.speaker && el("div", { className: "stage-speaker", textContent: current.speaker }), lineEl),
      el("div", { className: "stage-controls" }, lines.length > 1 && el("span", { className: "stage-progress", textContent: `${lineIndex + 1} / ${lines.length}` }), btn("prev", t("stage_prev"), () => stepBy(-1), { disabled: atStart }), btn("next", t("stage_next"), () => stepBy(1), { disabled: atEnd }), !atEnd && btn("skip", t("stage_skip"), skipAll)),
    );
    const focused = document.activeElement instanceof HTMLButtonElement && root.contains(document.activeElement) ? document.activeElement.dataset.action : undefined;
    root.replaceChildren(backdrop, head, actors, reader);
    if (focused) root.querySelector<HTMLButtonElement>(`button[data-action="${focused}"]:not(:disabled)`)?.focus();
  }

  addEventListener(
    "keydown",
    (event) => {
      if (!active || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
      if (document.querySelector("dialog[open]") || document.activeElement?.matches("input, textarea, select, [contenteditable]")) return;
      if (event.key === "ArrowRight" || ((event.key === " " || event.key === "Enter") && document.activeElement?.tagName !== "BUTTON")) {
        if (lineIndex < lines.length - 1) (event.preventDefault(), stepBy(1));
      } else if (event.key === "ArrowLeft" && lineIndex > 0) (event.preventDefault(), stepBy(-1));
      else if (event.key === "Escape" && lineIndex < lines.length - 1) (event.preventDefault(), skipAll());
    },
    { signal },
  );
  addEventListener("covel:reading", () => {
    if (!preview) return;
    recomputeLines(false);
    if (active) (render(), scheduleAuto());
  }, { signal });
  signal.addEventListener("abort", () => (preview = "", stopAuto(), resetRenderAbort(), historyDialog.open && historyDialog.close()));

  return {
    root,
    historyDialog,
    isActive: () => active,
    setActive(next: boolean) {
      if (active === next) return;
      active = next;
      if (!next) (stopAuto(), resetRenderAbort(), historyDialog.open && historyDialog.close());
      else recomputeLines(false);
      render();
      if (active) scheduleAuto();
    },
    setSteps(nextSteps: ShownStep[]) {
      stopAuto();
      if (historyDialog.open) historyDialog.close();
      preview = "";
      steps = [...nextSteps];
      lastStorySeq = -1;
      recomputeLines(true);
      render();
    },
    appendStep(step: ShownStep) {
      const hadVisiblePreview = showPreview();
      preview = "";
      steps.push(step);
      const hasStory = storyTextOf(step).length > 0;
      if (hasStory || hadVisiblePreview) {
        if (!hasStory) stopAuto();
        recomputeLines(!hadVisiblePreview);
        if (active) (render(), scheduleAuto());
      }
    },
    setPreview(text: string) {
      const wasVisible = showPreview();
      preview = text;
      if (!wasVisible && !showPreview()) return;
      recomputeLines(false);
      if (active) (render(), scheduleAuto());
    },
    clearPreview() {
      if (!preview) return;
      const wasVisible = showPreview();
      preview = "";
      if (!wasVisible) return;
      stopAuto();
      recomputeLines(false);
      if (active) render();
    },
    setScene(scene: readonly ViewBlock[]) {
      sceneCards = scene.filter((v): v is ViewBlock & { block: CardBlock } => v.block.type === "card").map((v) => v.block);
      recomputeLines(false);
      if (active) render();
    },
  };
}
