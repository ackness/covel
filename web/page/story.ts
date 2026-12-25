import type { Json, ReadableBlock } from "#kernel";
import type { ShownStep } from "../messages.ts";
import { drawImage } from "./assets.ts";
import { el } from "./dom.ts";
import { parseProse, type Inline } from "./format.ts";
import { t } from "./start.ts";

export type ChooseHandler = (option: { call: string; input: Json }) => void;

type DrawOptions = {
  story?: boolean;
  plugin?: string;
  shares?: Map<string, number>;
  nextShares?: Map<string, number>;
  onChoose?: ChooseHandler;
};

/** Safe DOM formatting of story text; streaming adds an unfinished caret at the end. */
export function prose(text: string, streaming = false): HTMLElement {
  const inline = (nodes: Inline[]) =>
    nodes.map((node) => (typeof node === "string" ? node : node.type === "br" ? el("br") : el(node.type, { textContent: node.text })));
  const box = el(
    "div",
    { className: "prose" },
    ...parseProse(text, streaming).map((block) =>
      block.type === "hr"
        ? el("hr")
        : block.type === "quote"
          ? el("blockquote", {}, ...block.paragraphs.map((parts) => el("p", {}, ...inline(parts))))
          : el("p", {}, ...inline(block.children)),
    ),
  );
  if (streaming) {
    const last = box.lastElementChild;
    const target = last?.tagName === "BLOCKQUOTE" ? last.lastElementChild : last?.tagName === "P" ? last : null;
    (target ?? box).append(el("span", { className: "caret", ariaHidden: "true" }));
  }
  return box;
}

export function drawBlock(block: ReadableBlock, options: DrawOptions = {}): HTMLElement | undefined {
  const { story: isStory = false, plugin, shares, nextShares, onChoose } = options;
  let node: HTMLElement;
  if (block.type === "text")
    node = isStory ? prose(block.text) : el("p", { className: "message", textContent: block.text });
  else if (block.type === "card")
    node = el(
      "section",
      { className: "card" },
      block.image !== undefined && drawImage(block.image),
      el("h2", { textContent: block.title }),
      block.text !== undefined && el("p", { textContent: block.text }),
      ...block.rows.map(({ name, value, share }) => {
        const bar = share !== undefined ? el("progress", { value: share, ariaLabel: name }) : undefined;
        const row = el("div", { className: "row" }, el("span", { textContent: name }), el("span", { textContent: value }), bar);
        if (plugin && bar && nextShares && share !== undefined) {
          const key = `${plugin}\0${block.title}\0${name}`;
          const prev = shares?.get(key);
          nextShares.set(key, share);
          if (prev !== undefined && Math.abs(share - prev) > 1e-6) {
            row.dataset.trend = bar.dataset.trend = share > prev ? "up" : "down";
            setTimeout(() => (delete row.dataset.trend, delete bar.dataset.trend), 1600);
          }
        }
        return row;
      }),
    );
  else if (block.type === "choices")
    node = el("div", { className: "choices" }, ...block.options.map((option) => el("button", { textContent: option.label, onclick: () => onChoose?.(option) })));
  else return undefined;
  if (plugin) node.dataset.plugin = plugin;
  return node;
}

