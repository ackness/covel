import {
  APPEARANCE_LIMITS, CUSTOM_PREFIX, FONT_PRESETS, applyAppearanceToElement, colorToHex, exportCustomThemeJson,
  hasDangerousCss, importCustomThemeJson, loadAppearance, loadCustomThemes, saveAppearance, saveCustomThemes,
  slugThemeId, type AppearanceOverrides, type CustomTheme, type FontPreset,
} from "../appearance.ts";
import { el } from "../dom.ts";
import { activeMode, applyTheme, resolvedTheme, state, t, type WorldInfo } from "../start.ts";

const COLORS = [
  { key: "ground", css: "--ground", label: "color_ground", fallback: "#0d0e12" },
  { key: "surface", css: "--surface", label: "color_surface", fallback: "#15171c" },
  { key: "text", css: "--text", label: "color_text", fallback: "#eceef2" },
  { key: "accent", css: "--accent", label: "color_accent", fallback: "#9b87f5" },
] as const;

export function createAppearanceSection(world: WorldInfo | undefined, onSync: () => void): { element: HTMLElement; syncControls: () => void } {
  const status = el("small", { className: "models-status", role: "status" });
  const setStatus = (msg: string, problem = false) => ((status.textContent = msg), (status.className = problem ? "models-status problem" : "models-status"));

  const preview = el(
    "div",
    { className: "appearance-preview" },
    el(
      "div",
      { className: "preview-card" },
      el("div", { className: "preview-head" }, el("strong", { textContent: t("preview_title") }), el("span", { className: "preview-chip", textContent: t("preview_accent") })),
      el("p", { className: "preview-prose", textContent: t("preview_sample") }),
    ),
  );

  const effective = (): AppearanceOverrides => ({ ...resolvedTheme(world).custom?.overrides, ...loadAppearance() });
  const commitOverrides = (patch: Partial<AppearanceOverrides>) => {
    const next: AppearanceOverrides = { ...loadAppearance(), ...patch };
    for (const k of Object.keys(next) as (keyof AppearanceOverrides)[]) if (next[k] === undefined) delete next[k];
    saveAppearance(next);
    const merged = effective();
    applyAppearanceToElement(document.documentElement, merged);
    applyAppearanceToElement(preview, merged);
  };

  const selectTheme = async (nextTheme: string, message = "") => {
    saveAppearance({});
    state.theme = nextTheme;
    localStorage.setItem("theme", nextTheme);
    await applyTheme(world);
    syncControls();
    onSync();
    if (message !== undefined) setStatus(message);
  };

  const fontSelect = el(
    "select",
    {
      ariaLabel: t("font_family"),
      onchange: () => {
        const picked = fontSelect.value as FontPreset;
        commitOverrides({ font: picked === "default" ? (resolvedTheme(world).custom?.overrides.font ? "default" : undefined) : picked });
      },
    },
    ...FONT_PRESETS.map((preset) => el("option", { value: preset }, t(`font_${preset}`))),
  );

  const makeRange = (key: "fontSize" | "lineHeight" | "spacing", labelKey: string, step: number, fmt: (n: number) => string) => {
    const [min, max] = APPEARANCE_LIMITS[key];
    const readout = el("small");
    const input = el("input", {
      type: "range", min: String(min), max: String(max), step: String(step), ariaLabel: t(labelKey),
      oninput: () => ((readout.textContent = fmt(Number(input.value))), commitOverrides({ [key]: Number(input.value) })),
    });
    return { input, readout, fmt, field: el("label", { className: "param-field" }, el("span", { className: "range-head" }, el("small", { textContent: t(labelKey) }), readout), input) };
  };

  const sizeCtrl = makeRange("fontSize", "font_size", 1, (n) => `${n}px`);
  const leadCtrl = makeRange("lineHeight", "line_height", 0.05, (n) => n.toFixed(2));
  const gapCtrl = makeRange("spacing", "reading_spacing", 0.05, (n) => `${n.toFixed(2)}x`);
  const colorInputs = COLORS.map((c) => {
    const input = el("input", { type: "color", ariaLabel: t(c.label), oninput: () => commitOverrides({ [c.key]: input.value }) });
    return { ...c, input, field: el("label", { className: "param-field" }, el("small", { textContent: t(c.label) }), input) };
  });

  const resetBtn = el("button", {
    type: "button",
    textContent: t("reset_theme"),
    onclick: () => void selectTheme(state.theme.startsWith(CUSTOM_PREFIX) ? (resolvedTheme(world).active ?? "panel") : state.theme, ""),
  });

  const nameInput = el("input", { type: "text", maxLength: 40, placeholder: t("theme_name_placeholder"), ariaLabel: t("theme_name") });
  const listEl = el("div", { className: "save-list" });

  const renderList = () => {
    listEl.replaceChildren(
      ...loadCustomThemes().map((theme) => {
        const active = state.theme === `${CUSTOM_PREFIX}${theme.id}`;
        return el(
          "div",
          { className: active ? "save-item active" : "save-item" },
          el("div", { className: "save-info" }, el("strong", { textContent: theme.name }), active ? el("span", { className: "badge", textContent: t("current") }) : ""),
          el(
            "div",
            { className: "save-actions" },
            !active ? el("button", { type: "button", textContent: t("use_theme"), onclick: () => void selectTheme(`${CUSTOM_PREFIX}${theme.id}`, "") }) : "",
            el("button", {
              type: "button", textContent: t("export_theme"),
              onclick: () => {
                const url = URL.createObjectURL(new Blob([exportCustomThemeJson(theme)], { type: "application/json" }));
                el("a", { href: url, download: `${theme.id}.json` }).click();
                setTimeout(() => URL.revokeObjectURL(url), 1000);
              },
            }),
            el("button", {
              type: "button", className: "problem", textContent: t("delete"),
              onclick: async () => {
                saveCustomThemes(loadCustomThemes().filter((item) => item.id !== theme.id));
                if (active) await selectTheme(theme.base || "panel", "");
                else (syncControls(), onSync());
              },
            }),
          ),
        );
      }),
    );
  };

  const saveBtn = el("button", {
    type: "button", className: "primary", textContent: t("save_theme"),
    onclick: async () => {
      const name = nameInput.value.trim();
      if (!name || hasDangerousCss(name)) return setStatus(t("theme_name_required"), true);
      const list = loadCustomThemes();
      if (list.length >= APPEARANCE_LIMITS.maxThemes) return setStatus(t("theme_limit_reached"), true);
      const { active, meta, custom } = resolvedTheme(world);
      const overrides = effective();
      if (overrides.font === "default") delete overrides.font;
      const created: CustomTheme = { id: slugThemeId(name, list.map((item) => item.id)), name, base: active ?? "panel", mode: activeMode(meta, custom?.mode), overrides };
      saveCustomThemes([created, ...list]);
      nameInput.value = "";
      await selectTheme(`${CUSTOM_PREFIX}${created.id}`, t("theme_saved"));
    },
  });

  const fileInput = el("input", {
    type: "file", accept: ".json,application/json", hidden: true, ariaLabel: t("import_theme"),
    onchange: async () => {
      const file = fileInput.files?.[0];
      fileInput.value = "";
      if (!file) return;
      if (file.size > APPEARANCE_LIMITS.maxJsonChars) return setStatus(t("theme_import_rejected"), true);
      const list = loadCustomThemes();
      if (list.length >= APPEARANCE_LIMITS.maxThemes) return setStatus(t("theme_limit_reached"), true);
      const res = importCustomThemeJson(await file.text(), list.map((item) => item.id));
      if (!res.ok) return setStatus(t("theme_import_rejected"), true);
      saveCustomThemes([res.theme, ...list]);
      await selectTheme(`${CUSTOM_PREFIX}${res.theme.id}`, t("theme_imported"));
    },
  });

  const syncControls = () => {
    const curr = effective();
    applyAppearanceToElement(preview, curr);
    fontSelect.value = curr.font ?? "default";
    sizeCtrl.input.value = String(curr.fontSize ?? 17);
    sizeCtrl.readout.textContent = sizeCtrl.fmt(Number(sizeCtrl.input.value));
    leadCtrl.input.value = String(curr.lineHeight ?? 1.9);
    leadCtrl.readout.textContent = leadCtrl.fmt(Number(leadCtrl.input.value));
    gapCtrl.input.value = String(curr.spacing ?? 1);
    gapCtrl.readout.textContent = gapCtrl.fmt(Number(gapCtrl.input.value));
    const computed = getComputedStyle(document.documentElement);
    for (const c of colorInputs) c.input.value = colorToHex(curr[c.key] ?? computed.getPropertyValue(c.css), c.fallback);
    renderList();
  };
  syncControls();

  const element = el(
    "section",
    { className: "settings-section appearance-section" },
    el("div", { className: "schema-card-head" }, el("h3", { textContent: t("appearance_customize") }), resetBtn),
    preview,
    el("div", { className: "param-grid" }, el("label", { className: "param-field" }, el("small", { textContent: t("font_family") }), fontSelect), sizeCtrl.field, leadCtrl.field, gapCtrl.field),
    el("div", { className: "color-grid" }, ...colorInputs.map((c) => c.field)),
    el("h4", { textContent: t("my_themes") }),
    el("div", { className: "theme-save-row" }, nameInput, saveBtn, el("button", { type: "button", textContent: t("import_theme"), onclick: () => fileInput.click() }), fileInput),
    status,
    listEl,
  );
  return { element, syncControls };
}
