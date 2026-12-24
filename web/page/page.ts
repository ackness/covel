import type { Failure, Json, ReadableBlock, Result } from "#kernel";
import type { Proposal } from "#contracts/propose";
import type { Choice, ScreenEvent, ShownStep, Start, ViewBlock } from "../messages.ts";
import { groupPanel, initialWorld, parseProse, proposalCards, type Inline } from "./format.ts";

type Child = Node | string | false | undefined;

/** Text only ever goes in as text, never as HTML: a model or a world wrote it. */
function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<Omit<HTMLElementTagNameMap[K], "style">> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((child) => child !== undefined && child !== false));
  return node;
}

let language = localStorage.getItem("language") ?? navigator.language;
let theme = localStorage.getItem("theme") ?? "";
let info: Start;
const t = (key: string) => info.texts[key] ?? key;
const address = (path: string) => `${path}?language=${encodeURIComponent(language)}`;

/** The theme the player chose or the world asks for. What a world adds was made for its own theme only. */
function styles(world: Start["worlds"][number] | undefined): string[] {
  const own = world?.theme ?? "nocturne";
  const active = [theme, own].find((id) => info.themes.some((known) => known.id === id));
  return [...(active ? [`/themes/${active}/theme.css`] : []), ...(world?.style && active === own ? [`/worlds/${world.id}/${world.style}`] : [])];
}

let themeTurn = 0;
/** Waits for the new styles before the old ones go, and pages are drawn after it, so nobody sees a wrong look. */
async function applyTheme(world: Start["worlds"][number] | undefined): Promise<void> {
  const turn = ++themeTurn;
  const old = [...document.head.querySelectorAll<HTMLLinkElement>("link[data-theme]")];
  const wanted = styles(world);
  if (old.map((link) => link.getAttribute("href")).join() === wanted.join()) return;
  const links = wanted.map((href) => el("link", { rel: "stylesheet", href }));
  await Promise.all(
    links.map(
      (link) =>
        new Promise<unknown>((done) => {
          link.dataset.theme = "";
          link.onload = link.onerror = done;
          document.head.append(link);
        }),
    ),
  );
  for (const link of turn === themeTurn ? old : links) link.remove();
}

const json = { method: "POST", headers: { "content-type": "application/json" } };
async function post<T>(path: string, body: Json | File): Promise<T | Extract<Result, { ok: false }>> {
  try {
    const response = await fetch(path, { ...json, body: body instanceof File ? body : JSON.stringify(body) });
    return await response.json();
  } catch (error) {
    return { ok: false, error: { code: "unavailable", message: String(error), retryable: true } };
  }
}

/** Ends whatever the last page was still listening to. */
let leave = () => {};

let opening = 0;

async function open(draft = ""): Promise<void> {
  const turn = ++opening;
  const response = await fetch(address("/start")).catch(() => undefined);
  if (turn !== opening) return; // Something else was opened in the meantime.
  if (response?.status === 400) {
    language = "en"; // What was stored is no language.
    return open(draft);
  }
  if (!response?.ok) return void setTimeout(() => turn === opening && open(draft), 2000);
  info = await response.json();
  leave();
  leave = () => {};
  document.documentElement.lang = language;
  const locale = new Intl.Locale(language) as Intl.Locale & { getTextInfo?: () => { direction: string } };
  document.documentElement.dir = locale.getTextInfo?.().direction ?? "ltr";
  const game = location.hash.slice(2);
  if (game) await openGame(game, draft, turn);
  else await openHome(initialWorld(info, lookingAt), turn);
}

