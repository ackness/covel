import type { Json } from "#kernel";
import type { Start } from "../messages.ts";
import { el } from "./dom.ts";
import { address, post, state, t, type WorldInfo } from "./start.ts";

export type AuthorMode = "create" | "revise" | "translate";
type AuthorRes = { ok: true; id: string; worlds: Start["worlds"] };

const langLabel = (code: string) => {
  try { return new Intl.DisplayNames([state.language], { type: "language" }).of(code) ?? code; } catch { return code; }
};

export function openWorldAuthor(
  mode: AuthorMode,
  world: WorldInfo | undefined,
  onDone: (id: string, worlds: Start["worlds"]) => void,
): void {
  const titleText = t(`author_${mode}`);
  const textArea = el("textarea", { rows: 4, required: mode !== "translate", placeholder: t(mode === "revise" ? "author_request" : "author_prompt") });
  const slugInput = el("input", { type: "text", placeholder: "my-world" });
  const packSelect = el("select", {}, ...state.info.gameplayPacks.map((p) => el("option", { value: p.id, textContent: p.title })));
  const langs = [...new Set([...state.info.languages, "en", "zh", "ja"])];
  const currentLang = langs.includes(state.language) ? state.language : state.language.split("-")[0]!.toLowerCase();
  const defaultTarget = langs.find((l) => l !== currentLang) ?? "zh";
  const langSelect = el("select", {}, ...langs.map((code) => el("option", { value: code, selected: code === (mode === "translate" ? defaultTarget : currentLang), textContent: `${langLabel(code)} (${code})` })));
  const status = el("p", { className: "problem", role: "alert" });
  const submit = el("button", { type: "submit", className: "primary", textContent: t("author_submit") });

  const form = el(
    "form",
    {
      className: "settings-grid",
      onsubmit: async (event: SubmitEvent) => {
        event.preventDefault();
        status.textContent = "";
        submit.disabled = true;
        submit.textContent = t("author_working");
        const payload: Record<string, Json> =
          mode === "create"
            ? { prompt: textArea.value.trim(), language: langSelect.value, gameplay: packSelect.value, ...(slugInput.value.trim() ? { slug: slugInput.value.trim() } : {}) }
            : mode === "revise"
              ? { slug: world!.id, request: textArea.value.trim(), language: state.language }
              : { slug: world!.id, targetLanguage: langSelect.value };
        const res = await post<AuthorRes>(address(`/worlds/author/${mode}`), payload);
        submit.disabled = false;
        submit.textContent = t("author_submit");
        if ("ok" in res && res.ok) {
          dialog.close();
          onDone(res.id, res.worlds);
        } else {
          const err = "error" in res ? res.error : { code: "internal", message: "" };
          status.textContent = err.message ? `${t(err.code)}: ${err.message}` : t(err.code);
        }
      },
    },
    el("small", { textContent: t("author_pure_note") }),
    world && mode !== "create" && el("strong", { textContent: `${world.title} (${world.id})` }),
    mode !== "translate" && el("label", { className: "author-field" }, el("span", { textContent: t(mode === "revise" ? "author_request" : "author_prompt") }), textArea),
    mode === "create" && el("label", { className: "author-field" }, el("span", { textContent: t("author_slug") }), slugInput),
    mode === "create" && el("label", { className: "settings-row" }, el("span", { textContent: t("gameplay_pack") }), packSelect),
    mode !== "revise" && el("label", { className: "settings-row" }, el("span", { textContent: t(mode === "translate" ? "author_target_lang" : "language") }), langSelect),
    status,
    el("div", { className: "save-actions" }, submit, el("button", { type: "button", textContent: t("cancel"), onclick: () => dialog.close() })),
  );

  const dialog: HTMLDialogElement = el(
    "dialog",
    { className: "settings-dialog", ariaLabel: titleText, onclick: (e) => { if (e.target === dialog) dialog.close(); }, onclose: () => dialog.remove() },
    el("div", { className: "adjust" }, el("div", { className: "drawer-head" }, el("h2", { textContent: titleText }), el("button", { type: "button", textContent: t("close"), onclick: () => dialog.close() })), form),
  );
  document.body.append(dialog);
  dialog.showModal();
  (mode === "translate" ? langSelect : textArea).focus();
}
