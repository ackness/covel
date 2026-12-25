import type { Failure, Json, ReadableBlock, Result } from "#kernel";
import type { Proposal } from "#contracts/propose";
import type { Choice, ScreenEvent, ShownStep, Start, ViewBlock } from "../messages.ts";
import { initialWorld, parseProse, proposalCards, type Inline } from "./format.ts";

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

function svgIcon(paths: string[]): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.8");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  for (const d of paths) {
    const p = document.createElementNS(ns, "path");
    p.setAttribute("d", d);
    svg.append(p);
  }
  return svg;
}

const ICONS = {
  worlds: ["M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Z", "M2 12h20", "M12 2a15 15 0 0 1 0 20", "M12 2a15 15 0 0 0 0 20"],
  session: ["M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"],
  plugins: ["M12 2v4", "M12 18v4", "M4.93 4.93l2.83 2.83", "M16.24 16.24l2.83 2.83", "M2 12h4", "M18 12h4", "M4.93 19.07l2.83-2.83", "M16.24 7.76l2.83-2.83"],
  sun: ["M12 4V2", "M12 22v-2", "M4.93 4.93 3.51 3.51", "M20.49 20.49l-1.42-1.42", "M2 12h2", "M20 12h2", "M4.93 19.07l-1.42 1.42", "M20.49 3.51l-1.42 1.42", "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z"],
  moon: ["M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79Z"],
  settings: ["M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z", "M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"],
  back: ["M15 18l-6-6 6-6"],
  more: ["M5 12a1 1 0 1 0 2 0a1 1 0 1 0 -2 0", "M11 12a1 1 0 1 0 2 0a1 1 0 1 0 -2 0", "M17 12a1 1 0 1 0 2 0a1 1 0 1 0 -2 0"],
  panel: ["M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5Z", "M15 3v18"],
};

let language = localStorage.getItem("language") ?? navigator.language;
let theme = localStorage.getItem("theme") ?? "panel";
let mode = (localStorage.getItem("mode") as "dark" | "light" | null) ?? null;
let readingWidth = localStorage.getItem("readingWidth") ?? "normal";
let info: Start;
const t = (key: string) => info.texts[key] ?? key;
const address = (path: string) => `${path}?language=${encodeURIComponent(language)}`;

function resolvedTheme(world: Start["worlds"][number] | undefined) {
  const own = world?.theme ?? "panel";
  const wanted = theme === "follow" ? own : theme;
  const active = [wanted, own, "panel"].find((id) => info.themes.some((known) => known.id === id));
  const meta = info.themes.find((item) => item.id === active);
  return { active, own, meta };
}

function activeMode(meta: Start["themes"][number] | undefined): "dark" | "light" {
  const modes = meta?.modes ?? ["dark"];
  return mode && modes.includes(mode) ? mode : modes[0]!;
}

/** The theme the player chose or the world asks for. What a world adds was made for its own theme only. */
function styles(world: Start["worlds"][number] | undefined): string[] {
  const { active, own } = resolvedTheme(world);
  return [...(active ? [`/themes/${active}/theme.css`] : []), ...(world?.style && active === own ? [`/worlds/${world.id}/${world.style}`] : [])];
}

let themeTurn = 0;
/** Waits for the new styles before the old ones go, and pages are drawn after it, so nobody sees a wrong look. */
async function applyTheme(world: Start["worlds"][number] | undefined): Promise<void> {
  const turn = ++themeTurn;
  const { active, meta } = resolvedTheme(world);
  if (active) document.documentElement.dataset.theme = active;
  document.documentElement.dataset.mode = activeMode(meta);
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
  document.documentElement.dataset.width = readingWidth;
  const locale = new Intl.Locale(language) as Intl.Locale & { getTextInfo?: () => { direction: string } };
  document.documentElement.dir = locale.getTextInfo?.().direction ?? "ltr";
  const game = location.hash.slice(2);
  if (game) await openGame(game, draft, turn);
  else await openHome(initialWorld(info, lookingAt), turn);
}

