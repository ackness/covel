import { el } from "../dom.ts";
import { activeMode, applyTheme, open, resolvedTheme, state, t, type WorldInfo } from "../start.ts";
import { isDeveloperMode, setDeveloperMode } from "./developer.ts";

export function createGeneralSection(world: WorldInfo | undefined, onModeChange: () => void, onClose: () => void, onDeveloperChange?: (on: boolean) => void): HTMLElement {
  const base = (tag: string) => new Intl.Locale(tag).language;
  const known = state.info.languages.find((tag) => tag === state.language) ?? state.info.languages.find((tag) => base(tag) === base(state.language));
  const validTheme = state.theme === "follow" || state.info.themes.some((item) => item.id === state.theme) ? state.theme : "panel";
  const themes = el(
    "select",
    {
      ariaLabel: t("theme"),
      onchange: async () => {
        state.theme = themes.value;
        localStorage.setItem("theme", state.theme);
        await applyTheme(world);
        syncModeRow();
        onModeChange();
      },
    },
    ...state.info.themes.map((item) => el("option", { value: item.id, selected: item.id === validTheme }, item.title)),
    el("option", { value: "follow", selected: validTheme === "follow" }, t("follow_world")),
  );
  const languages = el(
    "select",
    {
      ariaLabel: t("language"),
      onchange: () => {
        state.language = languages.value;
        localStorage.setItem("language", state.language);
        onClose();
        void open(document.querySelector("textarea")?.value);
      },
    },
    ...(known ? state.info.languages : [state.language, ...state.info.languages]).map((tag) =>
      el("option", { value: tag, selected: tag === (known ?? state.language) }, new Intl.DisplayNames(tag, { type: "language" }).of(tag) ?? tag),
    ),
  );
  const modeButton = el("button", {
    type: "button",
    onclick: () => {
      const next = activeMode(resolvedTheme(world).meta) === "dark" ? "light" : "dark";
      state.mode = next;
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
        state.readingWidth = widths.value;
        localStorage.setItem("readingWidth", state.readingWidth);
        document.documentElement.dataset.width = state.readingWidth;
      },
    },
    el("option", { value: "narrow", selected: state.readingWidth === "narrow" }, t("width_narrow")),
    el("option", { value: "normal", selected: state.readingWidth === "normal" }, t("width_normal")),
    el("option", { value: "wide", selected: state.readingWidth === "wide" }, t("width_wide")),
  );
  const devButton = state.info.canDebug
    ? el("button", {
        type: "button",
        ariaPressed: String(isDeveloperMode()),
        textContent: isDeveloperMode() ? t("sound_on") : t("sound_off"),
        onclick: () => {
          const next = !isDeveloperMode();
          setDeveloperMode(next);
          devButton!.ariaPressed = String(next);
          devButton!.textContent = next ? t("sound_on") : t("sound_off");
          onDeveloperChange?.(next);
        },
      })
    : undefined;
  return el(
    "div",
    { className: "settings-grid" },
    el("div", { className: "settings-row" }, el("span", { textContent: t("language") }), languages),
    el("div", { className: "settings-row" }, el("span", { textContent: t("theme") }), themes),
    modeRow,
    el("div", { className: "settings-row" }, el("span", { textContent: t("reading_width") }), widths),
    devButton && el("div", { className: "settings-row" }, el("span", { textContent: t("developer_mode") }), devButton),
  );
}