function frame(world: Start["worlds"][number] | undefined, actions: Child[], ...content: Node[]): void {
  document.title = world ? `${world.title} - Covel` : "Covel";
  const base = (tag: string) => new Intl.Locale(tag).language;
  const known = info.languages.find((tag) => tag === language) ?? info.languages.find((tag) => base(tag) === base(language));
  const validTheme = info.themes.some((item) => item.id === theme) ? theme : "";
  const themes = el(
    "select",
    {
      ariaLabel: t("theme"),
      onchange: () => {
        theme = themes.value;
        if (theme) localStorage.setItem("theme", theme);
        else localStorage.removeItem("theme");
        void applyTheme(world);
      },
    },
    el("option", { value: "", selected: validTheme === "" }, t("follow_world")),
    ...info.themes.map((item) => el("option", { value: item.id, selected: item.id === validTheme }, item.title)),
  );
  const languages = el(
    "select",
    {
      ariaLabel: t("language"),
      onchange: () => {
        language = languages.value;
        localStorage.setItem("language", language);
        void open(document.querySelector("textarea")?.value);
      },
    },
    ...(known ? info.languages : [language, ...info.languages]).map((tag) =>
      el("option", { value: tag, selected: tag === (known ?? language) }, new Intl.DisplayNames(tag, { type: "language" }).of(tag) ?? tag),
    ),
  );
  document.body.replaceChildren(
    world?.cover ? el("img", { className: "backdrop", src: `/worlds/${world.cover}`, alt: "" }) : "",
    el("header", {}, el("a", { className: "brand", href: "#" }, el("img", { src: "/icon.png", alt: "" }), "Covel"), ...actions, themes, languages),
    ...content,
  );
}

function optionRow(item: Choice, control: HTMLElement) {
  return el(control instanceof HTMLInputElement ? "label" : "div", { className: "option" },
    el("span", {}, item.title, el("small", { textContent: item.summary }), item.problem && el("small", { className: "problem", textContent: item.problem })), control);
}

const download = (id: string) => el("a", { className: "action", href: `/games/${encodeURIComponent(id)}/save`, download: `${id}.json`, textContent: t("download") });
function fileDialog(id: string, deleting = false) {
  const problem = el("p", { className: "problem", role: "alert" });
  const remove = el("button", { className: "problem", textContent: t("delete") });
  remove.onclick = async () => {
    remove.disabled = true;
    const result = await post<null>(`/games/${encodeURIComponent(id)}/remove`, null);
    if (!result) return open();
    problem.textContent = t(result.error.code);
    remove.disabled = false;
  };
  const title = deleting ? t("delete_game").replace("{names}", () => id) : id;
  const dialog = el("dialog", { ariaLabel: title, onclose: () => dialog.remove() },
    el("div", { className: "adjust" }, el("p", { textContent: title }), el("small", { textContent: t("save_warning") }),
      el("div", { className: "hero-actions" }, download(id),
        el("button", { textContent: t(deleting ? "cancel" : "close"), onclick: () => dialog.close() }), deleting && remove), problem));
  document.body.append(dialog);
  dialog.showModal();
}

