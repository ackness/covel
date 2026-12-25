import { el } from "../dom.ts";
import { state, t, type WorldInfo } from "../start.ts";
import { createDeveloperSection } from "./developer.ts";
import { createGeneralSection } from "./general.ts";
import { createModelsSection } from "./models.ts";
import { createNetworkSection } from "./network.ts";
import { createPluginsSection } from "./plugins.ts";
import { createSoundSection } from "./sound.ts";

export function openSettings(world: WorldInfo | undefined, onModeChange: () => void, focusModels = false): void {
  const modelsSection = createModelsSection();
  const developer = state.info.canDebug ? createDeveloperSection() : undefined;
  const dialog: HTMLDialogElement = el(
    "dialog",
    { className: "settings-dialog", ariaLabel: t("settings"), onclick: (e) => { if (e.target === dialog) dialog.close(); }, onclose: () => dialog.remove() },
    el(
      "div",
      { className: "adjust" },
      el("div", { className: "drawer-head" }, el("h2", { textContent: t("settings") }), el("button", { textContent: t("close"), onclick: () => dialog.close() })),
      createGeneralSection(world, onModeChange, () => dialog.close(), (on) => developer?.setVisible(on)),
      createSoundSection(),
      modelsSection,
      createNetworkSection(),
      createPluginsSection(),
      developer?.section,
    ),
  );
  document.body.append(dialog);
  dialog.showModal();
  if (focusModels) modelsSection.scrollIntoView({ block: "start" });
}
