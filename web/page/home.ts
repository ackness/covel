import type { Json } from "#kernel";
import { el, optionRow } from "./dom.ts";
import { openSettings } from "./settings/index.ts";
import { applyTheme, askRemoval, download, frame, playerDefaultsPayload, post, state, t, type WorldInfo } from "./start.ts";
import { openWorldAuthor, type AuthorMode } from "./world-author.ts";
import { openWorldEditor } from "./world-editor.ts";

function gettingReady(world: WorldInfo) {
  const defaultMain = world.main ?? "official.narrator";
  const defaultPlugins = world.plugins ?? [defaultMain];
  const defaultSet = new Set(defaultPlugins);
  let chosenMain = defaultMain;
  let chosen = new Set(defaultPlugins);
  let chosenPack = "";

  const allPlugins = state.info.plugins;
  const mainPlugins = allPlugins.filter((p) => p.slot === "main" || p.id === defaultMain);
  const combatPlugins = allPlugins.filter((p) => p.slot === "combat");
  const extraPlugins = allPlugins.filter((p) => !p.slot && p.id !== defaultMain);

  const isCustomized = () =>
    chosenMain !== defaultMain || chosen.size !== defaultSet.size || [...chosen].some((id) => !defaultSet.has(id));

  const badge = el("span", { className: "badge", hidden: true, textContent: t("customized_badge") });
  const packSelect = el(
    "select",
    { ariaLabel: t("gameplay_pack") },
    el("option", { value: "", textContent: t("gameplay_default") }),
    ...state.info.gameplayPacks.map((p) => el("option", { value: p.id, textContent: p.title })),
  );
  const packSummary = el("small", { className: "ready-summary" });
  const mainRadios = mainPlugins.map((p) => el("input", { type: "radio", name: "ready-main", value: p.id }));
  const combatRadios = [
    { id: "", title: t("combat_none") },
    ...combatPlugins.map((p) => ({ id: p.id, title: p.title })),
  ].map((entry) => ({ ...entry, input: el("input", { type: "radio", name: "ready-combat", value: entry.id }) }));
  const extraBoxes = extraPlugins.map((p) => ({ plugin: p, input: el("input", { type: "checkbox", value: p.id }) }));
  const resetBtn = el("button", { type: "button", className: "ready-reset", hidden: true, textContent: t("reset_world_default") });

  const sync = () => {
    const custom = isCustomized();
    badge.hidden = !custom;
    resetBtn.hidden = !custom;
    const pack = state.info.gameplayPacks.find((p) => p.id === chosenPack);
    packSelect.value = pack ? pack.id : "";
    packSummary.textContent = pack ? pack.summary : "";
    for (const r of mainRadios) r.checked = r.value === chosenMain;
    const activeCombat = combatPlugins.find((p) => chosen.has(p.id))?.id ?? "";
    for (const c of combatRadios) c.input.checked = c.id === activeCombat;
    for (const b of extraBoxes) b.input.checked = chosen.has(b.plugin.id);
  };

  packSelect.onchange = () => {
    chosenPack = packSelect.value;
    const pack = state.info.gameplayPacks.find((p) => p.id === chosenPack);
    chosenMain = pack ? pack.main : defaultMain;
    chosen = new Set(pack ? pack.plugins : defaultPlugins);
    sync();
  };
  for (const r of mainRadios) {
    r.onchange = () => {
      if (!r.checked) return;
      chosenPack = "";
      for (const m of mainPlugins) chosen.delete(m.id);
      chosenMain = r.value;
      chosen.add(chosenMain);
      sync();
    };
  }
  for (const c of combatRadios) {
    c.input.onchange = () => {
      if (!c.input.checked) return;
      chosenPack = "";
      for (const p of combatPlugins) chosen.delete(p.id);
      if (c.id) chosen.add(c.id);
      sync();
    };
  }
  for (const b of extraBoxes) {
    b.input.onchange = () => {
      chosenPack = "";
      if (b.input.checked) chosen.add(b.plugin.id);
      else chosen.delete(b.plugin.id);
      sync();
    };
  }
  resetBtn.onclick = () => {
    chosenPack = "";
    chosenMain = defaultMain;
    chosen = new Set(defaultPlugins);
    sync();
  };
  sync();

  const details = el(
    "details",
    { className: "getting-ready" },
    el("summary", {}, el("span", { textContent: t("customize_gameplay") }), badge),
    el(
      "div",
      { className: "ready-body" },
      el("label", { className: "ready-pack" }, el("span", { textContent: t("gameplay_pack") }), packSelect),
      packSummary,
      mainPlugins.length > 1 &&
        el(
          "fieldset",
          { className: "ready-group" },
          el("legend", { textContent: t("narrator_slot") }),
          el("div", { className: "ready-radios" }, ...mainPlugins.map((p, i) => el("label", { title: p.summary }, mainRadios[i]!, el("span", { textContent: p.title })))),
        ),
      combatPlugins.length > 0 &&
        el(
          "fieldset",
          { className: "ready-group" },
          el("legend", { textContent: t("combat_slot") }),
          el("div", { className: "ready-radios" }, ...combatRadios.map((c) => el("label", {}, c.input, el("span", { textContent: c.title })))),
        ),
      extraBoxes.length > 0 &&
        el(
          "fieldset",
          { className: "ready-group" },
          el("legend", { textContent: t("extra_plugins") }),
          el("div", { className: "ready-grid" }, ...extraBoxes.map(({ plugin: p, input }) => el("label", { title: p.summary }, input, el("span", { textContent: p.title })))),
        ),
      resetBtn,
    ),
  );

  return {
    element: details,
    payload: (): Record<string, Json> => (isCustomized() ? { main: chosenMain, plugins: [...chosen] } : {}),
  };
}