export function createStory(options: {
  isBusy: () => boolean;
  editingSeq: () => number | undefined;
  onEdit: (step: ShownStep) => void;
  onChoose: ChooseHandler;
  onStepArrived: (step: ShownStep) => void;
}) {
  const live = el("div", { className: "live", ariaLive: "off" }); // Read out once it is complete, not with every word.
  const story = el("div", { className: "story", ariaLive: "polite" }, live);
  /** First element of the newest answer, so a long reply pins at its first line instead of scrolling past it. */
  let anchor: HTMLElement | undefined;
  let preview = "";
  const distance = () => story.scrollHeight - story.scrollTop - story.clientHeight;
  const toEnd = el("button", {
    type: "button",
    className: "to-end",
    hidden: true,
    textContent: t("to_end"),
    onclick: () => {
      anchor = undefined;
      story.scrollTo({ top: story.scrollHeight, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
    },
  });
  story.onscroll = () => (toEnd.hidden = distance() < 80);
  const wrap = el("div", { className: "story-wrap" }, story, toEnd);

  const anchorTop = (node: HTMLElement) =>
    Math.max(0, story.scrollTop + node.getBoundingClientRect().top - story.getBoundingClientRect().top - 24);

  /** Follows the newest text up to its first line unless the player has scrolled away to read. */
  function grow(change: () => void): void {
    const following = distance() < 120 || (anchor?.isConnected === true && Math.abs(story.scrollTop - anchorTop(anchor)) < 40);
    change();
    if (following) {
      const bottom = Math.max(0, story.scrollHeight - story.clientHeight);
      story.scrollTop = anchor?.isConnected ? Math.min(bottom, anchorTop(anchor)) : bottom;
    }
    toEnd.hidden = distance() < 80;
  }

  function drawSaid(step: ShownStep): HTMLElement {
    const bubble = el("div", { className: "said" }, el("span", { className: "said-text", textContent: step.said }));
    bubble.dataset.seq = String(step.seq);
    if (options.editingSeq() === step.seq) bubble.classList.add("editing-target");
    if (step.parent !== null) bubble.append(el("button", { className: "said-edit", textContent: t("edit"), onclick: () => !options.isBusy() && options.onEdit(step) }));
    return bubble;
  }

  function drawStep(step: ShownStep, openUpdates = false): Node[] {
    options.onStepArrived(step);
    const visible = step.shows.filter((s) => s.block.type !== "sound");
    const hasStory = visible.some((s) => s.story);
    if (!hasStory) return [...(step.said ? [drawSaid(step)] : []), ...visible.flatMap(({ block, story }) => drawBlock(block, { story, onChoose: options.onChoose }) ?? [])];
    const proseNodes = visible.filter((s) => s.story).flatMap(({ block }) => drawBlock(block, { story: true, onChoose: options.onChoose }) ?? []);
    const updates = visible.filter((s) => !s.story).flatMap(({ block }) => drawBlock(block, { onChoose: options.onChoose }) ?? []);
    const fold = updates.length > 0
      ? [el("details", { className: "turn-updates", open: openUpdates }, el("summary", { textContent: t("turn_updates").replace("{count}", String(updates.length)) }), el("div", { className: "turn-updates-body" }, ...updates))]
      : [];
    return [...(step.said ? [drawSaid(step)] : []), ...proseNodes, ...fold];
  }

  return {
    wrap,
    grow,
    showScreen(steps: ShownStep[]) {
      preview = "";
      anchor = undefined;
      live.replaceChildren();
      let lastStoryIndex = -1;
      for (let i = steps.length - 1; i >= 0; i--) if (steps[i]!.shows.some((s) => s.story)) { lastStoryIndex = i; break; }
      story.replaceChildren(...steps.flatMap((step, i) => drawStep(step, i === lastStoryIndex)), live);
      story.scrollTop = story.scrollHeight;
    },
    appendStep(step: ShownStep): boolean {
      preview = "";
      live.replaceChildren();
      const hasStory = step.shows.some((s) => s.story);
      if (hasStory) for (const open of story.querySelectorAll<HTMLDetailsElement>(".turn-updates[open]")) open.open = false;
      const nodes = drawStep(step, hasStory);
      live.before(...nodes);
      anchor =
        nodes.find((n): n is HTMLElement => n instanceof HTMLElement && n.classList.contains("prose")) ??
        (anchor ?? nodes.find((n): n is HTMLElement => n instanceof HTMLElement));
      return hasStory;
    },
    appendPreview(text: string) {
      preview += text;
      live.querySelector(".waiting, .prose")?.remove();
      live.append((anchor = prose(preview, true)));
    },
    clearPreview() {
      preview = "";
    },
    clearAnchor() {
      anchor = undefined;
    },
    showSaid(text: string) {
      live.replaceChildren(el("p", { className: "said", textContent: text }));
      story.scrollTop = story.scrollHeight;
      toEnd.hidden = distance() < 80;
    },
    syncBusy(busy: boolean) {
      if (!busy) live.replaceChildren();
      else if (!live.querySelector(".waiting, .prose")) live.append(el("p", { className: "waiting", textContent: t("waiting") }));
    },
    markEditing(seq?: number) {
      story.querySelector(".editing-target")?.classList.remove("editing-target");
      if (seq !== undefined) story.querySelector(`.said[data-seq="${seq}"]`)?.classList.add("editing-target");
    },
  };
}
