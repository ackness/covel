import type { CatalogPackView, ExternalPluginPermission, InstalledPackView, Start, TrustedSourcesView } from "../../messages.ts";
import { el } from "../dom.ts";
import { address, post, state, t } from "../start.ts";

type PackMutation = {
  ok: true; installed: InstalledPackView[]; sources: TrustedSourcesView; permissions: ExternalPluginPermission[];
  plugins: Start["plugins"]; worlds: Start["worlds"]; themes?: Start["themes"]; pack?: InstalledPackView;
};

export function createInstallPanel(onChanged: () => void): HTMLElement {
  const box = el("div", { className: "schema-fields" });
  let busy = false, statusText = "", statusError = false, catalogUrl = "", sourcesOpen = false;
  let catalogItems: CatalogPackView[] = [];

  const setStatus = (text: string, isError = false) => { statusText = text; statusError = isError; render(); };
  const applyState = (res: PackMutation, msg: string) => {
    Object.assign(state.info, { installedPacks: res.installed, trustedSources: res.sources, permissions: res.permissions, plugins: res.plugins, worlds: res.worlds, ...(res.themes ? { themes: res.themes } : {}) });
    statusText = msg; statusError = false; onChanged(); render();
  };
  async function runBusy(fn: () => Promise<void>): Promise<void> {
    if (busy) return;
    busy = true; render();
    try { await fn(); } catch { setStatus(t("unavailable"), true); }
    finally { busy = false; render(); }
  }
  const installMsg = (pack: InstalledPackView | undefined, fallback: string, replace = false) =>
    t(replace ? "pack_updated" : pack?.pluginId ? "pack_installed_consent" : "pack_installed").replace("{names}", () => pack?.title ?? fallback);

  const uploadZip = (file: File, replaceSlug?: string) => runBusy(async () => {
    const qs = new URLSearchParams({ name: file.name, ...(replaceSlug ? { slug: replaceSlug, replace: "1" } : {}) });
    const raw = await fetch(`${address("/packs/install/zip")}&${qs.toString()}`, { method: "POST", headers: { "content-type": "application/zip" }, body: file });
    const data = (await raw.json()) as PackMutation | { ok: false; error: { code: string } };
    if ("error" in data) return setStatus(t(data.error.code), true);
    applyState(data, installMsg(data.pack, file.name, Boolean(replaceSlug)));
  });

  const installSpec = (raw: string) => {
    const text = raw.trim();
    if (!text) return;
    return runBusy(async () => {
      statusText = "";
      if (/^https?:\/\//i.test(text) && !/^https:\/\/github\.com\//i.test(text)) {
        const res = await post<{ entries: CatalogPackView[] }>("/packs/catalog", { url: text });
        if ("error" in res) return setStatus(t(res.error.code), true);
        catalogUrl = text;
        catalogItems = res.entries;
        return;
      }
      const res = await post<PackMutation>(address("/packs/install"), { kind: "github", spec: text });
      if ("error" in res) return setStatus(t(res.error.code), true);
      applyState(res, installMsg(res.pack, text));
    });
  };

  const installCatalogItem = (entry: CatalogPackView) => catalogUrl && runBusy(async () => {
    const res = await post<PackMutation>(address("/packs/install"), { kind: "catalog", catalogUrl, entryId: entry.id });
    if ("error" in res) return setStatus(t(res.error.code), true);
    applyState(res, installMsg(res.pack, entry.title));
  });

  const mutatePack = (path: "/packs/update" | "/packs/remove", pack: InstalledPackView, key: "pack_updated" | "pack_removed") => runBusy(async () => {
    const res = await post<PackMutation>(address(path), { slug: pack.slug });
    if ("error" in res) return setStatus(t(res.error.code), true);
    applyState(res, t(key).replace("{names}", () => res.pack?.title ?? pack.title));
  });

  const editSource = (action: "add" | "remove", source: string) => source.trim() && runBusy(async () => {
    const res = await post<{ ok: true; sources: TrustedSourcesView }>("/packs/sources", { action, source: source.trim() });
    if ("error" in res) return setStatus(t(res.error.code), true);
    state.info.trustedSources = res.sources;
    statusText = "";
  });

  function render(): void {
    const specInput = el("input", { type: "text", placeholder: t("pack_source_placeholder"), ariaLabel: t("pack_source_placeholder"), disabled: busy });
    const zipInput = el("input", {
      type: "file", accept: ".zip,application/zip", hidden: true, ariaLabel: t("install_zip"),
      onchange: () => { const f = zipInput.files?.[0]; zipInput.value = ""; if (f) void uploadZip(f); },
    });
    const sourceInput = el("input", { type: "text", placeholder: t("source_placeholder"), ariaLabel: t("source_placeholder"), disabled: busy });

    const installedCards = state.info.installedPacks.map((pack) => {
      const replaceInput = el("input", {
        type: "file", accept: ".zip,application/zip", hidden: true, ariaLabel: t("replace_zip"),
        onchange: () => { const f = replaceInput.files?.[0]; replaceInput.value = ""; if (f) void uploadZip(f, pack.slug); },
      });
      return el(
        "div", { className: "provider-card install-item" },
        el(
          "div", { className: "schema-card-head" },
          el("div", { className: "schema-label" }, el("strong", { textContent: pack.title }), el("small", { textContent: `${pack.slug} / ${pack.kinds.join(", ")}` })),
          el(
            "div", { className: "save-actions" },
            pack.source.kind === "zip"
              ? el("button", { type: "button", disabled: busy, textContent: t("replace_zip"), onclick: () => replaceInput.click() })
              : el("button", { type: "button", disabled: busy, textContent: t("update"), onclick: () => void mutatePack("/packs/update", pack, "pack_updated") }),
            el("button", { type: "button", className: "problem", disabled: busy, textContent: t("remove"), onclick: () => void mutatePack("/packs/remove", pack, "pack_removed") }),
          ),
        ),
        replaceInput,
      );
    });

    const sources = state.info.trustedSources;
    box.replaceChildren(
      el(
        "div", { className: "provider-card install-card" },
        el("div", { className: "provider-row" }, specInput, el("button", { type: "button", className: "primary", disabled: busy, textContent: t("install"), onclick: () => void installSpec(specInput.value) })),
        el("div", { className: "save-actions" }, el("button", { type: "button", disabled: busy, textContent: t("install_zip"), onclick: () => zipInput.click() }), zipInput),
        ...catalogItems.map((entry) =>
          el("div", { className: "provider-row" },
            el("div", { className: "schema-label" }, el("strong", { textContent: entry.title }), entry.summary && el("small", { textContent: entry.summary })),
            el("button", { type: "button", className: "primary", disabled: busy, textContent: t("install"), onclick: () => void installCatalogItem(entry) })),
        ),
        statusText && el("small", { className: statusError ? "problem" : "models-status", ariaLive: "polite", textContent: statusText }),
        el(
          "details", { className: "perm-digest", open: sourcesOpen, ontoggle: (e) => { sourcesOpen = (e.currentTarget as HTMLDetailsElement).open; } },
          el("summary", { textContent: t("trusted_sources") }),
          el(
            "div", { className: "schema-fields install-sources" },
            el("div", { className: "perm-contracts" }, ...sources.defaults.map((s) => el("span", { className: "badge", textContent: s }))),
            ...sources.custom.map((s) =>
              el("div", { className: "provider-row" }, el("small", { textContent: s }), el("button", { type: "button", className: "problem", disabled: busy, textContent: t("remove"), onclick: () => void editSource("remove", s) })),
            ),
            el("div", { className: "provider-row" }, sourceInput, el("button", { type: "button", disabled: busy, textContent: t("add"), onclick: () => void editSource("add", sourceInput.value) })),
          ),
        ),
      ),
      ...(installedCards.length > 0 ? [el("h4", { textContent: t("installed_packs") }), ...installedCards] : []),
    );
  }

  render();
  return box;
}
