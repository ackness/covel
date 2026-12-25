import { el } from "../dom.ts";
import { getSoundVolume, isSoundEnabled, setSoundEnabled, setSoundVolume } from "../sound.ts";
import { t } from "../start.ts";

export function createSoundSection(): { element: HTMLElement; sync: () => void } {
  const pct = () => `${Math.round(getSoundVolume() * 100)}%`;
  const toggle = el("button", {
    type: "button",
    onclick: () => {
      setSoundEnabled(!isSoundEnabled());
      sync();
    },
  });
  const readout = el("span", { textContent: pct() });
  readout.style.minWidth = "2.6rem";
  readout.style.textAlign = "right";
  const slider = el("input", {
    type: "range",
    min: "0",
    max: "100",
    step: "5",
    value: String(Math.round(getSoundVolume() * 100)),
    ariaLabel: t("sound_volume"),
    oninput: () => {
      setSoundVolume(Number(slider.value) / 100);
      readout.textContent = pct();
    },
  });
  slider.style.accentColor = "var(--accent)";
  slider.style.width = "8rem";
  const sync = () => {
    const on = isSoundEnabled();
    toggle.ariaPressed = String(on);
    toggle.textContent = on ? t("sound_on") : t("sound_off");
    slider.value = String(Math.round(getSoundVolume() * 100));
    readout.textContent = pct();
  };
  sync();
  return {
    element: el(
      "section",
      { className: "drawer-section sound-section" },
      el("h3", { textContent: t("sound") }),
      el("div", { className: "settings-row" }, el("span", { textContent: t("sound_music") }), toggle),
      el("div", { className: "settings-row" }, el("span", { textContent: t("sound_volume") }), el("div", { className: "branch-meta" }, slider, readout)),
    ),
    sync,
  };
}
