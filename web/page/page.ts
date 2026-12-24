import type { Failure, Json, ReadableBlock, Result } from "#kernel";
import type { ScreenEvent, ShownStep, Start, ViewBlock } from "../messages.ts";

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
async function post<T>(path: string, body: Json): Promise<T | Extract<Result, { ok: false }>> {
  try {
    const response = await fetch(path, { ...json, body: JSON.stringify(body) });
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
  else await openHome(info.worlds.find((world) => world.id === lookingAt) ?? info.worlds[0], turn);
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

/** The world on the first page; another language does not change it. */
let lookingAt: string | undefined;
async function openHome(world: Start["worlds"][number] | undefined, turn = ++opening): Promise<void> {
  lookingAt = world?.id;
  await applyTheme(world);
  if (turn !== opening) return;
  if (!world) return frame(undefined, []);
  const enter = el("button", {
    className: "primary",
    textContent: t("enter"),
    onclick: async () => {
      enter.disabled = true;
      const made = await post<{ id: string }>("/games", { world: world.id, language });
      if ("id" in made) location.hash = `/${made.id}`;
      else {
        enter.disabled = false;
        problem.replaceChildren(t(made.error.code));
      }
    },
  });
  const problem = el("p", { className: "problem", role: "alert" });
  const when = new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "short" });
  const games = info.games.filter((game) => game.world === world.id || game.world === null);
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
        enter,
        problem,
      ),
      games.length > 0 &&
        el(
          "nav",
          { className: "games", ariaLabel: t("continue") },
          el("h2", { textContent: t("continue") }),
          ...games.map((game) =>
            el("a", { href: `#/${encodeURIComponent(game.id)}` }, el("time", { dateTime: game.time, textContent: when.format(new Date(game.time)) }), el("small", { textContent: game.id.replace(`${world.id}-`, "") })),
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
  const game = info.games.find((game) => encodeURIComponent(game.id) === encoded);
  const world = info.worlds.find((world) => world.id === game?.world);
  await applyTheme(world);
  if (turn !== opening) return;
  const path = `/games/${encoded}`;
  const live = el("div", { className: "live", ariaLive: "off" }); // Read out once it is complete, not with every word.
  const story = el("div", { className: "story", ariaLive: "polite" }, live);
  const notice = el("div", { className: "notice", role: "alert" });
  const focus = el("div", { className: "focus" });
  const panel = el("aside");
  const input = el("textarea", {
    value: draft,
    rows: 1,
    placeholder: t("say"),
    ariaLabel: t("say"),
    onkeydown: (event: KeyboardEvent) => {
      // While an input method is open, Enter picks a word.
      if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
      event.preventDefault();
      composer.requestSubmit();
    },
  });
  const send = el("button", { className: "primary", textContent: t("send") });
  const stop = el("button", { type: "button", textContent: t("stop"), onclick: () => void post(`${path}/stop`, null) });
  const composer = el(
    "form",
    {
      onsubmit: (event: SubmitEvent) => {
        event.preventDefault();
        const text = input.value.trim();
        if (text) void call("main@1/respond", { text });
      },
    },
    input,
    send,
    stop,
  );
  const details = el("dialog");
  details.onclick = ({ target }) => target === details && details.close();
  const main = el("main", { className: "game" }, el("section", { className: "reading" }, story, notice, focus, composer), panel, details);
  /** The newest step this page has seen, and whether there is one to take back. */
  let seen = 0;
  let undoable = false;
  const undo = el("button", { textContent: t("undo"), onclick: () => void call("kernel@1/undo", null) });

  /** This page waits for the answer to its own request. */
  let sending = false;
  /** The game has not said yet that it is the player's turn; another page may have made it work. */
  let working = true;
  const busy = () => sending || working;
  function update(): void {
    main.ariaBusy = String(busy());
    for (const button of main.querySelectorAll<HTMLButtonElement>(".choices button")) button.disabled = busy();
    send.hidden = busy();
    stop.hidden = !busy();
    undo.disabled = busy() || !undoable;
    if (!busy()) live.replaceChildren();
    else if (!live.querySelector(".waiting, .prose")) live.append(el("p", { className: "waiting", textContent: t("waiting") }));
  }

  /** Follows the end of the story unless the player has scrolled up to read. */
  function grow(change: () => void): void {
    const following = story.scrollHeight - story.scrollTop - story.clientHeight < 120;
    change();
    if (following) story.scrollTop = story.scrollHeight;
  }

  /** The last call. Until it is known to have arrived, perhaps only its answer got lost, so trying again must use the same request id. */
  let last: { what: string; request: string; text?: string; arrived: boolean } | undefined;
  async function call(name: string, value: Json): Promise<void> {
    if (busy()) return;
    const what = JSON.stringify([name, value]);
    const text = name === "main@1/respond" ? (value as { text: string }).text : undefined;
    if (!last || last.arrived || last.what !== what) last = { what, request: `${Date.now()}-${Math.random()}`, text, arrived: false };
    const mine = last;
    if (text) {
      if (input.value.trim() === text) input.value = ""; // When trying again they may be writing the next one already.
      live.replaceChildren(el("p", { className: "said", textContent: text }));
      story.scrollTop = story.scrollHeight;
    }
    notice.replaceChildren();
    sending = true;
    update();
    const result = await post<Result>(`${path}/call`, { name, input: value, request: mine.request, seen });
    sending = false;
    if (result.ok) mine.arrived = true;
    else if (!mine.arrived) {
      report(result.error, () => void call(name, value));
      if (text) input.value ||= text;
    }
    update();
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

  /** In the panel, a card with a longer text shows only its title until somebody wants to know more. */
  const drawPanel = ({ plugin, block }: ViewBlock): HTMLElement => {
    if (block.type !== "card" || block.text === undefined || block.rows.length === 0) return draw(block, false, plugin);
    const open = () => {
      const close = el("button", { textContent: t("close"), onclick: () => details.close() });
      details.ariaLabel = block.title;
      details.replaceChildren(el("div", {}, draw(block, false, plugin), close)); // So a click on the dialog itself is one beside it.
      details.showModal();
    };
    const button = el("button", { className: "card more", textContent: block.title, ariaHasPopup: "dialog", onclick: open });
    button.dataset.plugin = plugin;
    return button;
  };
  const draw = (block: ReadableBlock, isStory = false, plugin?: string): HTMLElement => {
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
        ...block.rows.map(({ name, value, share }) =>
          el(
            "div",
            { className: "row" },
            el("span", { textContent: name }),
            el("span", { textContent: value }),
            share !== undefined && el("progress", { value: share, ariaLabel: name }),
          ),
        ),
      );
    else
      node = el(
        "div",
        { className: "choices" },
        ...block.options.map((option) => el("button", { textContent: option.label, onclick: () => choose(option) })),
      );
    if (plugin) node.dataset.plugin = plugin;
    return node;
  };
  function drawStep(step: ShownStep): Node[] {
    if (last && !last.arrived && step.request === last.request) {
      last.arrived = true;
      if (!sending && input.value === last.text) input.value = "";
    }
    return [
      ...(step.said ? [el("p", { className: "said", textContent: step.said })] : []),
      ...step.shows.map(({ block, story }) => draw(block, story)),
    ];
  }

  let preview = "";
  function receive(event: ScreenEvent): void {
    switch (event.type) {
      case "screen":
        details.close(); // What it shows may have been undone.
        notice.replaceChildren();
        preview = "";
        working = true;
        live.replaceChildren();
        story.replaceChildren(...event.steps.flatMap(drawStep), live);
        break;
      case "step":
        notice.replaceChildren();
        preview = "";
        working = true; // Until the views come: the game may go on by itself.
        live.replaceChildren();
        live.before(...drawStep(event.step));
        break;
      case "preview":
        working = true;
        preview += event.text;
        live.querySelector(".waiting, .prose")?.remove();
        live.append(prose(preview));
        break;
      case "failed":
        working = false;
        report(event.error, () => void open(input.value)); // Whoever opens a game sets it going again.
        break;
      case "views":
        preview = "";
        working = false;
        seen = event.seen;
        undoable = event.undo;
        panel.replaceChildren(...event.panel.map(drawPanel));
        focus.replaceChildren(...[...event.focus, ...event.ideas].map(({ plugin, block }) => draw(block, false, plugin)));
        // Who has to choose cannot type; who only gets ideas can.
        composer.hidden = event.focus.length > 0;
        focus.classList.toggle("ideas", !composer.hidden);
        if (composer.hidden) {
          if (document.activeElement === document.body) focus.querySelector("button")?.focus(); // The one just used is gone.
        } else if (matchMedia("(hover: hover)").matches) input.focus();
    }
    update();
  }

  const left = new AbortController();
  leave = () => left.abort();
  /** Like an EventSource, which can only GET, see the server. */
  async function listen(): Promise<void> {
    const response = await fetch(address(`${path}/events`), { ...json, body: "null", signal: left.signal });
    if (!response.ok) {
      const { error } = (await response.json()) as Extract<Result, { ok: false }>; // Fails for the page of a broken proxy, which is worth another try.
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
      setTimeout(() => left.signal.aborted || connect(), 2000);
    });
  connect();

  frame(world, [el("h1", { textContent: world?.title ?? game?.id ?? "" }), undo], main);
  update();
}

/** A blank line starts a new paragraph. */
const prose = (text: string) => el("div", { className: "prose" }, ...text.trim().split(/\n\s*\n/).map((part) => el("p", { textContent: part })));

addEventListener("hashchange", () => void open());
void open();
