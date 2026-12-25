import type { Start } from "../../messages.ts";
import { el } from "../dom.ts";
import { post, state, t } from "../start.ts";

export function createModelsSection(): HTMLElement {
  const modelsSection = el("section", { className: "settings-section" }, el("h3", { textContent: t("models") }));
  if (state.info.canEditModels) {
    modelsSection.append(el("small", { textContent: t("models_shared_note") }));
    type DraftProvider = { name: string; url: string; apiKey: string; hasKey: boolean; keySource: "env" | "file" | "none" };
    const draftProviders: DraftProvider[] = state.info.modelConfig.providers.map((p) => ({ ...p, apiKey: "" }));
    if (draftProviders.length === 0) draftProviders.push({ name: "main", url: "", apiKey: "", hasKey: false, keySource: "none" });
    const providersBox = el("div", { className: "provider-list" });
    const renderProviders = () => {
      providersBox.replaceChildren(
        ...draftProviders.map((p, idx) => {
          const nameInput = el("input", { type: "text", value: p.name, placeholder: t("provider_name"), ariaLabel: t("provider_name"), oninput: () => { p.name = nameInput.value; } });
          const urlInput = el("input", { type: "url", value: p.url, placeholder: "https://api.example.com/v1", ariaLabel: t("provider_url"), oninput: () => { p.url = urlInput.value; } });
          const keyHint = p.keySource === "env" ? t("key_env_hint") : p.hasKey ? t("key_saved_hint") : t("key_none_hint");
          const keyInput = el("input", { type: "password", value: p.apiKey, placeholder: keyHint, ariaLabel: t("api_key"), autocomplete: "off", oninput: () => { p.apiKey = keyInput.value; } });
          const removeBtn = el("button", {
            type: "button",
            className: "problem",
            textContent: t("delete"),
            onclick: () => { draftProviders.splice(idx, 1); renderProviders(); },
          });
          return el(
            "div",
            { className: "provider-card" },
            el("div", { className: "provider-row" }, nameInput, removeBtn),
            urlInput,
            keyInput,
          );
        }),
      );
    };
    renderProviders();
    const addProviderBtn = el("button", {
      type: "button",
      textContent: t("add_provider"),
      onclick: () => { draftProviders.push({ name: "", url: "", apiKey: "", hasKey: false, keySource: "none" }); renderProviders(); },
    });
    const roles: [string, string, boolean][] = [
      ["default", "role_default", true],
      ["narrate", "role_narrate", false],
      ["judge", "role_judge", false],
      ["suggest", "role_suggest", false],
    ];
    const roleInputs = new Map<string, HTMLInputElement>();
    const rolesBox = el(
      "div",
      { className: "settings-grid" },
      ...roles.map(([key, labelKey, required]) => {
        const input = el("input", {
          type: "text",
          value: state.info.modelConfig.text[key] ?? "",
          placeholder: required ? t("role_placeholder") : t("role_optional"),
          ariaLabel: t(labelKey),
        });
        roleInputs.set(key, input);
        return el("div", { className: "settings-row" }, el("span", { textContent: t(labelKey) }), input);
      }),
    );
    const statusMsg = el("small", { className: "models-status", ariaLive: "polite" });
    const testBtn = el("button", {
      type: "button",
      textContent: t("test_connection"),
      onclick: async () => {
        const target = (roleInputs.get("default")?.value ?? "").trim();
        const slash = target.indexOf("/");
        const provName = slash > 0 ? target.slice(0, slash) : draftProviders[0]?.name.trim() ?? "";
        const modelName = slash > 0 ? target.slice(slash + 1) : "";
        const draft = draftProviders.find((p) => p.name.trim() === provName);
        if (!provName || !modelName || !draft?.url.trim()) {
          statusMsg.className = "models-status problem";
          statusMsg.textContent = t("invalid_input");
          return;
        }
        testBtn.disabled = true;
        statusMsg.className = "models-status";
        statusMsg.textContent = t("testing");
        const res = await post<{ ok: true } | { ok: false; error: string }>("/models/test", {
          provider: provName,
          model: modelName,
          url: draft.url.trim(),
          ...(draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}),
        });
        testBtn.disabled = false;
        if ("ok" in res && res.ok) {
          statusMsg.className = "models-status";
          statusMsg.textContent = t("test_ok");
        } else {
          statusMsg.className = "models-status problem";
          const errText = "error" in res ? (typeof res.error === "string" ? res.error : res.error.message) : t("unavailable");
          statusMsg.textContent = errText;
        }
      },
    });
    const saveBtn = el("button", {
      type: "button",
      className: "primary",
      textContent: t("save"),
      onclick: async () => {
        saveBtn.disabled = true;
        statusMsg.className = "models-status";
        statusMsg.textContent = "";
        const providers = draftProviders
          .filter((p) => p.name.trim() || p.url.trim())
          .map((p) => ({
            name: p.name.trim(),
            url: p.url.trim(),
            ...(p.apiKey.trim() ? { apiKey: p.apiKey.trim() } : {}),
          }));
        const text: Record<string, string> = {};
        for (const [k, inp] of roleInputs) text[k] = inp.value.trim();
        const res = await post<{ ok: true; modelConfig: Start["modelConfig"] }>("/models", { providers, text });
        saveBtn.disabled = false;
        if ("ok" in res && res.ok) {
          state.info.modelConfig = res.modelConfig;
          state.info.models = res.modelConfig.text;
          state.info.hasModel = Boolean(res.modelConfig.text.default);
          document.querySelector(".no-model-bar")?.toggleAttribute("hidden", state.info.hasModel);
          draftProviders.splice(0, draftProviders.length, ...res.modelConfig.providers.map((p) => ({ ...p, apiKey: "" })));
          renderProviders();
          statusMsg.textContent = t("saved");
        } else {
          statusMsg.className = "models-status problem";
          statusMsg.textContent = res.error.message || t(res.error.code);
        }
      },
    });
    modelsSection.append(
      el("h4", { textContent: t("providers") }),
      providersBox,
      addProviderBtn,
      rolesBox,
      el("div", { className: "save-actions" }, testBtn, saveBtn),
      statusMsg,
    );
  } else {
    const modelEntries = Object.entries(state.info.models);
    modelsSection.append(
      modelEntries.length > 0
        ? el("dl", { className: "readonly-list" }, ...modelEntries.flatMap(([role, name]) => [el("dt", { textContent: role }), el("dd", { textContent: name })]))
        : el("small", { textContent: t("no_model") }),
    );
  }
  return modelsSection;
}