function openSettings(world: Start["worlds"][number] | undefined, onModeChange: () => void, focusModels = false): void {
  const base = (tag: string) => new Intl.Locale(tag).language;
  const known = info.languages.find((tag) => tag === language) ?? info.languages.find((tag) => base(tag) === base(language));
  const validTheme = theme === "follow" || info.themes.some((item) => item.id === theme) ? theme : "panel";
  const themes = el(
    "select",
    {
      ariaLabel: t("theme"),
      onchange: async () => {
        theme = themes.value;
        localStorage.setItem("theme", theme);
        await applyTheme(world);
        syncModeRow();
        onModeChange();
      },
    },
    ...info.themes.map((item) => el("option", { value: item.id, selected: item.id === validTheme }, item.title)),
    el("option", { value: "follow", selected: validTheme === "follow" }, t("follow_world")),
  );
  const languages = el(
    "select",
    {
      ariaLabel: t("language"),
      onchange: () => {
        language = languages.value;
        localStorage.setItem("language", language);
        dialog.close();
        void open(document.querySelector("textarea")?.value);
      },
    },
    ...(known ? info.languages : [language, ...info.languages]).map((tag) =>
      el("option", { value: tag, selected: tag === (known ?? language) }, new Intl.DisplayNames(tag, { type: "language" }).of(tag) ?? tag),
    ),
  );
  const modeButton = el("button", {
    type: "button",
    onclick: () => {
      const next = activeMode(resolvedTheme(world).meta) === "dark" ? "light" : "dark";
      mode = next;
      localStorage.setItem("mode", next);
      document.documentElement.dataset.mode = next;
      syncModeRow();
      onModeChange();
    },
  });
  const modeRow = el("div", { className: "settings-row" }, el("span", { textContent: t("appearance") }), modeButton);
  const syncModeRow = () => {
    const meta = resolvedTheme(world).meta;
    const dual = (meta?.modes.length ?? 1) > 1;
    modeRow.hidden = !dual;
    modeButton.textContent = activeMode(meta) === "dark" ? t("light_mode") : t("dark_mode");
  };
  syncModeRow();
  const widths = el(
    "select",
    {
      ariaLabel: t("reading_width"),
      onchange: () => {
        readingWidth = widths.value;
        localStorage.setItem("readingWidth", readingWidth);
        document.documentElement.dataset.width = readingWidth;
      },
    },
    el("option", { value: "narrow", selected: readingWidth === "narrow" }, t("width_narrow")),
    el("option", { value: "normal", selected: readingWidth === "normal" }, t("width_normal")),
    el("option", { value: "wide", selected: readingWidth === "wide" }, t("width_wide")),
  );
  const modelsSection = el("section", { className: "settings-section" }, el("h3", { textContent: t("models") }));
  if (info.canEditModels) {
    modelsSection.append(el("small", { textContent: t("models_shared_note") }));
    type DraftProvider = { name: string; url: string; apiKey: string; hasKey: boolean; keySource: "env" | "file" | "none" };
    const draftProviders: DraftProvider[] = info.modelConfig.providers.map((p) => ({ ...p, apiKey: "" }));
    if (draftProviders.length === 0) draftProviders.push({ name: "main", url: "", apiKey: "", hasKey: false, keySource: "none" });
    const providersBox = el("div", { className: "provider-list" });
    const renderProviders = () => {
      providersBox.replaceChildren(
        ...draftProviders.map((p, idx) => {
          const nameInput = el("input", { type: "text", value: p.name, placeholder: t("provider_name"), ariaLabel: t("provider_name"), oninput: () => { p.name = nameInput.value; } });
          const urlInput = el("input", { type: "url", value: p.url, placeholder: "https://api.example.com/v1", ariaLabel: t("provider_url"), oninput: () => { p.url = urlInput.value; } });
          const keyHint = p.keySource === "env" ? t("key_env_hint") : p.hasKey ? t("key_saved_hint") : t("key_none_hint");
          const keyInput = el("input", { type: "password", value: p.apiKey, placeholder: keyHint, ariaLabel: t("api_key"), autocomplete: "off", oninput: () => { p.apiKey = keyInput.value; } });
          const removeBtn = el("button", {
            type: "button",
            className: "problem",
            textContent: t("delete"),
            onclick: () => { draftProviders.splice(idx, 1); renderProviders(); },
          });
          return el(
            "div",
            { className: "provider-card" },
            el("div", { className: "provider-row" }, nameInput, removeBtn),
            urlInput,
            keyInput,
          );
        }),
      );
    };
    renderProviders();
    const addProviderBtn = el("button", {
      type: "button",
      textContent: t("add_provider"),
      onclick: () => { draftProviders.push({ name: "", url: "", apiKey: "", hasKey: false, keySource: "none" }); renderProviders(); },
    });
    const roles: [string, string, boolean][] = [
      ["default", "role_default", true],
      ["narrate", "role_narrate", false],
      ["judge", "role_judge", false],
      ["suggest", "role_suggest", false],
    ];
    const roleInputs = new Map<string, HTMLInputElement>();
    const rolesBox = el(
      "div",
      { className: "settings-grid" },
      ...roles.map(([key, labelKey, required]) => {
        const input = el("input", {
          type: "text",
          value: info.modelConfig.text[key] ?? "",
          placeholder: required ? t("role_placeholder") : t("role_optional"),
          ariaLabel: t(labelKey),
        });
        roleInputs.set(key, input);
        return el("div", { className: "settings-row" }, el("span", { textContent: t(labelKey) }), input);
      }),
    );
    const statusMsg = el("small", { className: "models-status", ariaLive: "polite" });
    const testBtn = el("button", {
      type: "button",
      textContent: t("test_connection"),
      onclick: async () => {
        const target = (roleInputs.get("default")?.value ?? "").trim();
        const slash = target.indexOf("/");
        const provName = slash > 0 ? target.slice(0, slash) : draftProviders[0]?.name.trim() ?? "";
        const modelName = slash > 0 ? target.slice(slash + 1) : "";
        const draft = draftProviders.find((p) => p.name.trim() === provName);
        if (!provName || !modelName || !draft?.url.trim()) {
          statusMsg.className = "models-status problem";
          statusMsg.textContent = t("invalid_input");
          return;
        }
        testBtn.disabled = true;
        statusMsg.className = "models-status";
        statusMsg.textContent = t("testing");
        const res = await post<{ ok: true } | { ok: false; error: string }>("/models/test", {
          provider: provName,
          model: modelName,
          url: draft.url.trim(),
          ...(draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}),
        });
        testBtn.disabled = false;
        if ("ok" in res && res.ok) {
          statusMsg.className = "models-status";
          statusMsg.textContent = t("test_ok");
        } else {
          statusMsg.className = "models-status problem";
          const errText = "error" in res ? (typeof res.error === "string" ? res.error : res.error.message) : t("unavailable");
          statusMsg.textContent = errText;
        }
      },
    });
    const saveBtn = el("button", {
      type: "button",
      className: "primary",
      textContent: t("save"),
      onclick: async () => {
        saveBtn.disabled = true;
        statusMsg.className = "models-status";
        statusMsg.textContent = "";
        const providers = draftProviders
          .filter((p) => p.name.trim() || p.url.trim())
          .map((p) => ({
            name: p.name.trim(),
            url: p.url.trim(),
            ...(p.apiKey.trim() ? { apiKey: p.apiKey.trim() } : {}),
          }));
        const text: Record<string, string> = {};
        for (const [k, inp] of roleInputs) text[k] = inp.value.trim();
        const res = await post<{ ok: true; modelConfig: Start["modelConfig"] }>("/models", { providers, text });
        saveBtn.disabled = false;
        if ("ok" in res && res.ok) {
          info.modelConfig = res.modelConfig;
          info.models = res.modelConfig.text;
          info.hasModel = Boolean(res.modelConfig.text.default);
          document.querySelector(".no-model-bar")?.toggleAttribute("hidden", info.hasModel);
          draftProviders.splice(0, draftProviders.length, ...res.modelConfig.providers.map((p) => ({ ...p, apiKey: "" })));
          renderProviders();
          statusMsg.textContent = t("saved");
        } else {
          statusMsg.className = "models-status problem";
          statusMsg.textContent = res.error.message || t(res.error.code);
        }
      },
    });
    modelsSection.append(
      el("h4", { textContent: t("providers") }),
      providersBox,
      addProviderBtn,
      rolesBox,
      el("div", { className: "save-actions" }, testBtn, saveBtn),
      statusMsg,
    );
  } else {
    const modelEntries = Object.entries(info.models);
    modelsSection.append(
      modelEntries.length > 0
        ? el("dl", { className: "readonly-list" }, ...modelEntries.flatMap(([role, name]) => [el("dt", { textContent: role }), el("dd", { textContent: name })]))
        : el("small", { textContent: t("no_model") }),
    );
  }
  const allExtensions = info.worlds.flatMap((w) => w.extensions.map((ext) => ({ ...ext, worldTitle: w.title })));
  const pluginsSection = el(
    "section",
    { className: "settings-section" },
    el("h3", { textContent: t("plugins") }),
    ...info.plugins.map((p) =>
      el(
        "div",
        { className: "readonly-item" },
        el("strong", { textContent: p.title }),
        p.summary && el("small", { textContent: p.summary }),
        p.problem && el("small", { className: "problem", textContent: p.problem }),
      ),
    ),
    allExtensions.length > 0 && el("h3", { textContent: t("extensions") }),
    ...allExtensions.map((ext) =>
      el(
        "div",
        { className: "readonly-item" },
        el("strong", { textContent: `${ext.title} (${ext.worldTitle})` }),
        ext.summary && el("small", { textContent: ext.summary }),
        ext.problem && el("small", { className: "problem", textContent: ext.problem }),
      ),
    ),
  );
  const dialog: HTMLDialogElement = el(
    "dialog",
    { className: "settings-dialog", ariaLabel: t("settings"), onclick: (e) => e.target === dialog && dialog.close(), onclose: () => dialog.remove() },
    el(
      "div",
      { className: "adjust" },
      el("div", { className: "drawer-head" }, el("h2", { textContent: t("settings") }), el("button", { textContent: t("close"), onclick: () => dialog.close() })),
      el(
        "div",
        { className: "settings-grid" },
        el("div", { className: "settings-row" }, el("span", { textContent: t("language") }), languages),
        el("div", { className: "settings-row" }, el("span", { textContent: t("theme") }), themes),
        modeRow,
        el("div", { className: "settings-row" }, el("span", { textContent: t("reading_width") }), widths),
      ),
      modelsSection,
      pluginsSection,
    ),
  );
  document.body.append(dialog);
  dialog.showModal();
  if (focusModels) modelsSection.scrollIntoView({ block: "start" });
}

