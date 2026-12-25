import { CUSTOM_PREFIX, loadCustomThemes, saveAppearance } from "../appearance.ts";
import { el } from "../dom.ts";
import { activeMode, applyTheme, open, resolvedTheme, state, t, type WorldInfo } from "../start.ts";
import { isDeveloperMode, setDeveloperMode } from "./developer.ts";

export function createGeneralSection(
  world: WorldInfo | undefined,
  onModeChange: () => void,
  onClose: () => void,
  onThemeChange: () => void = () => {},
  onDeveloperChange?: (on: boolean) => void,
): { element: HTMLElement; syncThemes: () => void; sync: () => void } {
  const base = (tag: string) => new Intl.Locale(tag).language;
  const known = state.info.languages.find((tag) => tag === state.language) ?? state.info.languages.find((tag) => base(tag) === base(state.language));
  const themes = el("select", {
    ariaLabel: t("theme"),
    onchange: async () => {
      if (themes.value.startsWith(CUSTOM_PREFIX)) saveAppearance({});
      state.theme = themes.value;
      localStorage.setItem("theme", state.theme);
      await applyTheme(world);
      syncModeRow();
      onModeChange();
      onThemeChange();
    },
  });
  const syncThemes = () => {
    const custom = loadCustomThemes();
    const valid =
      state.theme === "follow" ||
      state.info.themes.some((item) => item.id === state.theme) ||
      custom.some((item) => `${CUSTOM_PREFIX}${item.id}` === state.theme)
        ? state.theme
        : "panel";
    themes.replaceChildren(
      ...state.info.themes.map((item) => el("option", { value: item.id, selected: item.id === valid }, item.title)),
      ...custom.map((item) => el("option", { value: `${CUSTOM_PREFIX}${item.id}`, selected: `${CUSTOM_PREFIX}${item.id}` === valid }, item.name)),
      el("option", { value: "follow", selected: valid === "follow" }, t("follow_world")),
    );
    syncModeRow();
  };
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
      const { meta, custom } = resolvedTheme(world);
      const next = activeMode(meta, custom?.mode) === "dark" ? "light" : "dark";
      state.mode = next;
      localStorage.setItem("mode", next);
      document.documentElement.dataset.mode = next;
      syncModeRow();
      onModeChange();
      onThemeChange();
    },
  });
  const modeRow = el("div", { className: "settings-row" }, el("span", { textContent: t("appearance") }), modeButton);
  const syncModeRow = () => {
    const { meta, custom } = resolvedTheme(world);
    const dual = (meta?.modes.length ?? 1) > 1;
    modeRow.hidden = !dual;
    modeButton.textContent = activeMode(meta, custom?.mode) === "dark" ? t("light_mode") : t("dark_mode");
  };
  syncThemes();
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
  const syncDev = () => {
    if (!devButton) return;
    const on = isDeveloperMode();
    devButton.ariaPressed = String(on);
    devButton.textContent = on ? t("sound_on") : t("sound_off");
  };
  const devButton = state.info.canDebug
    ? el("button", {
        type: "button",
        onclick: () => {
          const next = !isDeveloperMode();
          setDeveloperMode(next);
          syncDev();
          onDeveloperChange?.(next);
        },
      })
    : undefined;
  syncDev();
  const sync = () => {
    syncThemes();
    widths.value = state.readingWidth;
    syncDev();
  };
  const element = el(
    "div",
    { className: "settings-grid" },
    el("div", { className: "settings-row" }, el("span", { textContent: t("language") }), languages),
    el("div", { className: "settings-row" }, el("span", { textContent: t("theme") }), themes),
    modeRow,
    el("div", { className: "settings-row" }, el("span", { textContent: t("reading_width") }), widths),
    devButton && el("div", { className: "settings-row" }, el("span", { textContent: t("developer_mode") }), devButton),
  );
  return { element, syncThemes, sync };
}
