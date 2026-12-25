import { imageSrc } from "../assets.ts";
import { el } from "../dom.ts";
import {
  MAX_SETTINGS_CHARS, applySettings, backupSettings, exportSettingsJson, formatBytes,
  parseSettingsJson, pluginSchemasOf, readSettingsBackup, resetSettings, restoreSettingsBackup,
} from "../settings-data.ts";
import { getSoundVolume, isSoundEnabled, setSoundEnabled, setSoundVolume } from "../sound.ts";
import { applyTheme, open, state, t, type WorldInfo } from "../start.ts";

type AssetItem = { id: string; kind: "image" | "audio"; status: "pending" | "ready" | "failed"; mime?: string; bytes?: number; label?: string };
type AssetList = { items: AssetItem[]; totalBytes: number; maxTotalBytes: number };

export function createDataSection(
  world: WorldInfo | undefined,
  onSync: () => void,
  onClose: () => void,
  onThemeApplied?: () => void,
): HTMLElement {
  const status = el("small", { className: "models-status", role: "status" });
  const backupNote = el("small", { className: "models-status" });
  const setStatus = (msg: string, problem = false) => ((status.textContent = msg), (status.className = problem ? "models-status problem" : "models-status"));

  const applyLiveState = async () => {
    const prevLang = state.language;
    state.language = localStorage.getItem("language") ?? navigator.language;
    state.theme = localStorage.getItem("theme") ?? "panel";
    state.mode = (localStorage.getItem("mode") as "dark" | "light" | null) ?? null;
    state.readingWidth = localStorage.getItem("readingWidth") ?? "normal";
    document.documentElement.dataset.width = state.readingWidth;
    const hadSound = localStorage.getItem("soundEnabled") !== null;
    const hadVol = localStorage.getItem("soundVolume") !== null;
    setSoundEnabled(isSoundEnabled());
    setSoundVolume(getSoundVolume());
    if (!hadSound) localStorage.removeItem("soundEnabled");
    if (!hadVol) localStorage.removeItem("soundVolume");
    // Rebind all open forms synchronously before awaiting theme CSS so edits cannot write back stale pre-import values.
    onSync();
    await applyTheme(world);
    (onThemeApplied ?? onSync)();
    if (state.language !== prevLang) {
      onClose();
      void open(document.querySelector("textarea")?.value);
    }
  };

  const schemas = () => pluginSchemasOf(state.info.plugins);
  const restoreBtn = el("button", {
    type: "button", textContent: t("data_restore_backup"),
    onclick: async () => {
      const res = restoreSettingsBackup(undefined, schemas());
      if (!res.ok) return setStatus(t(res.reason === "storage_failed" ? "unavailable" : "data_no_backup"), true);
      await applyLiveState();
      syncBackup();
      setStatus(t("data_restored"));
    },
  });

  const syncBackup = () => {
    const snap = readSettingsBackup(undefined, schemas());
    restoreBtn.disabled = !snap;
    backupNote.textContent = snap ? `${t("data_backup_at")}: ${new Date(snap.savedAt).toLocaleString(state.language)}` : t("data_no_backup");
  };

  const exportBtn = el("button", {
    type: "button", textContent: t("data_export"),
    onclick: () => {
      const url = URL.createObjectURL(new Blob([exportSettingsJson(undefined, schemas())], { type: "application/json" }));
      el("a", { href: url, download: "covel-settings.json" }).click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setStatus(t("data_exported"));
    },
  });

  const fileInput = el("input", {
    type: "file", accept: "application/json", hidden: true, ariaLabel: t("data_import"),
    onchange: async () => {
      const file = fileInput.files?.[0];
      fileInput.value = "";
      if (!file) return;
      if (file.size > MAX_SETTINGS_CHARS) return setStatus(t("data_import_rejected"), true);
      const res = parseSettingsJson(await file.text(), schemas());
      if (!res.ok) return setStatus(t("data_import_rejected"), true);
      const applied = applySettings(res.settings);
      if (!applied.ok) return setStatus(t("unavailable"), true);
      await applyLiveState();
      syncBackup();
      setStatus(t("data_imported"));
    },
  });

  const backupBtn = el("button", {
    type: "button", textContent: t("data_backup"),
    onclick: () => {
      const res = backupSettings(undefined, new Date(), schemas());
      syncBackup();
      setStatus(t(res.ok ? "data_backed_up" : "unavailable"), !res.ok);
    },
  });

  let confirmingReset = false;
  const resetWrap = el("div", { className: "theme-save-row" });
  const renderReset = (): void => {
    if (!confirmingReset) {
      resetWrap.replaceChildren(
        el("button", { type: "button", className: "problem", textContent: t("data_reset"), onclick: () => ((confirmingReset = true), renderReset()) }),
      );
      return;
    }
    resetWrap.replaceChildren(
      el("button", {
        type: "button", className: "problem", textContent: t("data_reset_confirm"),
        onclick: async () => {
          confirmingReset = false;
          const res = resetSettings();
          renderReset();
          if (!res.ok) return setStatus(t("unavailable"), true);
          await applyLiveState();
          setStatus(t("data_reset_done"));
        },
      }),
      el("button", { type: "button", textContent: t("cancel"), onclick: () => ((confirmingReset = false), renderReset()) }),
    );
  };

  const mediaUsage = el("small", { className: "models-status" });
  const mediaList = el("div", { className: "portrait-list" });
  let pendingDelete = "";

  const renderMedia = (data: AssetList) => {
    mediaUsage.textContent = data.maxTotalBytes > 0
      ? `${t("media_usage")}: ${formatBytes(data.totalBytes)} / ${formatBytes(data.maxTotalBytes)}`
      : `${t("media_usage")}: ${formatBytes(data.totalBytes)}`;
    if (data.items.length === 0) return mediaList.replaceChildren(el("small", { textContent: t("media_empty") }));
    mediaList.replaceChildren(
      ...data.items.map((item) => {
        const label = item.label || item.id;
        const meta = [item.mime ?? item.kind, item.bytes !== undefined ? formatBytes(item.bytes) : item.status].join(" / ");
        const thumb = item.kind === "image" && item.status === "ready"
          ? el("img", { src: imageSrc(item.id), alt: label })
          : el("span", { className: "badge", textContent: item.kind === "audio" ? t("media_audio") : item.status });
        const actions = pendingDelete === item.id
          ? [
              el("button", {
                type: "button", className: "problem", textContent: t("confirm"),
                onclick: async () => {
                  const res = await fetch(`/assets/${encodeURIComponent(item.id)}`, { method: "DELETE" }).catch(() => undefined);
                  pendingDelete = "";
                  if (res?.ok) void refreshMedia();
                  else setStatus(t("unavailable"), true);
                },
              }),
              el("button", { type: "button", textContent: t("cancel"), onclick: () => ((pendingDelete = ""), renderMedia(data)) }),
            ]
          : [el("button", { type: "button", className: "problem", textContent: t("delete"), onclick: () => ((pendingDelete = item.id), renderMedia(data)) })];
        return el(
          "div",
          { className: "portrait-item" },
          thumb,
          el("div", { className: "save-info" }, el("strong", { textContent: label }), el("small", { textContent: meta })),
          el("div", { className: "save-actions" }, ...actions),
        );
      }),
    );
  };

  const section = el(
    "section",
    { className: "settings-section data-section" },
    el("h3", { textContent: t("data_settings") }),
    el("small", { textContent: t("data_no_keys_note") }),
    el("div", { className: "theme-save-row" }, exportBtn, el("button", { type: "button", textContent: t("data_import"), onclick: () => fileInput.click() }), backupBtn, restoreBtn, fileInput),
    resetWrap,
    backupNote,
    status,
    el("h4", { textContent: t("stored_media") }),
    mediaUsage,
    mediaList,
  );

  const refreshMedia = async () => {
    if (state.info.publicMode) return (mediaUsage.textContent = "", mediaList.replaceChildren(el("small", { textContent: t("media_public_unavailable") })));
    const res = await fetch("/assets").catch(() => undefined);
    if (!section.isConnected) return;
    if (!res?.ok) return mediaList.replaceChildren(el("small", { textContent: t("unavailable") }));
    renderMedia((await res.json()) as AssetList);
  };

  syncBackup();
  renderReset();
  queueMicrotask(() => void refreshMedia());
  return section;
}
