import { el, optionRow } from "./dom.ts";
import { openSettings } from "./settings/index.ts";
import { applyTheme, askRemoval, download, frame, playerDefaultsPayload, post, state, t, type WorldInfo } from "./start.ts";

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
  const showGuide = !state.info.hasModel && state.info.canEditModels && localStorage.getItem("modelGuideDismissed") !== "1";
  const noModelBar = !state.info.hasModel
    ? el(
        "p",
        { className: "problem no-model-bar", hidden: showGuide },
        el("span", { textContent: t("no_model") }),
        state.info.canEditModels && el("button", { type: "button", textContent: t("setup_models"), onclick: () => openSettings(world, () => {}, true) }),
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