/** The world on the first page; another language does not change it. */
let lookingAt: string | undefined;
async function openHome(world: Start["worlds"][number] | undefined, turn = ++opening): Promise<void> {
  lookingAt = world?.id;
  delete document.documentElement.dataset.state;
  await applyTheme(world);
  if (turn !== opening) return;
  if (!world) return frame(undefined, []);
  const games = info.games.filter((game) => game.world === world.id || game.world === null);
  const latest = games[0];
  const resume = latest && el("a", { className: "action primary", href: `#/${encodeURIComponent(latest.id)}`, textContent: t("continue_latest") });
  const extensions = world.extensions.map((item) => el("input", { type: "checkbox", value: item.id, disabled: !!item.problem }));
  const enter = el("button", {
    disabled: !!world.problem,
    className: latest ? "action" : "action primary",
    textContent: latest ? t("new_game") : t("enter"),
    onclick: async () => {
      enter.disabled = true;
      const made = await post<{ id: string }>("/games", { world: world.id, language, extensions: extensions.filter((e) => e.checked).map((e) => e.value) });
      if ("id" in made) location.hash = `/${made.id}`;
      else {
        enter.disabled = false;
        problem.replaceChildren(t(made.error.code));
      }
    },
  });
  const problem = el("p", { className: "problem", role: "alert", textContent: world.problem ?? "" });
  const file = el("input", { type: "file", accept: ".json,application/json", hidden: true });
  const restore = el("button", { textContent: t("open_save"), onclick: () => file.click() });
  file.onchange = async () => {
    const chosen = file.files?.[0];
    if (!chosen) return;
    file.value = "";
    restore.disabled = true;
    const result = await post<{ id: string }>("/restore", chosen);
    if (turn !== opening) return;
    restore.disabled = false;
    if ("id" in result) location.hash = `/${result.id}`;
    else problem.textContent = t(result.error.code === "invalid_input" ? "invalid_save" : result.error.code);
  };
  const when = new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "short" });
  frame(
    world,
    [],
    el(
      "main",
      { className: "home" },
      el(
        "section",
        { className: "hero" },
        el("h1", { textContent: world.title }),
        el("p", { textContent: world.summary }),
        !info.hasModel && el("p", { className: "problem", textContent: t("no_model") }),
        ...world.extensions.map((item, i) => optionRow(item, extensions[i]!)),
        el("div", { className: "hero-actions" }, resume, enter, restore, file),
        problem,
      ),
      games.length > 0 &&
        el(
          "nav",
          { className: "games", ariaLabel: t("continue") },
          el("h2", { textContent: t("continue") }),
          el("small", { textContent: t("save_warning") }),
          ...games.map(({ id, time }) =>
            el("div", {}, el("a", { href: `#/${encodeURIComponent(id)}` },
              el("time", { dateTime: time, textContent: when.format(new Date(time)) }), el("small", { textContent: id })),
              download(id), el("button", { textContent: t("delete"), onclick: () => fileDialog(id, true) })),
          ),
        ),
      info.worlds.length > 1 &&
        el(
          "nav",
          { className: "worlds", ariaLabel: t("worlds") },
          ...info.worlds.map((other) =>
            el(
              "button",
              { ariaCurrent: String(other === world), onclick: () => void openHome(other) },
              other.cover && el("img", { src: `/worlds/${other.cover}`, alt: "" }),
              el("span", { textContent: other.title }),
            ),
          ),
        ),
    ),
  );
}

