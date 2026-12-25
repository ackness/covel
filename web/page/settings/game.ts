import type { Failure, Json, Result } from "#kernel";
import type { Proposal } from "#contracts/propose";
import type { ScreenEvent } from "../../messages.ts";
import { portraitsSection } from "../assets.ts";
import { renameBrowserSave, subscribeBrowserSaves } from "../browser-saves.ts";
import { el, optionRow } from "../dom.ts";
import { proposalCards } from "../format.ts";
import { askRemoval, post, state, statusOf, t, type WorldInfo } from "../start.ts";
import { drawBlock, type ChooseHandler } from "../story.ts";
import { createSchemaForm } from "./schema-form.ts";

export function openGameSettings(options: {
  details: HTMLDialogElement;
  view: Extract<ScreenEvent, { type: "views" }>;
  world: WorldInfo | undefined;
  gameId: string;
  call: (name: string, value: Json, retry?: () => void, at?: number) => Promise<false | Extract<Result, { ok: true }>>;
  lastError?: () => Failure | undefined;
  onStop: () => void;
  onRetry: () => void;
  onChoose: ChooseHandler;
}): void {
  const { details, view, world, gameId, call, onStop, onRetry, onChoose } = options;
  const { on, main, extensions, seen, canPropose, branches, settings } = view;
  const change = (input: Json) => {
    details.close();
    void call("kernel@1/change", input, undefined, seen);
  };
  const close = el("button", { textContent: t("close"), onclick: () => details.close() });
  const head = el("div", { className: "drawer-head" }, el("h2", { textContent: t("adjust") }), close);
  const when = new Intl.DateTimeFormat(state.language, { dateStyle: "short", timeStyle: "short" });

  // Story routes (branches)
  const branchesSection = el(
    "section",
    { className: "drawer-section" },
    el("h3", { textContent: t("branches") }),
    branches.length > 1
      ? el(
          "div",
          { className: "branch-list" },
          ...branches.map((b) =>
            el(
              "div",
              { className: b.active ? "branch-item active" : "branch-item" },
              el(
                "div",
                { className: "branch-meta" },
                el("strong", { textContent: t("turn").replace("{count}", String(b.turn)) }),
                b.active && el("span", { className: "badge", textContent: t("current") }),
                el("small", { textContent: when.format(new Date(b.time)) }),
              ),
              b.preview && el("p", { className: "branch-preview", textContent: b.preview }),
              !b.active &&
                el("button", {
                  type: "button",
                  textContent: t("switch"),
                  onclick: () => {
                    details.close();
                    void call("kernel@1/goto", { step: b.seq }, undefined, seen);
                  },
                }),
            ),
          ),
        )
      : el("small", { textContent: t("no_branches") }),
  );

  // Saves (switch, rename, delete)
  const worldGames = state.info.games.filter((g) => g.world === (world?.id ?? null) || g.world === null);
  const savesList = el("div", { className: "save-list" });
  const renderSaves = () => {
    savesList.replaceChildren(
      ...worldGames.map((g) => {
        const isCurrent = g.id === gameId;
        const row = el("div", { className: isCurrent ? "save-item active" : "save-item" });
        const showNormal = () => {
          const label = g.title ?? g.id;
          const titleEl = isCurrent
            ? el("strong", { textContent: label })
            : el("a", { href: `#/${encodeURIComponent(g.id)}`, textContent: label, onclick: () => details.close() });
          const renameBtn = el("button", { type: "button", textContent: t("rename"), onclick: showRename });
          const delBtn = el("button", {
            type: "button",
            className: "problem",
            textContent: t("delete"),
            onclick: () => {
              details.close();
              askRemoval(g.id);
            },
          });
          row.replaceChildren(
            el(
              "div",
              { className: "save-info" },
              el("div", { className: "save-title-row" }, titleEl, isCurrent && el("span", { className: "badge", textContent: t("current") })),
              el("small", { textContent: `${when.format(new Date(g.time))}${g.title ? ` - ${g.id}` : ""}` }),
            ),
            el("div", { className: "save-actions" }, renameBtn, delBtn),
          );
        };
        const showRename = () => {
          const nameInput = el("input", { type: "text", value: g.title ?? "", placeholder: g.id, ariaLabel: t("save_name"), maxLength: 120 });
          const err = el("small", { className: "problem" });
          const saveBtn = el("button", { type: "submit", className: "primary", textContent: t("save") });
          const cancelBtn = el("button", { type: "button", textContent: t("cancel"), onclick: showNormal });
          const renameForm = el("form", { className: "rename-form" }, nameInput, el("div", { className: "save-actions" }, saveBtn, cancelBtn), err);
          renameForm.onsubmit = async (event) => {
            event.preventDefault();
            saveBtn.disabled = true;
            const nextTitle = nameInput.value.trim();
            if (state.info.publicMode) {
              const out = await renameBrowserSave(g.id, nextTitle, async (targetId, title) => {
                const r = await post<null>(`/games/${encodeURIComponent(targetId)}/rename`, { title });
                return r && !r.ok ? { ok: false, code: r.error.code, status: statusOf(r) } : { ok: true };
              });
              saveBtn.disabled = false;
              if (!out.ok) { err.textContent = t(out.code); return; }
              g.id = out.id;
            } else {
              const res = await post<null>(`/games/${encodeURIComponent(g.id)}/rename`, { title: nextTitle });
              saveBtn.disabled = false;
              if (res && !res.ok) { err.textContent = t(res.error.code); return; }
            }
            if (nextTitle) g.title = nextTitle;
            else delete g.title;
            showNormal();
          };
          row.replaceChildren(renameForm);
          nameInput.focus();
          nameInput.select();
        };
        showNormal();
        return row;
      }),
    );
  };
  renderSaves();
  if (state.info.publicMode) {
    const drawerAbort = new AbortController();
    details.addEventListener("close", () => drawerAbort.abort(), { once: true });
    subscribeBrowserSaves((msg) => {
      if (msg.type === "deleted") {
        state.info.games = state.info.games.filter((x) => !msg.ids.includes(x.id));
        for (let i = worldGames.length - 1; i >= 0; i--) if (msg.ids.includes(worldGames[i]!.id)) worldGames.splice(i, 1);
        renderSaves();
      } else if (msg.type === "renamed") {
        const hit = worldGames.find((x) => x.id === msg.id) ?? state.info.games.find((x) => x.id === msg.id);
        if (hit) { if (msg.title) hit.title = msg.title; else delete hit.title; renderSaves(); }
      } else if (msg.type === "remapped") {
        const hit = worldGames.find((x) => x.id === msg.oldId) ?? state.info.games.find((x) => x.id === msg.oldId);
        if (hit) { hit.id = msg.newId; renderSaves(); }
      }
    }, drawerAbort.signal);
  }
  const savesSection = el("section", { className: "drawer-section" }, el("h3", { textContent: t("saves") }), savesList);

  // Per-game player settings (quiet when no active plugin declares player: true fields)
  const configurable = state.info.plugins.filter(
    (p) => on.includes(p.id) && p.playerSettings?.properties && Object.keys(p.playerSettings.properties).length > 0,
  );
  let pluginSettingsSection: HTMLElement | undefined;
  if (configurable.length > 0) {
    const forms = configurable.map((p) => {
      const initial = settings?.[p.id] ?? {};
      const form = createSchemaForm({ schema: p.playerSettings!, values: initial, labels: p.labels });
      return { id: p.id, title: p.title, initial, form };
    });
    const status = el("small", { className: "models-status", ariaLive: "polite" });
    const saveSettingsBtn = el("button", {
      type: "button",
      className: "primary",
      textContent: t("save"),
      onclick: async () => {
        const set: Record<string, Record<string, Json>> = {};
        for (const { id, initial, form } of forms) {
          const read = form.read();
          if (!read.ok) {
            status.className = "models-status problem";
            status.textContent = read.message;
            return;
          }
          const changed: Record<string, Json> = {};
          for (const [k, v] of Object.entries(read.value)) {
            if (JSON.stringify(v) !== JSON.stringify(initial[k])) changed[k] = v;
          }
          if (Object.keys(changed).length > 0) set[id] = changed;
        }
        if (Object.keys(set).length === 0) {
          status.className = "models-status";
          status.textContent = t("no_changes");
          return;
        }
        saveSettingsBtn.disabled = true;
        status.className = "models-status";
        status.textContent = "";
        const res = await call("kernel@1/change", { set }, undefined, seen);
        saveSettingsBtn.disabled = false;
        if (res) details.close();
        else {
          const err = options.lastError?.();
          status.className = "models-status problem";
          status.textContent = err ? t(err.code) : t("invalid_input");
        }
      },
    });
    pluginSettingsSection = el(
      "section",
      { className: "drawer-section" },
      el("h3", { textContent: t("plugin_settings") }),
      ...forms.map(({ title, form }) => el("div", { className: "provider-card schema-card" }, el("strong", { textContent: title }), form.element)),
      el("div", { className: "save-actions" }, saveSettingsBtn),
      status,
    );
  }

  const wish = el("textarea", { placeholder: t("wish"), ariaLabel: t("wish"), required: true });
  const form = el("form", {}, wish, el("button", { className: "primary", textContent: t("review") }));
  const result = el("div", { ariaLive: "polite" });
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (!wish.value.trim()) return;
    const wait = el("button", { textContent: t("stop"), onclick: onStop });
    body.replaceChildren(head, wait);
    const answer = await call("propose@1/propose", { text: wish.value }, onRetry, seen);
    if (!body.isConnected || !details.open) return;
    if (!answer) return details.close();
    const { add, note } = answer.value as Proposal;
    const cards = proposalCards(add, state.info.plugins, state.language);
    if (!cards.length) {
      result.textContent = note ?? t("invalid_input");
      body.replaceChildren(head, branchesSection, savesSection, pluginSettingsSection ?? "", portraits, form, result, choices);
    } else body.replaceChildren(head, ...cards.flatMap((card) => drawBlock(card, { onChoose }) ?? []),
      el("div", { className: "choices" }, el("button", { textContent: t("cancel"), onclick: () => details.close() }),
        el("button", { className: "primary", textContent: t("confirm"), onclick: () => change({ add }) })));
  };
  const available = world?.extensions.filter((e) => !extensions.includes(e.id)) ?? [];
  const choices = el("div", { className: "drawer-section" },
    available.length > 0 && el("h3", { textContent: t("extensions") }),
    ...available.map((e) => optionRow(e, el("button", { textContent: t("add"), disabled: !!e.problem, onclick: () => change({ extension: e.id }) }))),
    el("h3", { textContent: t("plugins") }),
    ...state.info.plugins.filter((p) => p.id !== main).map((p) => {
      const checked = on.includes(p.id);
      return optionRow(p, el("input", { type: "checkbox", role: "switch", checked, onchange: () => change({ [checked ? "off" : "on"]: [p.id] }) }));
    }));
  const portraits = portraitsSection({ gameId, hasScene: on.includes("official.scene"), seen, call, onDone: () => details.close() });
  const offer = state.info.hasModel ? canPropose && form : el("small", { textContent: t("no_model") });
  const body = el("div", { className: "adjust" }, head, branchesSection, savesSection, pluginSettingsSection, portraits, offer, result, choices);
  details.classList.add("side-drawer");
  details.ariaLabel = t("adjust");
  details.replaceChildren(body);
  details.showModal();
}
