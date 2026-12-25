import { el } from "../dom.ts";
import { state, t, type WorldInfo } from "../start.ts";
import { createAppearanceSection } from "./appearance.ts";
import { createDataSection } from "./data.ts";
import { createDeveloperSection, isDeveloperMode } from "./developer.ts";
import { createGeneralSection } from "./general.ts";
import { createModelsSection } from "./models.ts";
import { createNetworkSection } from "./network.ts";
import { createPluginsSection } from "./plugins.ts";
import { createReadingSection } from "./reading.ts";
import { createSoundSection } from "./sound.ts";

export function openSettings(world: WorldInfo | undefined, onModeChange: () => void, focusModels = false): void {
  const modelsSection = createModelsSection();
  const developer = state.info.canDebug ? createDeveloperSection() : undefined;
  let appearance: { element: HTMLElement; syncControls: () => void };
  const general = createGeneralSection(
    world,
    onModeChange,
    () => dialog.close(),
    () => appearance?.syncControls(),
    (on) => developer?.setVisible(on),
  );
  appearance = createAppearanceSection(world, () => (general.syncThemes(), onModeChange()));
  const reading = createReadingSection(), sound = createSoundSection(), plugins = createPluginsSection();
  const dataSection = createDataSection(
    world,
    () => (general.sync(), appearance.syncControls(), reading.sync(), sound.sync(), plugins.sync(), dispatchEvent(new Event("covel:reading")), dispatchEvent(new Event("covel:settings")), developer?.setVisible(isDeveloperMode()), onModeChange()),
    () => dialog.close(),
    () => (appearance.syncControls(), onModeChange()),
  );
  const dialog: HTMLDialogElement = el(
    "dialog",
    { className: "settings-dialog", ariaLabel: t("settings"), onclick: (e) => { if (e.target === dialog) dialog.close(); }, onclose: () => dialog.remove() },
    el(
      "div",
      { className: "adjust" },
      el("div", { className: "drawer-head" }, el("h2", { textContent: t("settings") }), el("button", { textContent: t("close"), onclick: () => dialog.close() })),
      general.element,
      appearance.element,
      reading.element,
      sound.element,
      modelsSection,
      createNetworkSection(),
      plugins.element,
      dataSection,
      developer?.section,
    ),
  );
  document.body.append(dialog);
  dialog.showModal();
  if (focusModels) modelsSection.scrollIntoView({ block: "start" });
}