export async function openHome(world: WorldInfo | undefined, turn = ++state.opening): Promise<void> {
  state.lookingAt = world?.id;
  delete document.documentElement.dataset.state;
  await applyTheme(world);
  if (turn !== state.opening) return;
  if (!world) return void frame(undefined, {});
  const games = state.info.games.filter((game) => game.world === world.id || game.world === null);
  const latest = games[0];
  const resume = latest && el("a", { className: "action primary", href: `#/${encodeURIComponent(latest.id)}`, textContent: t("continue_latest") });
  const extensions = world.extensions.map((item) => el("input", { type: "checkbox", value: item.id, disabled: !!item.problem }));
  const ready = gettingReady(world);
  const enter = el("button", {
    disabled: !!world.problem,
    className: latest ? "action" : "action primary",
    textContent: latest ? t("new_game") : t("enter"),
    onclick: async () => {
      enter.disabled = true;
      const settings = playerDefaultsPayload();
      const made = await post<{ id: string }>("/games", {
        world: world.id,
        language: state.language,
        extensions: extensions.filter((e) => e.checked).map((e) => e.value),
        ...ready.payload(),
        ...(settings ? { settings } : {}),
      });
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
  const runAuthor = (mode: AuthorMode) =>
    openWorldAuthor(mode, world, (id, worlds) => {
      state.info.worlds = worlds;
      void openHome(worlds.find((w) => w.id === id) ?? world);
    });
  const createBtn = state.info.canAuthorWorlds ? el("button", { type: "button", textContent: t("author_create"), onclick: () => runAuthor("create") }) : undefined;
  const editBtn = state.info.canAuthorWorlds && world.editable
    ? el("button", { type: "button", textContent: t("editor_open"), onclick: () => openWorldEditor(world, (id, worlds) => { state.info.worlds = worlds; void openHome(worlds.find((w) => w.id === id) ?? world); }) })
    : undefined;
  const reviseBtn = state.info.canAuthorWorlds && world.editable ? el("button", { type: "button", textContent: t("author_revise"), onclick: () => runAuthor("revise") }) : undefined;
  const translateBtn = state.info.canAuthorWorlds && world.editable ? el("button", { type: "button", textContent: t("author_translate"), onclick: () => runAuthor("translate") }) : undefined;
  file.onchange = async () => {
    const chosen = file.files?.[0];
    if (!chosen) return;
    file.value = "";
    restore.disabled = true;
    const result = await post<{ id: string }>("/restore", chosen);
    if (turn !== state.opening) return;
    restore.disabled = false;
    if ("id" in result) location.hash = `/${result.id}`;
    else problem.textContent = t(result.error.code === "invalid_input" ? "invalid_save" : result.error.code);
  };
  const cfgError = state.info.modelConfigError;
  const showGuide = !cfgError && !state.info.hasModel && state.info.canEditModels && localStorage.getItem("modelGuideDismissed") !== "1";
  const canSetupModels = state.info.canEditModels || (state.info.publicModels?.allowed.length ?? 0) > 0;
  const noModelBar = cfgError
    ? el("p", { className: "problem no-model-bar", role: "alert" }, el("span", { textContent: cfgError }), el("button", { type: "button", textContent: t("settings"), onclick: () => openSettings(world, () => {}, true) }))
    : !state.info.hasModel || state.info.publicModels
    ? el(
        "p",
        { className: "problem no-model-bar", hidden: state.info.hasModel || showGuide },
        el("span", { textContent: t(state.modelLost ? "session_model_lost" : "no_model") }),
        canSetupModels && el("button", { type: "button", textContent: t("setup_models"), onclick: () => openSettings(world, () => {}, true) }),
      )
    : undefined;
  const modelGuide = showGuide
    ? el(
        "div",
        { className: "model-guide" },
        el("strong", { textContent: t("model_guide_title") }),
        el("p", { textContent: t("model_guide_body") }),
        el(
          "div",
          { className: "save-actions" },
          el("button", { type: "button", className: "primary", textContent: t("setup_models"), onclick: () => openSettings(world, () => {}, true) }),
          el("button", {
            type: "button",
            textContent: t("model_guide_dismiss"),
            onclick: () => {
              localStorage.setItem("modelGuideDismissed", "1");
              if (modelGuide) modelGuide.hidden = true;
              if (noModelBar) noModelBar.hidden = false;
            },
          }),
        ),
      )
    : undefined;
  const when = new Intl.DateTimeFormat(state.language, { dateStyle: "medium", timeStyle: "short" });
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
        modelGuide,
        noModelBar,
        ...world.extensions.map((item, i) => optionRow(item, extensions[i]!)),
        ready.element,
        el("div", { className: "hero-actions" }, resume, enter, restore, createBtn, editBtn, reviseBtn, translateBtn, file),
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
      state.info.worlds.length > 1 &&
        el(
          "nav",
          { className: "worlds", ariaLabel: t("worlds") },
          ...state.info.worlds.map((other) =>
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
