import { el } from "../dom.ts";
import { readPluginDefaults, state, t, writePluginDefaults } from "../start.ts";
import { createSchemaForm } from "./schema-form.ts";

export function createPluginsSection(): HTMLElement {
  const configurable = state.info.plugins.filter(
    (p) => p.playerSettings?.properties && Object.keys(p.playerSettings.properties).length > 0,
  );
  const saved = readPluginDefaults();
  const defaultsCards = configurable.map((p) => {
    const form = createSchemaForm({
      schema: p.playerSettings!,
      values: saved[p.id] ?? {},
      labels: p.labels,
      onChange: (values) => {
        saved[p.id] = values;
        writePluginDefaults(saved);
      },
    });
    const resetBtn = el("button", {
      type: "button",
      textContent: t("reset_defaults"),
      onclick: () => {
        delete saved[p.id];
        writePluginDefaults(saved);
        form.reset({});
      },
    });
    return el(
      "div",
      { className: "provider-card schema-card" },
      el("div", { className: "schema-card-head" }, el("strong", { textContent: p.title }), resetBtn),
      form.element,
    );
  });

  const allExtensions = state.info.worlds.flatMap((w) => w.extensions.map((ext) => ({ ...ext, worldTitle: w.title })));
  return el(
    "section",
    { className: "settings-section" },
    configurable.length > 0 && el("h3", { textContent: t("plugin_defaults") }),
    ...defaultsCards,
    el("h3", { textContent: t("plugins") }),
    ...state.info.plugins.map((p) =>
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
}
