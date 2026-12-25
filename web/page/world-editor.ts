import type { Json } from "#kernel";
import type { Start, WorldEditorState } from "../messages.ts";
import { el } from "./dom.ts";
import { createSchemaForm, type SchemaFormHandle } from "./settings/schema-form.ts";
import { address, post, state, t, type WorldInfo } from "./start.ts";

type CheckRes = { ok: boolean; problems: string[] };
type SaveRes = { ok: true; id: string; worlds: Start["worlds"] };

export function openWorldEditor(world: WorldInfo, onSaved: (id: string, worlds: Start["worlds"]) => void): void {
  const body = el("div", { className: "editor-scroll settings-grid" }, el("small", { textContent: t("author_working") }));
  const footer = el("div", { className: "editor-foot" });
  const dialog: HTMLDialogElement = el(
    "dialog",
    { className: "settings-dialog editor-dialog", ariaLabel: t("editor_open"), onclick: (e) => { if (e.target === dialog) dialog.close(); }, onclose: () => dialog.remove() },
    el(
      "div",
      { className: "adjust editor-shell" },
      el("div", { className: "drawer-head" }, el("h2", { textContent: `${t("editor_open")} - ${world.title}` }), el("button", { type: "button", textContent: t("close"), onclick: () => dialog.close() })),
      body,
      footer,
    ),
  );
  document.body.append(dialog);
  dialog.showModal();
  let loadTurn = 0;

  async function load(lang: string): Promise<void> {
    const mine = ++loadTurn;
    let res: Response;
    let data: WorldEditorState | { ok: false; error: { code: string; message: string } };
    try {
      res = await fetch(`/worlds/editor/${encodeURIComponent(world.id)}?language=${encodeURIComponent(lang)}`);
      data = (await res.json()) as WorldEditorState | { ok: false; error: { code: string; message: string } };
    } catch {
      if (mine !== loadTurn || !dialog.open) return;
      body.replaceChildren(el("p", { className: "problem", role: "alert", textContent: t("unavailable") }));
      return;
    }
    if (mine !== loadTurn || !dialog.open) return;
    if (!res.ok || "error" in data) {
      const err = "error" in data ? data.error : { code: "internal", message: "" };
      body.replaceChildren(el("p", { className: "problem", role: "alert", textContent: err.message || t(err.code) }));
      return;
    }

    let chosenMain = data.main;
    const chosen = new Set(data.plugins);
    const cached: Record<string, Record<string, Json>> = structuredClone(data.settings);
    const forms = new Map<string, SchemaFormHandle>();

    const allPlugins = state.info.plugins;
    const mainPlugins = allPlugins.filter((p) => p.slot === "main" || p.id === data.main);
    const combatPlugins = allPlugins.filter((p) => p.slot === "combat");
    const extraPlugins = allPlugins.filter((p) => !p.slot && p.id !== data.main);

    const langSelect = data.languages.length > 1
      ? el("select", { ariaLabel: t("language"), onchange: () => void load(langSelect!.value) }, ...data.languages.map((code) => el("option", { value: code, selected: code === data.language, textContent: code })))
      : undefined;
    const titleInput = el("input", { type: "text", required: true, value: data.title, ariaLabel: t("editor_title") });
    const summaryInput = el("input", { type: "text", value: data.summary, ariaLabel: t("editor_summary") });
    const themeSelect = el(
      "select", { ariaLabel: t("theme") },
      el("option", { value: "", selected: !data.theme, textContent: t("follow_world") }),
      ...state.info.themes.map((th) => el("option", { value: th.id, selected: th.id === data.theme, textContent: th.title })),
    );
    const mainSelect = el("select", { ariaLabel: t("narrator_slot") }, ...mainPlugins.map((p) => el("option", { value: p.id, selected: p.id === chosenMain, textContent: p.title })));
    const activeCombat = combatPlugins.find((p) => chosen.has(p.id))?.id ?? "";
    const combatSelect = el(
      "select", { ariaLabel: t("combat_slot") },
      el("option", { value: "", selected: !activeCombat, textContent: t("combat_none") }),
      ...combatPlugins.map((p) => el("option", { value: p.id, selected: p.id === activeCombat, textContent: p.title })),
    );
    const extraBoxes = extraPlugins.map((p) => ({ plugin: p, input: el("input", { type: "checkbox", value: p.id, checked: chosen.has(p.id) }) }));
    const formsHost = el("div", { className: "settings-grid" });
    const status = el("div", { role: "status", ariaLive: "polite" });

    const snapshotForms = () => {
      for (const [id, handle] of forms) {
        const read = handle.read();
        if (read.ok) cached[id] = read.value;
      }
    };

    const renderForms = () => {
      forms.clear();
      const ordered = [chosenMain, ...[...chosen].filter((id) => id !== chosenMain)];
      const cards = ordered.flatMap((id) => {
        const schema = data.schemas[id];
        if (!schema?.properties || Object.keys(schema.properties).length === 0) return [];
        const info = allPlugins.find((p) => p.id === id);
        const handle = createSchemaForm({ schema, values: cached[id] ?? {}, labels: info?.labels });
        forms.set(id, handle);
        const hasValues = Object.keys(cached[id] ?? {}).length > 0;
        const card = el("details", { className: "getting-ready", open: id === chosenMain || hasValues },
          el("summary", {}, el("span", { textContent: info?.title ?? id })),
          el("div", { className: "ready-body" }, handle.element),
        );
        card.dataset.plugin = id;
        return [card];
      });
      formsHost.replaceChildren(...cards);
    };

    mainSelect.onchange = () => {
      snapshotForms();
      const prevWorld = cached[chosenMain]?.world;
      for (const m of mainPlugins) chosen.delete(m.id);
      chosenMain = mainSelect.value;
      chosen.add(chosenMain);
      if (typeof prevWorld === "string" && !cached[chosenMain]?.world) cached[chosenMain] = { ...(cached[chosenMain] ?? {}), world: prevWorld };
      renderForms();
    };
    combatSelect.onchange = () => {
      snapshotForms();
      for (const c of combatPlugins) chosen.delete(c.id);
      if (combatSelect.value) chosen.add(combatSelect.value);
      renderForms();
    };
    for (const box of extraBoxes) {
      box.input.onchange = () => {
        snapshotForms();
        if (box.input.checked) chosen.add(box.plugin.id);
        else chosen.delete(box.plugin.id);
        renderForms();
      };
    }

    const collect = (): { ok: true; payload: Record<string, Json> } | { ok: false; message: string } => {
      const title = titleInput.value.trim();
      if (!title) return { ok: false, message: `${t("editor_title")}: ${t("invalid_input")}` };
      const settings: Record<string, Record<string, Json>> = {};
      for (const [id, handle] of forms) {
        const read = handle.read();
        if (!read.ok) return read;
        if (Object.keys(read.value).length > 0) settings[id] = read.value;
      }
      return {
        ok: true,
        payload: {
          version: data.version, language: data.language, title, summary: summaryInput.value.trim(), main: chosenMain,
          ...(data.first && chosen.has(data.first) ? { first: data.first } : {}),
          ...(themeSelect.value ? { theme: themeSelect.value } : {}),
          plugins: [...chosen], settings,
        },
      };
    };

    const showProblems = (items: string[]) => status.replaceChildren(...items.map((m) => el("p", { className: "problem", textContent: m })));
    const checkBtn = el("button", {
      type: "button", textContent: t("editor_check"),
      onclick: async () => {
        const built = collect();
        if (!built.ok) return showProblems([built.message]);
        checkBtn.disabled = saveBtn.disabled = true;
        checkBtn.textContent = t("editor_checking");
        const res = await post<CheckRes>(`/worlds/editor/${encodeURIComponent(world.id)}/check`, built.payload);
        checkBtn.disabled = saveBtn.disabled = false;
        checkBtn.textContent = t("editor_check");
        if ("problems" in res) {
          if (res.ok) status.replaceChildren(el("p", { className: "editor-ok", textContent: t("editor_ok") }));
          else showProblems(res.problems);
        } else showProblems([res.error.message || t(res.error.code)]);
      },
    });
    const saveBtn = el("button", {
      type: "button", className: "primary", textContent: t("save"),
      onclick: async () => {
        const built = collect();
        if (!built.ok) return showProblems([built.message]);
        checkBtn.disabled = saveBtn.disabled = true;
        saveBtn.textContent = t("editor_saving");
        const res = await post<SaveRes>(address(`/worlds/editor/${encodeURIComponent(world.id)}/save`), built.payload);
        checkBtn.disabled = saveBtn.disabled = false;
        saveBtn.textContent = t("save");
        if ("ok" in res && res.ok) { dialog.close(); onSaved(res.id, res.worlds); }
        else showProblems(("error" in res && res.error.message ? res.error.message.split("\n") : [t("error" in res ? res.error.code : "internal")]));
      },
    });

    renderForms();
    body.replaceChildren(
      el(
        "div",
        { className: "settings-grid" },
        langSelect && el("label", { className: "settings-row" }, el("span", { textContent: t("language") }), langSelect),
        el("label", { className: "author-field" }, el("span", { textContent: t("editor_title") }), titleInput),
        el("label", { className: "author-field" }, el("span", { textContent: t("editor_summary") }), summaryInput),
        el("label", { className: "settings-row" }, el("span", { textContent: t("theme") }), themeSelect),
        mainPlugins.length > 1 && el("label", { className: "settings-row" }, el("span", { textContent: t("narrator_slot") }), mainSelect),
        combatPlugins.length > 0 && el("label", { className: "settings-row" }, el("span", { textContent: t("combat_slot") }), combatSelect),
        el("fieldset", { className: "ready-group" }, el("legend", { textContent: t("extra_plugins") }), el("div", { className: "ready-grid" }, ...extraBoxes.map(({ plugin: p, input }) => el("label", { title: p.summary }, input, el("span", { textContent: p.title }))))),
        formsHost,
      ),
    );
    footer.replaceChildren(
      status,
      el("div", { className: "save-actions" }, checkBtn, saveBtn, el("button", { type: "button", textContent: t("cancel"), onclick: () => dialog.close() })),
    );
  }
  void load(state.language);
}