function frame(
  world: Start["worlds"][number] | undefined,
  options: { inGame?: boolean; gameId?: string; topbar?: HTMLElement; onPlugins?: () => void },
  ...content: Node[]
): { syncMode: () => void; openSettings: () => void; toggleMode: () => void } {
  document.title = world ? `${world.title} - Covel` : "Covel";
  const sessionId = options.gameId ?? info.games[0]?.id;
  const worldsLink = el("a", { className: "rail-item", href: "#", ariaCurrent: options.inGame ? "" : "page" }, svgIcon(ICONS.worlds), el("span", { textContent: t("worlds") }));
  const sessionLink = sessionId
    ? el("a", { className: "rail-item", href: `#/${encodeURIComponent(sessionId)}`, ariaCurrent: options.inGame ? "page" : "" }, svgIcon(ICONS.session), el("span", { textContent: t("session") }))
    : undefined;
  const pluginsBtn = options.inGame && options.onPlugins
    ? el("button", { type: "button", className: "rail-item", onclick: options.onPlugins }, svgIcon(ICONS.plugins), el("span", { textContent: t("plugins") }))
    : undefined;
  const modeBtn = el("button", { type: "button", className: "rail-item" });
  const syncMode = () => {
    const meta = resolvedTheme(world).meta;
    const dual = (meta?.modes.length ?? 1) > 1;
    modeBtn.hidden = !dual;
    const isDark = activeMode(meta) === "dark";
    modeBtn.title = isDark ? t("light_mode") : t("dark_mode");
    modeBtn.ariaLabel = modeBtn.title;
    modeBtn.replaceChildren(svgIcon(isDark ? ICONS.sun : ICONS.moon));
  };
  const toggleMode = () => {
    const meta = resolvedTheme(world).meta;
    if ((meta?.modes.length ?? 1) <= 1) return;
    mode = activeMode(meta) === "dark" ? "light" : "dark";
    localStorage.setItem("mode", mode);
    document.documentElement.dataset.mode = mode;
    syncMode();
  };
  modeBtn.onclick = toggleMode;
  syncMode();
  const settingsHandler = (focusModels = false) => openSettings(world, syncMode, focusModels);
  const settingsBtn = el("button", { type: "button", className: "rail-item", onclick: () => settingsHandler(false), ariaLabel: t("settings") }, svgIcon(ICONS.settings), el("span", { textContent: t("settings") }));
  const rail = el(
    "nav",
    { className: "rail", ariaLabel: "Covel" },
    el("a", { className: "rail-brand", href: "#", ariaLabel: "Covel" }, el("img", { src: "/icon.png", alt: "" })),
    el("div", { className: "rail-main" }, worldsLink, sessionLink, pluginsBtn),
    el("div", { className: "rail-foot" }, modeBtn, settingsBtn),
  );
  const workspace = el("div", { className: "workspace" }, options.topbar, ...content);
  document.body.replaceChildren(
    world?.cover ? el("img", { className: "backdrop", src: `/worlds/${world.cover}`, alt: "" }) : "",
    el("div", { className: "shell" }, rail, workspace),
  );
  return { syncMode, openSettings: settingsHandler, toggleMode };
}

