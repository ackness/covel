import type { ExternalPluginPermission, Start } from "../../messages.ts";
import { el } from "../dom.ts";
import { address, open, post, readPluginDefaults, state, t, writePluginDefaults } from "../start.ts";
import { createInstallPanel } from "./install.ts";
import { createSchemaForm } from "./schema-form.ts";

type PermissionUpdate = {
  ok: true;
  permissions: ExternalPluginPermission[];
  plugins: Start["plugins"];
  worlds: Start["worlds"];
};

const RISK_KEYS: Record<string, string> = {
  "model@1": "perm_risk_model",
  "kernel@1": "perm_risk_kernel",
  "facts@1": "perm_risk_facts",
  "values@1": "perm_risk_values",
};

const STATUS_CLASS: Record<ExternalPluginPermission["status"], string> = {
  trusted: "badge perm-trusted",
  untrusted: "badge perm-warn",
  changed: "badge perm-danger",
};

export function createPluginsSection(): { element: HTMLElement; sync: () => void } {
  const section = el("section", { className: "settings-section" });
  const notices = new Map<string, string>();
  let confirmingId: string | undefined;
  let busyId: string | undefined;
  let homeDirty = false;
  const installPanel = state.info.canInstallPacks ? createInstallPanel(() => { scheduleHomeRefresh(); render(); }) : undefined;

  const scheduleHomeRefresh = () => {
    if (homeDirty) return;
    homeDirty = true;
    section.closest("dialog")?.addEventListener("close", () => {
      if (!location.hash.slice(2)) void open();
    }, { once: true });
  };

  async function mutate(kind: "grant" | "revoke", perm: ExternalPluginPermission): Promise<void> {
    if (busyId || (kind === "grant" && !perm.digest)) return;
    const reqLang = state.language;
    busyId = perm.id;
    notices.delete(perm.id);
    render();
    const res = await post<PermissionUpdate>(
      address(kind === "grant" ? "/permissions/grant" : "/permissions/revoke"),
      kind === "grant" ? { id: perm.id, digest: perm.digest!, uses: perm.uses } : { id: perm.id },
    );
    busyId = undefined;
    const stale = state.language !== reqLang || !section.isConnected || !section.closest("dialog[open]");
    if ("error" in res) {
      if (stale) return;
      if (kind === "grant" && res.error.code === "conflict") {
        const latest = await fetch(address("/permissions")).then((r) => (r.ok ? r.json() : null)).catch(() => null);
        if (state.language !== reqLang || !section.isConnected || !section.closest("dialog[open]")) return;
        if (latest && Array.isArray(latest.permissions)) state.info.permissions = latest.permissions;
        confirmingId = undefined;
        notices.set(perm.id, t("perm_changed_retry"));
      } else {
        notices.set(perm.id, t(res.error.code));
      }
      return render();
    }
    if (stale) {
      if (!location.hash.slice(2)) void open();
      return;
    }
    state.info.permissions = res.permissions;
    state.info.plugins = res.plugins;
    state.info.worlds = res.worlds;
    confirmingId = undefined;
    scheduleHomeRefresh();
    render();
  }

  function permissionCard(p: ExternalPluginPermission): HTMLElement {
    const busy = busyId === p.id;
    const isConfirming = confirmingId === p.id && p.status === "changed";
    const sensitiveSet = new Set(p.sensitive);
    const contracts = p.uses.length > 0
      ? p.uses.map((name) => el("span", { className: sensitiveSet.has(name) ? "badge perm-sensitive" : "badge", textContent: name }))
      : [el("small", { textContent: t("perm_no_contracts") })];
    const risks = p.sensitive
      .map((name) => RISK_KEYS[name])
      .filter((key): key is string => Boolean(key))
      .map((key) => el("small", { className: "perm-risk", textContent: t(key) }));

    let actions: HTMLElement | undefined;
    if (state.info.canEditPermissions) {
      if (p.status === "trusted") {
        actions = el("div", { className: "save-actions" },
          el("button", { type: "button", className: "problem", disabled: busy, textContent: t("perm_revoke"), onclick: () => void mutate("revoke", p) }));
      } else if (isConfirming) {
        actions = el(
          "div",
          { className: "perm-confirm" },
          el("small", { className: "problem", textContent: t("perm_confirm_changed") }),
          el(
            "div",
            { className: "save-actions" },
            el("button", { type: "button", className: "primary", disabled: busy || !p.digest, textContent: t("confirm"), onclick: () => void mutate("grant", p) }),
            el("button", { type: "button", disabled: busy, textContent: t("cancel"), onclick: () => { confirmingId = undefined; render(); } }),
          ),
        );
      } else {
        const grantBtn = el("button", {
          type: "button",
          className: "primary",
          disabled: busy || !p.digest,
          textContent: t("perm_grant"),
          onclick: () => {
            if (p.status === "changed") {
              confirmingId = p.id;
              return render();
            }
            void mutate("grant", p);
          },
        });
        actions = el(
          "div",
          { className: "save-actions" },
          grantBtn,
          p.status === "changed" &&
            el("button", { type: "button", className: "problem", disabled: busy, textContent: t("perm_revoke"), onclick: () => void mutate("revoke", p) }),
        );
      }
    }

    const note = notices.get(p.id);
    return el(
      "div",
      { className: "provider-card perm-card" },
      el(
        "div",
        { className: "schema-card-head" },
        el("div", { className: "schema-label" }, el("strong", { textContent: p.title }), el("small", { textContent: `${p.id} / ${p.pack}` })),
        el("span", { className: STATUS_CLASS[p.status], textContent: t(`perm_${p.status}`) }),
      ),
      p.summary && el("small", { textContent: p.summary }),
      p.status === "changed" && el("small", { className: "problem", textContent: t("perm_changed_warning") }),
      el("div", { className: "perm-contracts" }, el("small", { textContent: `${t("perm_contracts")}:` }), ...contracts),
      ...risks,
      p.digest &&
        el(
          "details",
          { className: "perm-digest" },
          el("summary", { textContent: `${t("perm_digest")}: ${p.digest.slice(0, 12)}...` }),
          el("code", { textContent: p.digest }),
        ),
      p.problem && el("small", { className: "problem", textContent: p.problem }),
      actions,
      note && el("small", { className: "problem", ariaLive: "polite", textContent: note }),
    );
  }

  function render(): void {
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

    const perms = state.info.permissions;
    const allExtensions = state.info.worlds.flatMap((w) => w.extensions.map((ext) => ({ ...ext, worldTitle: w.title })));
    section.replaceChildren(
      ...(configurable.length > 0 ? [el("h3", { textContent: t("plugin_defaults") }), ...defaultsCards] : []),
      ...(perms.length > 0 ? [el("h3", { textContent: t("permissions") }), ...perms.map(permissionCard)] : []),
      ...(installPanel ? [el("h3", { textContent: t("install_packs") }), installPanel] : []),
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
      ...(allExtensions.length > 0
        ? [
            el("h3", { textContent: t("extensions") }),
            ...allExtensions.map((ext) =>
              el(
                "div",
                { className: "readonly-item" },
                el("strong", { textContent: `${ext.title} (${ext.worldTitle})` }),
                ext.summary && el("small", { textContent: ext.summary }),
                ext.problem && el("small", { className: "problem", textContent: ext.problem }),
              ),
            ),
          ]
        : []),
    );
  }

  render();
  return { element: section, sync: render };
}
