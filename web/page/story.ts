import type { Json, ReadableBlock } from "#kernel";
import type { ShownStep } from "../messages.ts";
import { attachAssetImage, drawImage } from "./assets.ts";
import { splitDialogueParagraph, type CastMember } from "./dialogue.ts";
import { el } from "./dom.ts";
import { parseInline, parseProse, type Inline } from "./format.ts";
import { readReadingPrefs, visibleWindow, type VisibleMessages } from "./reading.ts";
import { getSoundVolume } from "./sound.ts";
import { address, state, t } from "./start.ts";

export type ChooseHandler = (option: { call: string; input: Json }) => void;

type DrawOptions = {
  story?: boolean;
  plugin?: string;
  shares?: Map<string, number>;
  nextShares?: Map<string, number>;
  onChoose?: ChooseHandler;
  cast?: readonly CastMember[];
  signal?: AbortSignal;
};

/** Safe DOM formatting of story text; streaming adds an unfinished caret at the end. */
export function prose(text: string, streaming = false, cast: readonly CastMember[] = [], signal?: AbortSignal): HTMLElement {
  const inline = (nodes: Inline[]) =>
    nodes.map((node) => (typeof node === "string" ? node : node.type === "br" ? el("br") : el(node.type, { textContent: node.text })));
  const renderProseBlock = (block: ReturnType<typeof parseProse>[number]): HTMLElement =>
    block.type === "hr"
      ? el("hr")
      : block.type === "quote"
        ? el("blockquote", {}, ...block.paragraphs.map((parts) => el("p", {}, ...inline(parts))))
        : el("p", {}, ...inline(block.children));
  const renderDialogue = ({ speaker, avatar, text: speech }: { speaker?: string; avatar?: string; text: string }, live: boolean) => {
    let avatarEl: HTMLImageElement | false = false;
    if (avatar !== undefined) {
      avatarEl = el("img", { className: "dialogue-avatar", alt: "" });
      attachAssetImage(avatarEl, avatar, { signal });
    }
    return el(
      "div",
      { className: "dialogue-line" },
      avatarEl,
      el(
        "div",
        { className: "dialogue-body" },
        el("div", { className: "dialogue-name", textContent: speaker }),
        el("p", { className: "dialogue-text" }, ...inline(parseInline(speech, live))),
      ),
    );
  };
  let children: HTMLElement[];
  if (cast.length === 0) {
    children = parseProse(text, streaming).map(renderProseBlock);
  } else {
    const clean = text.replace(/\r\n?/g, "\n");
    const raw: ({ type: "hr" } | { type: "p" | "quote"; lines: string[] })[] = [];
    for (const line of clean.split("\n")) {
      if (/^\s*$/.test(line)) raw.push({ type: "p", lines: [] });
      else if (/^\s*-{3,}\s*$/.test(line)) raw.push({ type: "hr" });
      else {
        const q = /^\s*> ?(.*)$/.exec(line);
        const type = q ? "quote" : "p";
        const last = raw.at(-1);
        if (last?.type === type) last.lines.push(q ? q[1]! : line);
        else raw.push({ type, lines: [q ? q[1]! : line] });
      }
    }
    const kept = raw.filter((b) => b.type === "hr" || b.lines.length > 0);
    const tailLive = streaming && !/\n\s*\n\s*$/.test(clean);
    children = kept.flatMap((b, i) => {
      const live = tailLive && i === kept.length - 1;
      if (b.type === "hr") return [el("hr")];
      if (b.type === "quote") return parseProse(b.lines.map((l) => `> ${l}`).join("\n"), live).map(renderProseBlock);
      const segments = splitDialogueParagraph(b.lines, cast, live);
      return segments.map((seg, j) => {
        const segLive = live && j === segments.length - 1;
        return seg.type === "narration" ? el("p", {}, ...inline(parseInline(seg.text, segLive))) : renderDialogue(seg.line, segLive);
      });
    });
  }
  const box = el("div", { className: "prose" }, ...children);
  if (streaming) {
    const last = box.lastElementChild;
    const target =
      last?.tagName === "BLOCKQUOTE"
        ? last.lastElementChild
        : last?.tagName === "P"
          ? last
          : last?.querySelector(".dialogue-text") ?? null;
    (target ?? box).append(el("span", { className: "caret", ariaHidden: "true" }));
  }
  return box;
}