function optionRow(item: Choice, control: HTMLElement) {
  return el(control instanceof HTMLInputElement ? "label" : "div", { className: "option" },
    el("span", {}, item.title, el("small", { textContent: item.summary }), item.problem && el("small", { className: "problem", textContent: item.problem })), control);
}

const download = (id: string) => el("a", { className: "action", href: `/games/${encodeURIComponent(id)}/save`, download: `${id}.json`, textContent: t("download") });
function askRemoval(id: string) {
  const problem = el("p", { className: "problem", role: "alert" });
  const remove = el("button", { className: "problem", textContent: t("delete") });
  remove.onclick = async () => {
    remove.disabled = true;
    const result = await post<null>(`/games/${encodeURIComponent(id)}/remove`, null);
    if (!result) return open();
    problem.textContent = t(result.error.code);
    remove.disabled = false;
  };
  const title = t("delete_game").replace("{names}", () => id);
  const dialog = el("dialog", { ariaLabel: title, onclose: () => dialog.remove() },
    el("div", { className: "adjust" }, el("p", { textContent: title }), el("small", { textContent: t("save_warning") }),
      el("div", { className: "hero-actions" }, download(id),
        el("button", { textContent: t("cancel"), onclick: () => dialog.close() }), remove), problem));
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
  if (!world) return void frame(undefined, {});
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
    {},
    el(
      "main",
      { className: "home" },
      el(
        "section",
        { className: "hero" },
        el("h1", { textContent: world.title }),
        el("p", { textContent: world.summary }),
        !info.hasModel &&
          el(
            "p",
            { className: "problem no-model-bar" },
            el("span", { textContent: t("no_model") }),
            info.canEditModels && el("button", { type: "button", textContent: t("setup_models"), onclick: () => openSettings(world, () => {}, true) }),
          ),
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
          ...games.map(({ id, time, title }) =>
            el("div", {}, el("a", { href: `#/${encodeURIComponent(id)}` },
              title ? el("strong", { textContent: title }) : el("time", { dateTime: time, textContent: when.format(new Date(time)) }),
              el("small", { textContent: title ? `${when.format(new Date(time))} - ${id}` : id })),
              download(id), el("button", { textContent: t("delete"), onclick: () => askRemoval(id) })),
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
  const sideStatus = el("div", { className: "side-status" });
  const sideTabs = el("div", { className: "side-tabs", role: "tablist" });
  const sideBody = el("div", { className: "side-body", role: "tabpanel" });
  const panel = el("aside", {}, sideStatus, sideTabs, sideBody);
  let activeTab = "";
  let lastPanel: ViewBlock[] = [];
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
  const details = el("dialog", { onclick: (event) => { if (event.target === details) details.close(); }, onclose: () => details.classList.remove("side-drawer") });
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
  if (localStorage.getItem("panelClosed") === "1") main.classList.add("panel-closed");
  const panelButton = el(
    "button",
    {
      type: "button",
      className: "icon-btn panel-toggle",
      ariaLabel: t("toggle_panel"),
      title: t("toggle_panel"),
      onclick: () => {
        if (matchMedia("(min-width: 64rem)").matches) {
          const closed = main.classList.toggle("panel-closed");
          localStorage.setItem("panelClosed", closed ? "1" : "0");
        } else {
          drawerBody.append(panel);
          panelButton.ariaExpanded = "true";
          drawer.showModal();
        }
      },
    },
    svgIcon(ICONS.panel),
  );
  /** The newest step this page has seen, and whether there is one to take back. */
  let seen = 0;
  let undoable = false;
  let turnCount = 0;
  let editing: { seq: number; parent: number } | undefined;
  let afterViews: (() => void) | undefined;
  const turnBadge = el("span", { className: "turn-badge" });
  const updateTurn = (steps?: ShownStep[]) => {
    if (steps) turnCount = steps.filter((s) => s.said || s.shows.some((x) => x.story)).length;
    turnBadge.textContent = turnCount > 0 ? t("turn").replace("{count}", String(turnCount)) : "";
  };
  const adjust = el("button", { type: "button", className: "icon-btn", ariaLabel: t("adjust"), title: t("adjust"), ariaHasPopup: "dialog" }, svgIcon(ICONS.settings));
  const undo = el("button", { type: "button", textContent: t("undo"), onclick: () => { moreMenu.open = false; void call("kernel@1/undo", null); } });
  const gameId = game?.id ?? decodeURIComponent(encoded);
  const mobilePlugins = el("button", { type: "button", className: "menu-mobile-only", textContent: t("plugins"), onclick: () => { moreMenu.open = false; adjust.click(); } });
  const mobileMode = el("button", { type: "button", className: "menu-mobile-only", onclick: () => { moreMenu.open = false; shellControls.toggleMode(); syncMobileMode(); } });
  const mobileSettings = el("button", { type: "button", className: "menu-mobile-only", textContent: t("settings"), onclick: () => { moreMenu.open = false; shellControls.openSettings(); } });
  const moreMenu = el(
    "details",
    { className: "menu" },
    el("summary", { ariaLabel: t("more"), title: t("more") }, svgIcon(ICONS.more)),
    el(
      "div",
      { className: "menu-list" },
      undo,
      el("a", { href: `/games/${encoded}/save`, download: `${gameId}.json`, textContent: t("download"), onclick: () => { moreMenu.open = false; } }),
      el("button", { type: "button", className: "problem", textContent: t("delete"), onclick: () => { moreMenu.open = false; askRemoval(gameId); } }),
      mobilePlugins,
      mobileMode,
      mobileSettings,
    ),
  );
  const syncMobileMode = () => {
    const meta = resolvedTheme(world).meta;
    mobileMode.hidden = (meta?.modes.length ?? 1) <= 1;
    mobileMode.textContent = activeMode(meta) === "dark" ? t("light_mode") : t("dark_mode");
  };
  syncMobileMode();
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
  function renderTabs(items: ViewBlock[], nextShares?: Map<string, number>): void {
    lastPanel = items;
    const grouped = Map.groupBy(items.filter((item) => item.block.type !== "sound"), (item) => item.plugin);
    const tabIds = [...grouped.keys(), ...(world ? ["__world__"] : [])];
    if (!tabIds.includes(activeTab)) activeTab = tabIds[0] ?? "";
    sideTabs.replaceChildren(
      ...tabIds.map((id) => {
        const label = id === "__world__" ? t("world") : (info.plugins.find((p) => p.id === id)?.title ?? id);
        return el("button", {
          type: "button",
          role: "tab",
          ariaSelected: String(id === activeTab),
          textContent: label,
          onclick: () => {
            activeTab = id;
            renderTabs(lastPanel);
          },
        });
      }),
    );
    if (activeTab === "__world__" && world) {
      sideBody.replaceChildren(
        el(
          "section",
          { className: "card" },
          world.cover && el("img", { className: "world-tab-cover", src: `/worlds/${world.cover}`, alt: "" }),
          el("h2", { textContent: world.title }),
          world.summary && el("p", { textContent: world.summary }),
        ),
      );
    } else {
      const blocks = grouped.get(activeTab) ?? [];
      sideBody.replaceChildren(...blocks.flatMap(({ plugin, block }) => draw(block, false, plugin, nextShares) ?? []));
    }
  }
  const draw = (block: ReadableBlock, isStory = false, plugin?: string, nextShares?: Map<string, number>): HTMLElement | undefined => {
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
    else if (block.type === "choices")
      node = el("div", { className: "choices" }, ...block.options.map((option) => el("button", { textContent: option.label, onclick: () => choose(option) })));
    else return undefined;
    if (plugin) node.dataset.plugin = plugin;
    return node;
  };
  function adjustGame(view: Extract<ScreenEvent, { type: "views" }>) {
    const { on, main, extensions, seen, canPropose, branches } = view;
    const change = (input: Json) => {
      details.close();
      void call("kernel@1/change", input, undefined, seen);
    };
    const close = el("button", { textContent: t("close"), onclick: () => details.close() });
    const head = el("div", { className: "drawer-head" }, el("h2", { textContent: t("adjust") }), close);
    const when = new Intl.DateTimeFormat(language, { dateStyle: "short", timeStyle: "short" });

    // Story routes (branches)
    const branchesSection = el(
      "section",
      { className: "drawer-section" },
      el("h3", { textContent: t("branches") }),
      branches.length > 1
        ? el(
            "div",
            { className: "branch-list" },
            ...branches.map((b) =>
              el(
                "div",
                { className: b.active ? "branch-item active" : "branch-item" },
                el(
                  "div",
                  { className: "branch-meta" },
                  el("strong", { textContent: t("turn").replace("{count}", String(b.turn)) }),
                  b.active && el("span", { className: "badge", textContent: t("current") }),
                  el("small", { textContent: when.format(new Date(b.time)) }),
                ),
                b.preview && el("p", { className: "branch-preview", textContent: b.preview }),
                !b.active &&
                  el("button", {
                    type: "button",
                    textContent: t("switch"),
                    onclick: () => {
                      details.close();
                      void call("kernel@1/goto", { step: b.seq }, undefined, seen);
                    },
                  }),
              ),
            ),
          )
        : el("small", { textContent: t("no_branches") }),
    );

    // Saves (switch, rename, delete)
    const worldGames = info.games.filter((g) => g.world === (world?.id ?? null) || g.world === null);
    const savesList = el("div", { className: "save-list" });
    const renderSaves = () => {
      savesList.replaceChildren(
        ...worldGames.map((g) => {
          const isCurrent = g.id === gameId;
          const row = el("div", { className: isCurrent ? "save-item active" : "save-item" });
          const showNormal = () => {
            const label = g.title ?? g.id;
            const titleEl = isCurrent
              ? el("strong", { textContent: label })
              : el("a", { href: `#/${encodeURIComponent(g.id)}`, textContent: label, onclick: () => details.close() });
            const renameBtn = el("button", { type: "button", textContent: t("rename"), onclick: showRename });
            const delBtn = el("button", {
              type: "button",
              className: "problem",
              textContent: t("delete"),
              onclick: () => {
                details.close();
                askRemoval(g.id);
              },
            });
            row.replaceChildren(
              el(
                "div",
                { className: "save-info" },
                el("div", { className: "save-title-row" }, titleEl, isCurrent && el("span", { className: "badge", textContent: t("current") })),
                el("small", { textContent: `${when.format(new Date(g.time))}${g.title ? ` - ${g.id}` : ""}` }),
              ),
              el("div", { className: "save-actions" }, renameBtn, delBtn),
            );
          };
          const showRename = () => {
            const nameInput = el("input", { type: "text", value: g.title ?? "", placeholder: g.id, ariaLabel: t("save_name"), maxLength: 120 });
            const err = el("small", { className: "problem" });
            const saveBtn = el("button", { type: "submit", className: "primary", textContent: t("save") });
            const cancelBtn = el("button", { type: "button", textContent: t("cancel"), onclick: showNormal });
            const renameForm = el("form", { className: "rename-form" }, nameInput, el("div", { className: "save-actions" }, saveBtn, cancelBtn), err);
            renameForm.onsubmit = async (event) => {
              event.preventDefault();
              saveBtn.disabled = true;
              const nextTitle = nameInput.value.trim();
              const res = await post<null>(`/games/${encodeURIComponent(g.id)}/rename`, { title: nextTitle });
              saveBtn.disabled = false;
              if (res && !res.ok) {
                err.textContent = t(res.error.code);
                return;
              }
              if (nextTitle) g.title = nextTitle;
              else delete g.title;
              showNormal();
            };
            row.replaceChildren(renameForm);
            nameInput.focus();
            nameInput.select();
          };
          showNormal();
          return row;
        }),
      );
    };
    renderSaves();
    const savesSection = el("section", { className: "drawer-section" }, el("h3", { textContent: t("saves") }), savesList);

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
        body.replaceChildren(head, branchesSection, savesSection, form, result, choices);
      } else body.replaceChildren(head, ...cards.flatMap((card) => draw(card) ?? []),
        el("div", { className: "choices" }, el("button", { textContent: t("cancel"), onclick: () => details.close() }),
          el("button", { className: "primary", textContent: t("confirm"), onclick: () => change({ add }) })));
    };
    const available = world?.extensions.filter((e) => !extensions.includes(e.id)) ?? [];
    const choices = el("div", { className: "drawer-section" },
      available.length > 0 && el("h3", { textContent: t("extensions") }),
      ...available.map((e) => optionRow(e, el("button", { textContent: t("add"), disabled: !!e.problem, onclick: () => change({ extension: e.id }) }))),
      el("h3", { textContent: t("plugins") }),
      ...info.plugins.filter((p) => p.id !== main).map((p) => {
        const checked = on.includes(p.id);
        return optionRow(p, el("input", { type: "checkbox", role: "switch", checked, onchange: () => change({ [checked ? "off" : "on"]: [p.id] }) }));
      }));
    const offer = info.hasModel ? canPropose && form : el("small", { textContent: t("no_model") });
    const body = el("div", { className: "adjust" }, head, branchesSection, savesSection, offer, result, choices);
    details.classList.add("side-drawer");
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
  function drawStep(step: ShownStep, openUpdates = false): Node[] {
    if (last && !last.arrived && step.request === last.request) {
      last.arrived = true;
      if (!sending && input.value === last.text) input.value = "";
    }
    const visible = step.shows.filter((s) => s.block.type !== "sound");
    const hasStory = visible.some((s) => s.story);
    if (!hasStory) return [...(step.said ? [drawSaid(step)] : []), ...visible.flatMap(({ block, story }) => draw(block, story) ?? [])];
    const proseNodes = visible.filter((s) => s.story).flatMap(({ block }) => draw(block, true) ?? []);
    const updates = visible.filter((s) => !s.story).flatMap(({ block }) => draw(block, false) ?? []);
    const fold = updates.length > 0
      ? [el("details", { className: "turn-updates", open: openUpdates }, el("summary", { textContent: t("turn_updates").replace("{count}", String(updates.length)) }), el("div", { className: "turn-updates-body" }, ...updates))]
      : [];
    return [...(step.said ? [drawSaid(step)] : []), ...proseNodes, ...fold];
  }

  let preview = "";
  function receive(event: ScreenEvent): void {
    switch (event.type) {
      case "removed":
        leave();
        return void frame(world, {}, el("p", { className: "notice", role: "alert", textContent: t("removed") }));
      case "screen": {
        details.close(); // What it shows may have been undone.
        drawer.close();
        if (editing && !event.steps.some((step) => step.seq === editing!.seq)) edit();
        notice.replaceChildren();
        preview = "";
        anchor = undefined;
        working = true;
        live.replaceChildren();
        let lastStoryIndex = -1;
        for (let i = event.steps.length - 1; i >= 0; i--) if (event.steps[i]!.shows.some((s) => s.story)) { lastStoryIndex = i; break; }
        story.replaceChildren(...event.steps.flatMap((step, i) => drawStep(step, i === lastStoryIndex)), live);
        updateTurn(event.steps);
        story.scrollTop = story.scrollHeight;
        break;
      }
      case "step": {
        if (details.querySelector(".adjust")) details.close();
        notice.replaceChildren();
        preview = "";
        working = true; // Until the views come: the game may go on by itself.
        live.replaceChildren();
        const hasStory = event.step.shows.some((s) => s.story);
        if (hasStory) for (const open of story.querySelectorAll<HTMLDetailsElement>(".turn-updates[open]")) open.open = false;
        const nodes = drawStep(event.step, hasStory);
        live.before(...nodes);
        if (event.step.said || hasStory) {
          turnCount += 1;
          updateTurn();
        }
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
        sideStatus.replaceChildren(...event.status.flatMap(({ plugin, block }) => draw(block, false, plugin, nextShares) ?? []));
        renderTabs(event.panel, nextShares);
        const focusBlocks = event.focus.filter((item) => item.block.type !== "sound");
        focus.replaceChildren(...[...focusBlocks, ...event.ideas].flatMap(({ plugin, block }) => draw(block, false, plugin, nextShares) ?? []));
        shares = nextShares;
        // Who has to choose cannot type; who only gets ideas can.
        focus.classList.toggle("ideas", focusBlocks.length === 0);
        composer.hidden = focusBlocks.length > 0 && !editing;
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

  const topbar = el(
    "header",
    { className: "topbar" },
    el("a", { className: "back-link", href: "#" }, svgIcon(ICONS.back), el("span", { textContent: t("worlds") })),
    world?.cover && el("img", { className: "session-thumb", src: `/worlds/${world.cover}`, alt: "" }),
    el("h1", { textContent: world?.title ?? game?.id ?? "" }),
    turnBadge,
    el("div", { className: "topbar-actions" }, adjust, moreMenu, panelButton),
  );
  const shellControls = frame(world, { inGame: true, gameId, topbar, onPlugins: () => adjust.click() }, main);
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
