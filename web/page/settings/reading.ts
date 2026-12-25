import { el } from "../dom.ts";
import { VISIBLE_LIMITS, parseVisibleMessages, readReadingPrefs, setReadingPref } from "../reading.ts";
import { t } from "../start.ts";

export function createReadingSection(): { element: HTMLElement; sync: () => void } {
  const toggle = (key: "streamText" | "updatesOpen", labelKey: string) =>
    el("button", { type: "button", role: "switch", ariaLabel: t(labelKey), onclick: () => (setReadingPref(key, !readReadingPrefs()[key]), sync()) });
  const streamBtn = toggle("streamText", "reading_stream");
  const updatesBtn = toggle("updatesOpen", "reading_updates_open");
  const visible = el(
    "select",
    { ariaLabel: t("reading_visible"), onchange: () => { const v = parseVisibleMessages(visible.value); if (v !== undefined) setReadingPref("visibleMessages", v); } },
    ...VISIBLE_LIMITS.map((limit) => el("option", { value: String(limit) }, limit === "all" ? t("reading_visible_all") : String(limit))),
  );
  const sync = () => {
    const prefs = readReadingPrefs();
    for (const [btn, on] of [[streamBtn, prefs.streamText], [updatesBtn, prefs.updatesOpen]] as const) {
      btn.ariaChecked = String(on);
      btn.textContent = on ? t("sound_on") : t("sound_off");
    }
    visible.value = String(prefs.visibleMessages);
  };
  sync();
  return {
    element: el(
      "section",
      { className: "drawer-section reading-section" },
      el("h3", { textContent: t("reading_settings") }),
      el("div", { className: "settings-row" }, el("span", { textContent: t("reading_stream") }), streamBtn),
      el("div", { className: "settings-row" }, el("span", { textContent: t("reading_updates_open") }), updatesBtn),
      el("div", { className: "settings-row" }, el("span", { textContent: t("reading_visible") }), visible),
    ),
    sync,
  };
}