export function drawBlock(block: ReadableBlock, options: DrawOptions = {}): HTMLElement | undefined {
  const { story: isStory = false, plugin, shares, nextShares, onChoose, cast, signal } = options;
  let node: HTMLElement;
  if (block.type === "text")
    node = isStory ? prose(block.text, false, cast, signal) : el("p", { className: "message", textContent: block.text });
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
  gameId?: string;
  signal?: AbortSignal;
  isBusy: () => boolean;
  editingSeq: () => number | undefined;
  onEdit: (step: ShownStep) => void;
  onChoose: ChooseHandler;
  onSwitchVersion?: (target: number) => void;
  onStepArrived: (step: ShownStep) => void;
}) {
  const live = el("div", { className: "live", ariaLive: "off" }); // Read out once it is complete, not with every word.
  const story = el("div", { className: "story", ariaLive: "polite" }, live);
  /** First element of the newest answer, so a long reply pins at its first line instead of scrolling past it. */
  let anchor: HTMLElement | undefined;
  let preview = "";
  let currentCast: readonly CastMember[] = [];
  let allSteps: ShownStep[] = [];
  let renderedStart = 0;
  let extraShown = 0;
  let lastLimit: VisibleMessages = readReadingPrefs().visibleMessages;
  const hasVisible = (step: ShownStep) => Boolean(step.said) || step.shows.some((s) => s.block.type !== "sound");
  let lastCastSig = "[]";
  let renderAbort = new AbortController();
  let previewAbort: AbortController | undefined;
  const resetPreviewAbort = () => {
    previewAbort?.abort();
    previewAbort = undefined;
  };
  const resetRenderAbort = () => {
    resetPreviewAbort();
    renderAbort.abort();
    renderAbort = new AbortController();
    if (options.signal?.aborted) renderAbort.abort();
  };
  type ProseEntry = { key: string; node: HTMLElement; text: string; bar?: HTMLElement; errNode?: HTMLElement; asset?: string; picture?: HTMLElement; hidden?: boolean };
  const proseBlocks: ProseEntry[] = [];
  const speechCache = new Map<string, string>();
  const illustrated = new Map<string, string>();
  const openCompares = new Set<() => void>();
  let playing: { key: string; btn: HTMLButtonElement; audio?: HTMLAudioElement; abort?: AbortController } | undefined;
  const liveEntry = (entry: ProseEntry) => (entry.node.isConnected ? entry : proseBlocks.find((p) => p.key === entry.key && p.node.isConnected));
  const showEntryErr = (entry: ProseEntry, msg: string) => {
    const target = liveEntry(entry);
    if (target?.errNode) (target.errNode.textContent = msg, target.errNode.hidden = false);
  };

  function stopSpeech(): void {
    if (!playing) return;
    const cur = playing;
    playing = undefined;
    cur.abort?.abort();
    if (cur.audio) { cur.audio.onended = cur.audio.onerror = null; cur.audio.pause(); cur.audio.removeAttribute("src"); cur.audio.load(); }
    cur.btn.textContent = t("listen");
    cur.btn.ariaPressed = "false";
  }

  function createActionBar(entry: ProseEntry): HTMLElement {
    const errNode = el("small", { className: "speech-error problem", role: "alert", hidden: true });
    entry.errNode = errNode;
    const clearErr = () => { errNode.hidden = true; errNode.textContent = ""; };
    const listenBtn = state.info.hasSpeech && el("button", {
      type: "button",
      className: "prose-listen",
      ariaPressed: "false",
      textContent: t("listen"),
      onclick: async () => {
        if (!listenBtn) return;
        if (playing?.key === entry.key) return stopSpeech();
        stopSpeech();
        clearErr();
        let asset = speechCache.get(entry.key) ?? entry.asset;
        if (!asset) {
          const text = entry.text.trim().slice(0, 4000);
          if (!text) return;
          const abort = new AbortController();
          playing = { key: entry.key, btn: listenBtn, abort };
          listenBtn.textContent = t("listen_loading");
          listenBtn.ariaPressed = "true";
          try {
            const response = await fetch(address("/speech"), {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ text, ...(options.gameId ? { gameId: options.gameId } : {}) }),
              signal: abort.signal,
            });
            const data = (await response.json()) as { ok?: boolean; asset?: string; error?: { message?: string } };
            if (playing?.key !== entry.key || abort.signal.aborted) return;
            if (!response.ok || !data.ok || !data.asset) { stopSpeech(); return showEntryErr(entry, data.error?.message || t("speech_failed")); }
            asset = data.asset;
            entry.asset = asset;
            speechCache.set(entry.key, asset);
            const live = liveEntry(entry);
            if (live) live.asset = asset;
          } catch {
            if (playing?.key === entry.key && !abort.signal.aborted) { stopSpeech(); showEntryErr(entry, t("speech_failed")); }
            return;
          }
        } else {
          entry.asset = asset;
        }
        if (options.signal?.aborted) return stopSpeech();
        const activeBtn = playing?.key === entry.key ? playing.btn : listenBtn;
        const audio = Object.assign(new Audio(`/assets/${encodeURIComponent(asset)}`), { volume: getSoundVolume() });
        playing = { key: entry.key, btn: activeBtn, audio };
        activeBtn.textContent = t("listen_stop");
        activeBtn.ariaPressed = "true";
        audio.onended = () => { if (playing?.audio === audio) stopSpeech(); };
        audio.onerror = () => {
          if (playing?.audio !== audio) return;
          speechCache.delete(entry.key);
          entry.asset = undefined;
          const live = liveEntry(entry);
          if (live) live.asset = undefined;
          stopSpeech();
          showEntryErr(entry, t("speech_failed"));
        };
        try { await audio.play(); }
        catch { if (playing?.audio === audio) { stopSpeech(); showEntryErr(entry, t("speech_failed")); } }
      },
    });
    const imageBtn = state.info.hasImage && el("button", {
      type: "button",
      className: "prose-illustrate",
      textContent: t("illustrate"),
      onclick: async () => {
        if (!imageBtn) return;
        const prompt = entry.text.trim().slice(0, 2000);
        if (!prompt) return;
        clearErr();
        imageBtn.disabled = true;
        imageBtn.textContent = t("illustrate_loading");
        try {
          const response = await fetch(address("/image"), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ prompt, ...(options.gameId ? { gameId: options.gameId } : {}) }),
            signal: options.signal,
          });
          const data = (await response.json()) as { ok?: boolean; asset?: string; error?: { message?: string } };
          if (options.signal?.aborted) return;
          if (!response.ok || !data.ok || !data.asset) {
            showEntryErr(entry, data.error?.message || t("asset_failed"));
            return;
          }
          illustrated.set(entry.key, data.asset);
          const target = liveEntry(entry);
          if (!target) return;
          target.picture?.remove();
          target.picture = el("div", { className: "prose-picture", hidden: Boolean(target.hidden) }, drawImage(data.asset));
          (target.bar ?? target.node).after(target.picture);
        } catch {
          if (!options.signal?.aborted) showEntryErr(entry, t("asset_failed"));
        } finally {
          imageBtn.disabled = false;
          imageBtn.textContent = t("illustrate");
        }
      },
    });
    if (listenBtn && playing?.key === entry.key) {
      playing.btn = listenBtn;
      listenBtn.ariaPressed = "true";
      listenBtn.textContent = playing.audio ? t("listen_stop") : t("listen_loading");
    }
    return el("div", { className: "prose-actions" }, listenBtn, imageBtn, errNode);
  }

  options.signal?.addEventListener("abort", () => (speechCache.clear(), stopSpeech(), resetPreviewAbort(), renderAbort.abort()), { once: true });
  addEventListener("covel:models", () => {
    const anyOn = Boolean(state.info.hasSpeech || state.info.hasImage);
    speechCache.clear();
    stopSpeech();
    for (const entry of proseBlocks) {
      entry.asset = undefined;
      if (anyOn && entry.text.trim()) {
        const nextBar = createActionBar(entry);
        nextBar.hidden = Boolean(entry.hidden);
        if (entry.bar) entry.bar.replaceWith(nextBar);
        else entry.node.after(nextBar);
        entry.bar = nextBar;
      } else if (entry.bar) {
        entry.bar.remove();
        entry.bar = undefined;
        entry.errNode = undefined;
      }
    }
  }, { signal: options.signal });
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

  function drawProseBlock(block: ReadableBlock, key: string, stepEntries?: ProseEntry[]): HTMLElement[] {
    const node = drawBlock(block, { story: true, onChoose: options.onChoose, cast: currentCast, signal: renderAbort.signal });
    if (!node) return [];
    if (block.type !== "text") return [node];
    const entry: ProseEntry = { key, node, text: block.text, asset: speechCache.get(key) };
    if ((state.info.hasSpeech || state.info.hasImage) && block.text.trim()) entry.bar = createActionBar(entry);
    const savedPic = illustrated.get(key);
    if (savedPic) entry.picture = el("div", { className: "prose-picture" }, drawImage(savedPic));
    proseBlocks.push(entry);
    stepEntries?.push(entry);
    return [node, ...(entry.bar ? [entry.bar] : []), ...(entry.picture ? [entry.picture] : [])];
  }

  function drawVersions(step: ShownStep, proseNodes: HTMLElement[], stepEntries: ProseEntry[]): Node[] {
    const versions = step.versions;
    const index = versions && versions.length > 1 && options.onSwitchVersion ? versions.findIndex((v) => v.seq === step.seq) : -1;
    if (index < 0 || !versions) return [];
    const switchTo = (target: number) => !options.isBusy() && options.onSwitchVersion?.(target);
    const arrow = (glyph: string, key: string, target: number | undefined) => {
      const button = el("button", { type: "button", textContent: glyph, ariaLabel: t(key), title: t(key), disabled: target === undefined || options.isBusy(), onclick: () => target !== undefined && switchTo(target) });
      if (target === undefined) button.dataset.edge = "1";
      return button;
    };
    const compareBox = el("div", { className: "version-compare", hidden: true });
    let comparing = false;
    const showSaid = new Set(versions.map((v) => v.said ?? "")).size > 1;
    const renderCompare = () => {
      compareBox.replaceChildren(
        ...versions.map((v, i) => {
          const active = v.seq === step.seq;
          return el(
            "article",
            { className: active ? "version-card active" : "version-card" },
            el(
              "div",
              { className: "version-card-head" },
              el("strong", { textContent: t("version_label").replace("{count}", String(i + 1)) }),
              active
                ? el("span", { className: "badge", textContent: t("current") })
                : el("button", { type: "button", disabled: options.isBusy(), textContent: t("version_use"), onclick: () => switchTo(v.target) }),
            ),
            showSaid && v.said && el("p", { className: "version-said", textContent: v.said }),
            el("div", { className: "version-card-body" }, ...v.texts.map((text) => prose(text, false, currentCast, renderAbort.signal))),
          );
        }),
      );
    };
    const compareBtn = el("button", {
      type: "button",
      className: "version-compare-toggle",
      ariaPressed: "false",
      textContent: t("version_compare"),
      onclick: () => {
        comparing = !comparing;
        compareBtn.ariaPressed = String(comparing);
        for (const node of proseNodes) node.hidden = comparing;
        for (const entry of stepEntries) {
          entry.hidden = comparing;
          entry.node.hidden = comparing;
          if (entry.bar) entry.bar.hidden = comparing;
          if (entry.picture) entry.picture.hidden = comparing;
        }
        compareBox.hidden = !comparing;
        if (!comparing) return (openCompares.delete(renderCompare), void compareBox.replaceChildren());
        openCompares.add(renderCompare);
        renderCompare();
      },
    });
    return [
      el("div", { className: "reply-versions" }, arrow("\u2039", "version_prev", versions[index - 1]?.target), el("span", { className: "version-count", textContent: `${index + 1} / ${versions.length}` }), arrow("\u203a", "version_next", versions[index + 1]?.target), compareBtn),
      compareBox,
    ];
  }

  function drawStep(step: ShownStep, openUpdates = false, latest = false): Node[] {
    const visible = step.shows.filter((s) => s.block.type !== "sound");
    const hasStory = visible.some((s) => s.story);
    if (!hasStory) return [...(step.said ? [drawSaid(step)] : []), ...visible.flatMap(({ block, story }) => drawBlock(block, { story, onChoose: options.onChoose }) ?? [])];
    let proseIndex = 0;
    const stepEntries: ProseEntry[] = [];
    const proseNodes = visible.filter((s) => s.story).flatMap(({ block }) => drawProseBlock(block, `${options.gameId ?? ""}:${step.seq}:${proseIndex++}:${block.type === "text" ? block.text : ""}`, stepEntries));
    const updates = visible.filter((s) => !s.story).flatMap(({ block }) => drawBlock(block, { onChoose: options.onChoose }) ?? []);
    const fold = updates.length > 0
      ? el("details", { className: "turn-updates", open: openUpdates }, el("summary", { textContent: t("turn_updates").replace("{count}", String(updates.length)) }), el("div", { className: "turn-updates-body" }, ...updates))
      : undefined;
    if (fold && latest) fold.dataset.latest = "1";
    return [...(step.said ? [drawSaid(step)] : []), ...proseNodes, ...drawVersions(step, proseNodes, stepEntries), ...(fold ? [fold] : [])];
  }

  function renderPreview(): void {
    resetPreviewAbort();
    if (readReadingPrefs().streamText) {
      previewAbort = new AbortController();
      if (options.signal?.aborted) previewAbort.abort();
      live.querySelector(".waiting, .prose")?.remove();
      live.append((anchor = prose(preview, true, currentCast, previewAbort.signal)));
    } else {
      live.querySelector(".prose")?.remove();
      if (!live.querySelector(".waiting")) live.append(el("p", { className: "waiting", textContent: t("waiting") }));
    }
  }

  function renderWindow(scroll: "bottom" | "preserve" | "none"): Node[] {
    const prefs = readReadingPrefs();
    lastLimit = prefs.visibleMessages;
    const { start, hidden } = visibleWindow(allSteps.length, prefs.visibleMessages, extraShown);
    renderedStart = start;
    const fromBottom = scroll === "preserve" ? story.scrollHeight - story.scrollTop : 0;
    resetRenderAbort();
    proseBlocks.length = 0;
    openCompares.clear();
    const earlier = hidden > 0 ? [el("button", { type: "button", className: "show-earlier", textContent: t("show_earlier").replace("{count}", String(hidden)), onclick: () => { extraShown += typeof lastLimit === "number" ? lastLimit : hidden; renderWindow("preserve"); } })] : [];
    const shown = allSteps.slice(start);
    let lastStory = -1;
    for (let i = shown.length - 1; i >= 0; i--) if (shown[i]!.shows.some((s) => s.story)) { lastStory = i; break; }
    let lastNodes: Node[] = [];
    story.replaceChildren(...earlier, ...shown.flatMap((step, i) => (lastNodes = drawStep(step, prefs.updatesOpen || i === lastStory, i === lastStory))), live);
    if (playing && !proseBlocks.some((e) => e.key === playing!.key)) stopSpeech();
    if (scroll === "bottom") story.scrollTop = story.scrollHeight;
    else if (scroll === "preserve") story.scrollTop = Math.max(0, story.scrollHeight - fromBottom);
    toEnd.hidden = distance() < 80;
    return lastNodes;
  }

  addEventListener("covel:reading", () => {
    const prefs = readReadingPrefs();
    if (prefs.visibleMessages !== lastLimit) (extraShown = 0, renderWindow("preserve"));
    else for (const node of story.querySelectorAll<HTMLDetailsElement>(".turn-updates")) node.open = prefs.updatesOpen || node.dataset.latest === "1";
    if (preview) renderPreview();
  }, { signal: options.signal });

  return {
    wrap,
    grow,
    showScreen(steps: ShownStep[]) {
      stopSpeech();
      resetRenderAbort();
      preview = "";
      anchor = undefined;
      currentCast = [];
      lastCastSig = "[]";
      proseBlocks.length = 0;
      openCompares.clear();
      live.replaceChildren();
      for (const step of steps) options.onStepArrived(step);
      allSteps = steps.filter(hasVisible);
      extraShown = 0;
      renderWindow("bottom");
    },
    updateCast(nextCast: readonly CastMember[]) {
      const sig = JSON.stringify(nextCast);
      if (sig === lastCastSig) return;
      lastCastSig = sig;
      currentCast = nextCast;
      resetRenderAbort();
      for (const { node, text } of proseBlocks) node.replaceChildren(...prose(text, false, nextCast, renderAbort.signal).childNodes);
      for (const refresh of openCompares) refresh();
    },
    appendStep(step: ShownStep): boolean {
      options.onStepArrived(step);
      resetPreviewAbort();
      preview = "";
      live.replaceChildren();
      if (!hasVisible(step)) return false;
      allSteps.push(step);
      const prefs = readReadingPrefs();
      const hasStory = step.shows.some((s) => s.story);
      const { start } = visibleWindow(allSteps.length, prefs.visibleMessages, extraShown);
      let nodes: Node[];
      if (start > renderedStart) nodes = renderWindow("none");
      else {
        if (hasStory) {
          for (const node of story.querySelectorAll<HTMLDetailsElement>(".turn-updates")) {
            delete node.dataset.latest;
            if (!prefs.updatesOpen) node.open = false;
          }
        }
        live.before(...(nodes = drawStep(step, prefs.updatesOpen || hasStory, hasStory)));
      }
      anchor =
        nodes.find((n): n is HTMLElement => n instanceof HTMLElement && n.classList.contains("prose")) ??
        (anchor ?? nodes.find((n): n is HTMLElement => n instanceof HTMLElement));
      return hasStory;
    },
    setPreview(text: string) {
      preview = text;
      renderPreview();
    },
    clearPreview() {
      resetPreviewAbort();
      preview = "";
      live.querySelector(".prose")?.remove();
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
