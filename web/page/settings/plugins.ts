import { el } from "../dom.ts";
import { state, t } from "../start.ts";

export function createPluginsSection(): HTMLElement {
  const allExtensions = state.info.worlds.flatMap((w) => w.extensions.map((ext) => ({ ...ext, worldTitle: w.title })));
  return el(
    "section",
    { className: "settings-section" },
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