/** `encoded` is the id as it stands in an address: the browser encodes it there. */
async function openGame(encoded: string, draft: string, turn: number): Promise<void> {
  lookingAt = undefined;
  const game = info.games.find((game) => encodeURIComponent(game.id) === encoded);
  const world = info.worlds.find((world) => world.id === game?.world);
  await applyTheme(world);
  if (turn !== opening) return;
  const path = `/games/${encoded}`;
  const live = el("div", { className: "live", ariaLive: "off" }); // Read out once it is complete, not with every word.
  const story = el("div", { className: "story", ariaLive: "polite" }, live);
  /** First element of the newest answer, so a long reply pins at its first line instead of scrolling past it. */
  let anchor: HTMLElement | undefined;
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
  const storyWrap = el("div", { className: "story-wrap" }, story, toEnd);
  const notice = el("div", { className: "notice", role: "alert" });
  const focus = el("div", { className: "focus" });
  const panel = el("aside");
  const input = el("textarea", {
    value: draft,
    rows: 1,
    placeholder: t("say"),
    ariaLabel: t("say"),
    onkeydown: (event: KeyboardEvent) => {
      if (event.key === "Escape" && editing) return (event.preventDefault(), edit(undefined, true));
      // While an input method is open, Enter picks a word.
      if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
      event.preventDefault();
      composer.requestSubmit();
    },
  });
  const send = el("button", { className: "primary", textContent: t("send") });
  const stop = el("button", { className: "stop", hidden: true, textContent: t("stop"), onclick: () => void post(`${path}/stop`, null) });
  const editBanner = el(
    "div",
    { className: "editing", hidden: true },
    el("span", { textContent: t("editing") }),
    el("button", { textContent: t("cancel"), onclick: () => edit(undefined, true) }),
  );
  const composer = el(
    "form",
    {
      onsubmit: (event: SubmitEvent) => {
        event.preventDefault();
        const text = input.value.trim();
        if (!text) return;
        if (editing) void rewrite(editing.parent, text);
        else void call("main@1/respond", { text });
      },
    },
    input,
    send,
  );
  const details = el("dialog", { onclick: (event) => { if (event.target === details) details.close(); } });
  const drawerBody = el("div", { className: "drawer-body" });
  const drawer: HTMLDialogElement = el(
    "dialog",
    {
      className: "drawer",
      ariaLabel: t("panel"),
      onclick: (event) => event.target === drawer && drawer.close(),
      onclose: () => {
        main.append(panel);
        panelButton.ariaExpanded = "false";
      },
    },
    el("div", {}, el("div", { className: "drawer-head" }, el("h2", { textContent: t("panel") }), el("button", { textContent: t("close"), onclick: () => drawer.close() })), drawerBody),
  );
  const main = el("main", { className: "game" }, el("section", { className: "reading" }, storyWrap, notice, focus, editBanner, stop, composer), panel, details, drawer);
  const panelButton = el("button", {
    type: "button",
    className: "panel-toggle",
    hidden: true,
    ariaHasPopup: "dialog",
    ariaExpanded: "false",
    textContent: t("panel"),
    onclick: () => {
      drawerBody.append(panel);
      panelButton.ariaExpanded = "true";
      drawer.showModal();
    },
  });
  /** The newest step this page has seen, and whether there is one to take back. */
  let seen = 0;
  let undoable = false;
  let editing: { seq: number; parent: number } | undefined;
  let afterViews: (() => void) | undefined;
  const adjust = el("button", { textContent: t("adjust_short"), ariaLabel: t("adjust"), ariaHasPopup: "dialog" });
  const undo = el("button", { textContent: t("undo"), onclick: () => void call("kernel@1/undo", null) });
  const needsChoice = () => !focus.classList.contains("ideas") && focus.childElementCount > 0;

  function edit(step?: ShownStep, clear = false): void {
    story.querySelector(".editing-target")?.classList.remove("editing-target");
    editing = step && step.parent !== null ? { seq: step.seq, parent: step.parent } : undefined;
    editBanner.hidden = !editing;
    composer.hidden = needsChoice() && !editing;
    if (editing && step?.said) {
      story.querySelector(`.said[data-seq="${editing.seq}"]`)?.classList.add("editing-target");
      input.value = step.said;
      input.focus();
      input.setSelectionRange(step.said.length, step.said.length);
    } else if (clear) input.value = "";
    update();
  }

  /** This page waits for the answer to its own request. */
  let sending = false;
  /** The game has not said yet that it is the player's turn; another page may have made it work. */
  let working = true;
  const busy = () => sending || working;
  function update(): void {
    main.ariaBusy = String(busy());
    document.documentElement.dataset.state = busy() ? "working" : notice.childNodes.length ? "failed" : composer.hidden ? "choice" : "idle";
    for (const button of main.querySelectorAll<HTMLButtonElement>(".choices button, .said-edit")) button.disabled = busy();
    send.hidden = busy();
    stop.hidden = !busy();
    adjust.disabled = busy() || !adjust.onclick;
    undo.disabled = busy() || !undoable;
    if (!busy()) live.replaceChildren();
    else if (!live.querySelector(".waiting, .prose")) live.append(el("p", { className: "waiting", textContent: t("waiting") }));
  }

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

  /** The last call. Until it is known to have arrived, perhaps only its answer got lost, so trying again must use the same request id. */
  let last: { what: string; request: string; text?: string; arrived: boolean } | undefined;
  async function call(name: string, value: Json, retry?: () => void, at = seen) {
    if (busy()) return false;
    const what = JSON.stringify([name, value]);
    const text = name === "main@1/respond" ? (value as { text: string }).text : undefined;
    if (!last || last.arrived || last.what !== what) last = { what, request: `${Date.now()}-${Math.random()}`, text, arrived: false };
    const mine = last;
    anchor = undefined;
    if (text) {
      if (input.value.trim() === text) input.value = ""; // When trying again they may be writing the next one already.
      live.replaceChildren(el("p", { className: "said", textContent: text }));
      story.scrollTop = story.scrollHeight;
      toEnd.hidden = distance() < 80;
    }
    notice.replaceChildren();
    sending = true;
    update();
    const result = await post<Result>(`${path}/call`, { name, input: value, request: mine.request, seen: at });
    sending = false;
    if (result.ok) mine.arrived = true;
    else if (!mine.arrived) {
      report(result.error, retry ?? (() => void call(name, value, undefined, at)));
      if (name === "kernel@1/change" && result.error.code === "unavailable") notice.append(result.error.message);
      if (text) input.value ||= text;
    }
    update();
    return result.ok && result;
  }

  /** Rewinds to before an earlier utterance, waits for the new head `seen`, then sends the replacement. */
  async function rewrite(parent: number, text: string): Promise<void> {
    const before = seen;
    if (!(await call("kernel@1/goto", { step: parent }, () => void rewrite(parent, text)))) return;
    edit();
    const sendNext = () => void call("main@1/respond", { text });
    if (seen !== before) sendNext();
    else afterViews = sendNext;
  }

  function report(error: Failure, again: () => void): void {
    notice.replaceChildren(
      el("span", { textContent: t(error.code), title: error.message }),
      error.retryable && el("button", { textContent: t("retry"), onclick: again }) || "",
    );
  }

  /** What to say is only proposed: it goes into the box, where it can still be changed. */
  function choose({ call: name, input: value }: { call: string; input: Json }): void {
    if (name !== "main@1/respond") return void call(name, value);
    input.value = (value as { text: string }).text;
    input.focus();
  }

  /** Last seen bar fractions, so a rise or fall can be highlighted briefly on the next update. */
  let shares: Map<string, number> | undefined;
  /** In the panel, a card with a longer text shows only its title until somebody wants to know more. */
  const drawPanel = ({ plugin, block }: ViewBlock, nextShares?: Map<string, number>): HTMLElement => {
    if (block.type !== "card" || block.text === undefined || block.rows.length === 0) return draw(block, false, plugin, nextShares);
    const open = () => {
      details.ariaLabel = block.title;
      details.replaceChildren(el("div", {}, draw(block, false, plugin), el("button", { textContent: t("close"), onclick: () => details.close() }))); // So a click on the dialog itself is one beside it.
      details.showModal();
    };
    const button = el("button", { className: "card more", textContent: block.title, ariaHasPopup: "dialog", onclick: open });
    button.dataset.plugin = plugin;
    return button;
  };
  const openGroups = new Set<string>();
  const drawGroup = (items: ViewBlock[], nextShares: Map<string, number>): HTMLElement[] => {
    const plugin = items[0]!.plugin;
    if (items.length < 2 || items.some(({ block }) => block.type !== "card")) return items.map((item) => drawPanel(item, nextShares));
    const titles = items.map(({ block }) => (block.type === "card" ? block.title : "")).filter(Boolean);
    const group = el(
      "details",
      { className: "group", open: openGroups.has(plugin), ontoggle: () => (group.open ? openGroups.add(plugin) : openGroups.delete(plugin)) },
      el("summary", {}, el("span", { className: "group-title", textContent: titles.slice(0, 2).join(", ") }), el("span", { className: "count", textContent: String(items.length) })),
      el("div", { className: "group-body" }, ...items.map((item) => drawPanel(item, nextShares))),
    );
    group.dataset.plugin = plugin;
    return [group];
  };
  const draw = (block: ReadableBlock, isStory = false, plugin?: string, nextShares?: Map<string, number>): HTMLElement => {
    let node: HTMLElement;
    if (block.type === "text")
      node = isStory ? prose(block.text) : el("p", { className: "message", textContent: block.text });
    else if (block.type === "card")
      node = el(
        "section",
        { className: "card" },
        block.image !== undefined && el("img", { src: `/worlds/${block.image}`, alt: "" }),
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
    else
      node = el("div", { className: "choices" }, ...block.options.map((option) => el("button", { textContent: option.label, onclick: () => choose(option) })));
    if (plugin) node.dataset.plugin = plugin;
    return node;
  };
  function adjustGame({ on, main, extensions, seen, canPropose }: Extract<ScreenEvent, { type: "views" }>) {
    const change = (input: Json) => {
      details.close();
      void call("kernel@1/change", input, undefined, seen);
    };
    const close = el("button", { textContent: t("close"), onclick: () => details.close() });
    const head = el("div", { className: "drawer-head" }, el("h2", { textContent: t("adjust") }), close);
    const wish = el("textarea", { placeholder: t("wish"), ariaLabel: t("wish"), required: true });
    const form = el("form", {}, wish, el("button", { className: "primary", textContent: t("review") }));
    const result = el("div", { ariaLive: "polite" });
    form.onsubmit = async (event) => {
      event.preventDefault();
      if (!wish.value.trim()) return;
      const wait = el("button", { textContent: t("stop"), onclick: stop.onclick });
      body.replaceChildren(head, wait);
      const answer = await call("propose@1/propose", { text: wish.value }, () => adjust.click(), seen);
      if (!body.isConnected || !details.open) return;
      if (!answer) return details.close();
      const { add, note } = answer.value as Proposal;
      const cards = proposalCards(add, info.plugins, language);
      if (!cards.length) {
        result.textContent = note ?? t("invalid_input");
        body.replaceChildren(head, form, result, choices);
      } else body.replaceChildren(head, ...cards.map((card) => draw(card)),
        el("div", { className: "choices" }, el("button", { textContent: t("cancel"), onclick: () => details.close() }),
          el("button", { className: "primary", textContent: t("confirm"), onclick: () => change({ add }) })));
    };
    const available = world?.extensions.filter((e) => !extensions.includes(e.id)) ?? [];
    const choices = el("div", {},
      available.length > 0 && el("h3", { textContent: t("extensions") }),
      ...available.map((e) => optionRow(e, el("button", { textContent: t("add"), disabled: !!e.problem, onclick: () => change({ extension: e.id }) }))),
      el("h3", { textContent: t("plugins") }),
      ...info.plugins.filter((p) => p.id !== main).map((p) => {
        const checked = on.includes(p.id);
        return optionRow(p, el("input", { type: "checkbox", role: "switch", checked, onchange: () => change({ [checked ? "off" : "on"]: [p.id] }) }));
      }));
    const offer = info.hasModel ? canPropose && form : el("small", { textContent: t("no_model") });
    const body = el("div", { className: "adjust" }, head, offer, result, choices);
    details.ariaLabel = t("adjust");
    details.replaceChildren(body);
    details.showModal();
  }
  function drawSaid(step: ShownStep): HTMLElement {
    const bubble = el("div", { className: "said" }, el("span", { className: "said-text", textContent: step.said }));
    bubble.dataset.seq = String(step.seq);
    if (editing?.seq === step.seq) bubble.classList.add("editing-target");
    if (step.parent !== null) bubble.append(el("button", { className: "said-edit", textContent: t("edit"), onclick: () => !busy() && edit(step) }));
    return bubble;
  }
  function drawStep(step: ShownStep): Node[] {
    if (last && !last.arrived && step.request === last.request) {
      last.arrived = true;
      if (!sending && input.value === last.text) input.value = "";
    }
    return [...(step.said ? [drawSaid(step)] : []), ...step.shows.map(({ block, story }) => draw(block, story))];
  }

  let preview = "";
  function receive(event: ScreenEvent): void {
    switch (event.type) {
      case "removed":
        leave();
        return frame(world, [], el("p", { className: "notice", role: "alert", textContent: t("removed") }));
      case "screen":
        details.close(); // What it shows may have been undone.
        drawer.close();
        if (editing && !event.steps.some((step) => step.seq === editing!.seq)) edit();
        notice.replaceChildren();
        preview = "";
        anchor = undefined;
        working = true;
        live.replaceChildren();
        story.replaceChildren(...event.steps.flatMap(drawStep), live);
        story.scrollTop = story.scrollHeight;
        break;
      case "step": {
        if (details.querySelector(".adjust")) details.close();
        notice.replaceChildren();
        preview = "";
        working = true; // Until the views come: the game may go on by itself.
        live.replaceChildren();
        const nodes = drawStep(event.step);
        live.before(...nodes);
        anchor =
          nodes.find((n): n is HTMLElement => n instanceof HTMLElement && n.classList.contains("prose")) ??
          (anchor ?? nodes.find((n): n is HTMLElement => n instanceof HTMLElement));
        break;
      }
      case "preview":
        working = true;
        preview += event.text;
        live.querySelector(".waiting, .prose")?.remove();
        live.append((anchor = prose(preview, true)));
        break;
      case "failed":
        working = false;
        report(event.error, () => void open(input.value)); // Whoever opens a game sets it going again.
        break;
      case "views": {
        preview = "";
        working = false;
        seen = event.seen;
        adjust.onclick = event.main ? () => adjustGame(event) : null;
        undoable = event.undo;
        const nextShares = new Map<string, number>();
        panel.replaceChildren(...groupPanel(event.panel).flatMap((group) => drawGroup(group, nextShares)));
        panelButton.hidden = event.panel.length === 0;
        if (panelButton.hidden && drawer.open) drawer.close();
        focus.replaceChildren(...[...event.focus, ...event.ideas].map(({ plugin, block }) => draw(block, false, plugin, nextShares)));
        shares = nextShares;
        // Who has to choose cannot type; who only gets ideas can.
        focus.classList.toggle("ideas", event.focus.length === 0);
        composer.hidden = event.focus.length > 0 && !editing;
        if (composer.hidden) {
          if (document.activeElement === document.body) focus.querySelector("button")?.focus(); // The one just used is gone.
        } else if (matchMedia("(hover: hover)").matches) input.focus();
        break;
      }
    }
    update();
    if (event.type === "views" && afterViews) {
      const next = afterViews;
      afterViews = undefined;
      next();
    }
  }

  const left = new AbortController();
  leave = () => {
    left.abort();
    delete document.documentElement.dataset.state;
  };
  matchMedia("(min-width: 64rem)").addEventListener("change", (event) => event.matches && drawer.open && drawer.close(), { signal: left.signal });
  addEventListener(
    "keydown",
    (event) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
      if (!/^[1-9]$/.test(event.key) || busy() || document.querySelector("dialog[open]")) return;
      if (document.activeElement?.matches("input, textarea, select, [contenteditable]")) return;
      const button = focus.querySelectorAll<HTMLButtonElement>(".choices button")[Number(event.key) - 1];
      if (button && !button.disabled) (event.preventDefault(), button.click());
    },
    { signal: left.signal },
  );
  /** Like an EventSource, which can only GET, see the server. */
  async function listen(): Promise<void> {
    const response = await fetch(address(`${path}/events`), { ...json, body: "null", signal: left.signal });
    if (!response.ok) {
      const { error } = (await response.json()) as Extract<Result, { ok: false }>; // Fails for the page of a broken proxy, which is worth another try.
      if (error.code === "not_found") return receive({ type: "removed" });
      working = false;
      report(error, () => void open(input.value));
      return update();
    }
    let buffer = "";
    for (const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader(); ; ) {
      const { value, done } = await reader.read();
      if (done) break;
      const events = (buffer + value).split("\n\n");
      buffer = events.pop()!;
      for (const event of events) if (event.startsWith("data: ")) grow(() => receive(JSON.parse(event.slice("data: ".length))));
    }
    throw new Error("The connection ended");
  }
  const connect = (): void =>
    void listen().catch(() => {
      if (left.signal.aborted) return;
      notice.replaceChildren(t("offline"));
      update();
      setTimeout(() => left.signal.aborted || connect(), 2000);
    });
  connect();

  const save = game && el("button", { textContent: t("download"), onclick: () => fileDialog(game.id) });
  frame(world, [el("h1", { textContent: world?.title ?? game?.id ?? "" }), save, panelButton, adjust, undo], main);
  update();
}

/** Safe DOM formatting of story text; streaming adds an unfinished caret at the end. */
function prose(text: string, streaming = false): HTMLElement {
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

addEventListener("hashchange", () => void open());
void open();
