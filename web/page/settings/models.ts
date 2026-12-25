import type { ModelParamsView, ModelPriceView, ProviderType, PublicModelsView, ReasoningEffort, Start } from "../../messages.ts";
import { el } from "../dom.ts";
import { post, state, syncPublicModelFlag, t } from "../start.ts";

const BUILTIN_TASKS: [string, string, boolean][] = [
  ["default", "role_default", true],
  ["narrate", "role_narrate", false],
  ["judge", "role_judge", false],
  ["suggest", "role_suggest", false],
  ["author", "role_author", false],
  ["speech", "role_speech", false],
  ["image", "role_image", false],
];
const PROVIDER_TYPES: [ProviderType, string, string][] = [
  ["openai-compatible", "provider_openai_compatible", "https://api.example.com/v1"],
  ["openai", "provider_openai", "https://api.openai.com/v1"],
  ["anthropic", "provider_anthropic", "https://api.anthropic.com/v1"],
  ["google", "provider_google", "https://generativelanguage.googleapis.com/v1beta"],
];
const EFFORTS: ReasoningEffort[] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const NUM_PARAMS: [keyof Omit<ModelParamsView, "reasoningEffort" | "stopSequences">, string, { min?: string; max?: string; step: string; int?: boolean }][] = [
  ["maxOutputTokens", "max_output_tokens", { min: "1", step: "1", int: true }],
  ["temperature", "temperature", { min: "0", max: "2", step: "0.05" }],
  ["topP", "top_p", { min: "0", max: "1", step: "0.05" }],
  ["topK", "top_k", { min: "1", step: "1", int: true }],
  ["presencePenalty", "presence_penalty", { min: "-2", max: "2", step: "0.1" }],
  ["frequencyPenalty", "frequency_penalty", { min: "-2", max: "2", step: "0.1" }],
  ["seed", "seed", { step: "1", int: true }],
];

type DraftProvider = { name: string; type: ProviderType; url: string; apiKey: string; hasKey: boolean; keySource: "env" | "file" | "none" };
type DraftParams = Record<string, string>;
type DraftTask = { key: string; origKey?: string; builtin: boolean; labelKey?: string; required?: boolean; model: string; params: DraftParams; stops: string[] };
type DraftPrice = { model: string; input: string; cached: string; output: string };

const field = (label: string, control: HTMLElement, extra = "") =>
  el("label", { className: extra ? `param-field ${extra}` : "param-field" }, el("small", { textContent: label }), control);
const delBtn = (onclick: () => void) => el("button", { type: "button", className: "problem", textContent: t("delete"), onclick });
export const encodeStop = (s: string) => s.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t");
export const decodeStop = (s: string) => s.replace(/\\([\\nrt])/g, (_, c: string) => (c === "n" ? "\n" : c === "r" ? "\r" : c === "t" ? "\t" : "\\"));

function toDraftParams(params?: ModelParamsView): DraftParams {
  if (!params) return {};
  const out: DraftParams = {};
  if (params.reasoningEffort) out.reasoningEffort = params.reasoningEffort;
  for (const [k] of NUM_PARAMS) if (params[k] !== undefined) out[k] = String(params[k]);
  return out;
}

function parseDraftParams(draft: DraftParams, stops: string[]): ModelParamsView | null {
  const out: ModelParamsView = {};
  const effort = (draft.reasoningEffort ?? "").trim();
  if (effort) out.reasoningEffort = effort as ReasoningEffort;
  for (const [k, , meta] of NUM_PARAMS) {
    const raw = (draft[k] ?? "").trim();
    if (!raw) continue;
    const value = Number(raw);
    if (!Number.isFinite(value) || (meta.int && !Number.isInteger(value))) return null;
    out[k] = value;
  }
  const cleanStops = stops.map(decodeStop).filter((s) => s.length > 0);
  if (cleanStops.length > 0) out.stopSequences = cleanStops;
  return out;
}

function buildTasks(config: Start["modelConfig"]): DraftTask[] {
  const seen = new Set(BUILTIN_TASKS.map(([key]) => key));
  const extras = [...new Set([...Object.keys(config.text), ...Object.keys(config.params ?? {})])].filter((k) => !seen.has(k));
  return [
    ...BUILTIN_TASKS.map(([key, labelKey, required]) => ({
      key, builtin: true, labelKey, required, model: config.text[key] ?? "", params: toDraftParams(config.params?.[key]), stops: (config.params?.[key]?.stopSequences ?? []).map(encodeStop),
    })),
    ...extras.map((key) => ({ key, origKey: key, builtin: false, model: config.text[key] ?? "", params: toDraftParams(config.params?.[key]), stops: (config.params?.[key]?.stopSequences ?? []).map(encodeStop) })),
  ];
}

function buildPrices(config: Start["modelConfig"]): DraftPrice[] {
  return Object.entries(config.prices ?? {}).map(([model, p]) => ({
    model, input: String(p.input), cached: p.cached !== undefined ? String(p.cached) : "", output: String(p.output),
  }));
}

function renderParamsDetails(task: DraftTask): HTMLElement {
  const summary = el("summary");
  const sync = () => {
    const n = Object.values(task.params).filter((v) => v.trim()).length + (task.stops.some((s) => s.length > 0) ? 1 : 0);
    summary.textContent = n > 0 ? `${t("model_params")} (${n})` : t("model_params");
  };
  sync();
  const effortChoices: [string, string][] = [
    ["", task.key === "default" ? t("reasoning_default") : "-"],
    ...(task.key === "default" ? [] : ([["provider-default", t("reasoning_default")]] as [string, string][])),
    ...EFFORTS.map((level): [string, string] => [level, level]),
  ];
  const reasoningSelect = el(
    "select",
    { ariaLabel: t("reasoning_effort"), onchange: () => { task.params.reasoningEffort = reasoningSelect.value; sync(); } },
    ...effortChoices.map(([value, label]) => el("option", { value, selected: (task.params.reasoningEffort ?? "") === value }, label)),
  );
  const stopsList = el("div", { className: "provider-list" });
  const renderStops = () => {
    stopsList.replaceChildren(
      ...task.stops.map((val, idx) => {
        const inp = el("input", { type: "text", value: val, placeholder: t("stop_sequences_hint"), ariaLabel: t("stop_sequences"), oninput: () => { task.stops[idx] = inp.value; sync(); } });
        return el("div", { className: "provider-row" }, inp, delBtn(() => { task.stops.splice(idx, 1); renderStops(); sync(); }));
      }),
    );
  };
  renderStops();
  const addStop = el("button", { type: "button", textContent: t("add"), onclick: () => { task.stops.push(""); renderStops(); sync(); } });
  return el(
    "details", { className: "model-extra" }, summary,
    el(
      "div", { className: "param-grid" },
      field(t("reasoning_effort"), reasoningSelect),
      ...NUM_PARAMS.map(([k, labelKey, meta]) => {
        const input = el("input", {
          type: "number", value: task.params[k] ?? "", step: meta.step, ariaLabel: t(labelKey),
          oninput: () => { task.params[k] = input.value; sync(); },
        });
        if (meta.min !== undefined) input.min = meta.min;
        if (meta.max !== undefined) input.max = meta.max;
        return field(t(labelKey), input);
      }),
      el("div", { className: "param-field param-wide" }, el("small", { textContent: t("stop_sequences") }), stopsList, addStop),
    ),
  );
}

function renderPublicModels(section: HTMLElement, pm: PublicModelsView): HTMLElement {
  const choices = pm.active && !pm.allowed.some((a) => a.url === pm.active!.url)
    ? [...pm.allowed, { url: pm.active.url, type: pm.active.type }]
    : pm.allowed;
  const initial = pm.active ?? { type: choices[0]!.type, url: choices[0]!.url, model: "", hasKey: false };
  let url = initial.url;
  let type: ProviderType = initial.type;
  let model = initial.model;
  let apiKey = "";
  let hasActive = Boolean(pm.active?.hasKey);

  const sameActive = () => Boolean(hasActive && state.info.publicModels?.active?.url === url && state.info.publicModels?.active?.type === type);
  const syncKeyPlaceholder = () => { keyInput.placeholder = sameActive() ? t("public_key_active_hint") : t("public_key_placeholder"); };
  const typeSelect = el(
    "select", { ariaLabel: t("provider_type"), onchange: () => { type = typeSelect.value as ProviderType; syncKeyPlaceholder(); } },
    ...PROVIDER_TYPES.map(([value, labelKey]) => el("option", { value, selected: type === value }, t(labelKey))),
  );
  const urlSelect = el(
    "select",
    {
      ariaLabel: t("provider_url"),
      onchange: () => {
        url = urlSelect.value;
        const match = choices.find((a) => a.url === url);
        if (match) { type = match.type; typeSelect.value = type; }
        syncKeyPlaceholder();
      },
    },
    ...choices.map((a) => el("option", { value: a.url, selected: a.url === url }, a.url)),
  );
  const modelInput = el("input", { type: "text", value: model, placeholder: t("public_model_placeholder"), ariaLabel: t("price_model"), oninput: () => { model = modelInput.value; } });
  const keyInput = el("input", {
    type: "password", value: "", autocomplete: "off", ariaLabel: t("api_key"),
    oninput: () => { apiKey = keyInput.value; },
  });
  syncKeyPlaceholder();
  const statusMsg = el("small", { className: "models-status", ariaLive: "polite" });
  const setStatus = (msg: string, err = false) => { statusMsg.className = err ? "models-status problem" : "models-status"; statusMsg.textContent = msg; };

  const syncUi = (next: PublicModelsView, hasModel: boolean) => {
    state.info.publicModels = next;
    state.info.hasModel = hasModel;
    syncPublicModelFlag(hasModel, !hasModel);
    hasActive = Boolean(next.active?.hasKey);
    apiKey = "";
    keyInput.value = "";
    syncKeyPlaceholder();
    clearBtn.hidden = !hasActive;
    const bar = document.querySelector(".no-model-bar");
    if (bar) {
      bar.toggleAttribute("hidden", hasModel);
      const span = bar.querySelector("span");
      if (span && !hasModel) span.textContent = t("no_model");
    }
    dispatchEvent(new Event("covel:models"));
  };
  const testBtn = el("button", {
    type: "button", textContent: t("test_connection"),
    onclick: async () => {
      if (!model.trim()) return setStatus(t("invalid_input"), true);
      testBtn.disabled = true; setStatus(t("testing"));
      const res = await post<{ ok: true } | { ok: false; error: string }>("/models/test", { type, url, model: model.trim(), ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}) });
      testBtn.disabled = false;
      if ("ok" in res && res.ok) setStatus(t("test_ok"));
      else setStatus("error" in res ? (typeof res.error === "string" ? res.error : res.error.message) : t("unavailable"), true);
    },
  });
  const applyBtn = el("button", {
    type: "button", className: "primary", textContent: t("public_model_apply"),
    onclick: async () => {
      if (!model.trim() || (!apiKey.trim() && !sameActive())) return setStatus(t("invalid_input"), true);
      applyBtn.disabled = true; setStatus("");
      const res = await post<{ ok: true; publicModels: PublicModelsView; hasModel: boolean }>("/models", { type, url, model: model.trim(), ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}) });
      applyBtn.disabled = false;
      if ("ok" in res && res.ok) { syncUi(res.publicModels, res.hasModel); setStatus(t("public_model_active")); }
      else setStatus(res.error.message || t(res.error.code), true);
    },
  });
  const clearBtn = el("button", {
    type: "button", className: "problem", hidden: !hasActive, textContent: t("public_model_clear"),
    onclick: async () => {
      clearBtn.disabled = true;
      const res = await post<{ ok: true; publicModels: PublicModelsView; hasModel: boolean }>("/models", { clear: true });
      clearBtn.disabled = false;
      if ("ok" in res && res.ok) { syncUi(res.publicModels, false); setStatus(t("public_model_cleared")); }
      else setStatus(res.error.message || t(res.error.code), true);
    },
  });

  section.append(
    el("small", { textContent: t("public_model_note") }),
    el("div", { className: "provider-card" }, field(t("provider_url"), urlSelect), field(t("provider_type"), typeSelect), field(t("price_model"), modelInput), field(t("api_key"), keyInput)),
    el("div", { className: "save-actions" }, testBtn, applyBtn, clearBtn),
    statusMsg,
  );
  return section;
}

export function createModelsSection(): HTMLElement {
  const modelsSection = el("section", { className: "settings-section" }, el("h3", { textContent: t("models") }));
  if (state.info.modelConfigError) {
    modelsSection.append(el("p", { className: "problem", role: "alert", textContent: state.info.modelConfigError }));
    return modelsSection;
  }
  if (!state.info.canEditModels) {
    if (state.info.publicMode && state.info.publicModels && state.info.publicModels.allowed.length > 0) {
      return renderPublicModels(modelsSection, state.info.publicModels);
    }
    const modelEntries = Object.entries(state.info.models);
    modelsSection.append(
      modelEntries.length > 0
        ? el("dl", { className: "readonly-list" }, ...modelEntries.flatMap(([role, name]) => [el("dt", { textContent: role }), el("dd", { textContent: name })]))
        : el("small", { textContent: t("no_model") }),
    );
    return modelsSection;
  }

  modelsSection.append(el("small", { textContent: t("models_shared_note") }));
  const draftProviders: DraftProvider[] = state.info.modelConfig.providers.map((p) => ({ ...p, type: p.type ?? "openai-compatible", apiKey: "" }));
  if (draftProviders.length === 0) draftProviders.push({ name: "main", type: "openai-compatible", url: "", apiKey: "", hasKey: false, keySource: "none" });
  const draftTasks = buildTasks(state.info.modelConfig);
  const removedTasks = new Set<string>();
  const draftPrices = buildPrices(state.info.modelConfig);

  const urlHint = (type: ProviderType) => {
    const [, , hint] = PROVIDER_TYPES.find(([id]) => id === type) ?? PROVIDER_TYPES[0]!;
    return type === "openai-compatible" ? hint : `${t("provider_url_default")} (${hint})`;
  };
  const providersBox = el("div", { className: "provider-list" });
  const renderProviders = () => {
    providersBox.replaceChildren(
      ...draftProviders.map((p, idx) => {
        const nameInput = el("input", { type: "text", value: p.name, placeholder: t("provider_name"), ariaLabel: t("provider_name"), oninput: () => { p.name = nameInput.value; } });
        const urlInput = el("input", { type: "url", value: p.url, placeholder: urlHint(p.type), ariaLabel: t("provider_url"), oninput: () => { p.url = urlInput.value; } });
        const typeSelect = el(
          "select",
          {
            ariaLabel: t("provider_type"),
            onchange: () => {
              p.type = typeSelect.value as ProviderType;
              urlInput.placeholder = urlHint(p.type);
            },
          },
          ...PROVIDER_TYPES.map(([value, labelKey]) => el("option", { value, selected: p.type === value }, t(labelKey))),
        );
        const keyHint = p.keySource === "env" ? t("key_env_hint") : p.hasKey ? t("key_saved_hint") : t("key_none_hint");
        const keyInput = el("input", { type: "password", value: p.apiKey, placeholder: keyHint, ariaLabel: t("api_key"), autocomplete: "off", oninput: () => { p.apiKey = keyInput.value; } });
        return el(
          "div",
          { className: "provider-card" },
          el("div", { className: "provider-row" }, nameInput, delBtn(() => { draftProviders.splice(idx, 1); renderProviders(); })),
          field(t("provider_type"), typeSelect),
          urlInput,
          keyInput,
        );
      }),
    );
  };
  renderProviders();

  const tasksBox = el("div", { className: "provider-list" });
  const renderTasks = () => {
    tasksBox.replaceChildren(
      ...draftTasks.map((task, idx) => {
        const modelInput = el("input", {
          type: "text", value: task.model,
          placeholder:
            task.key === "speech"
              ? t("role_speech_optional")
              : task.key === "image"
                ? t("role_image_optional")
                : task.required
                  ? t("role_placeholder")
                  : t("role_optional"),
          ariaLabel: task.labelKey ? t(task.labelKey) : t("price_model"), oninput: () => { task.model = modelInput.value; },
        });
        if (task.builtin) {
          return el(
            "div", { className: "provider-card task-card" },
            el("div", { className: "settings-row" }, el("span", { textContent: t(task.labelKey!) }), modelInput),
            task.key !== "speech" && task.key !== "image" && renderParamsDetails(task),
          );
        }
        const keyInput = el("input", { type: "text", value: task.key, placeholder: t("task_name"), ariaLabel: t("task_name"), oninput: () => { task.key = keyInput.value; } });
        const remove = delBtn(() => { if (task.origKey) removedTasks.add(task.origKey); draftTasks.splice(idx, 1); renderTasks(); });
        return el("div", { className: "provider-card task-card" }, el("div", { className: "provider-row" }, keyInput, remove), modelInput, renderParamsDetails(task));
      }),
    );
  };
  renderTasks();

  const pricesSummary = el("summary");
  const pricesList = el("div", { className: "provider-list" });
  const renderPrices = () => {
    pricesSummary.textContent = draftPrices.length > 0 ? `${t("model_prices")} (${draftPrices.length})` : t("model_prices");
    pricesList.replaceChildren(
      ...draftPrices.map((p, idx) => {
        const modelInput = el("input", { type: "text", value: p.model, placeholder: t("role_placeholder"), ariaLabel: t("price_model"), oninput: () => { p.model = modelInput.value; } });
        const num = (key: "input" | "cached" | "output", labelKey: string, placeholder: string) => {
          const inp = el("input", { type: "number", value: p[key], min: "0", step: "0.01", placeholder, ariaLabel: t(labelKey), oninput: () => { p[key] = inp.value; } });
          return field(t(labelKey), inp);
        };
        return el(
          "div", { className: "provider-card" },
          el("div", { className: "provider-row" }, modelInput, delBtn(() => { draftPrices.splice(idx, 1); renderPrices(); })),
          el("div", { className: "price-grid" }, num("input", "price_input", "0"), num("cached", "price_cached", "-"), num("output", "price_output", "0")),
        );
      }),
    );
  };
  renderPrices();

  const statusMsg = el("small", { className: "models-status", ariaLive: "polite" });
  const setProblem = (message: string) => { statusMsg.className = "models-status problem"; statusMsg.textContent = message; };
  const testBtn = el("button", {
    type: "button",
    textContent: t("test_connection"),
    onclick: async () => {
      const target = (draftTasks.find((task) => task.key === "default")?.model ?? "").trim();
      const slash = target.indexOf("/");
      const provName = slash > 0 ? target.slice(0, slash) : draftProviders[0]?.name.trim() ?? "";
      const modelName = slash > 0 ? target.slice(slash + 1) : "";
      const draft = draftProviders.find((p) => p.name.trim() === provName);
      const url = draft?.url.trim() ?? "";
      if (!provName || !modelName || !draft || (draft.type === "openai-compatible" && !url)) return setProblem(t("invalid_input"));
      testBtn.disabled = true;
      statusMsg.className = "models-status";
      statusMsg.textContent = t("testing");
      const res = await post<{ ok: true } | { ok: false; error: string }>("/models/test", {
        provider: provName, type: draft.type, model: modelName, url, ...(draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}),
      });
      testBtn.disabled = false;
      if ("ok" in res && res.ok) { statusMsg.className = "models-status"; statusMsg.textContent = t("test_ok"); }
      else setProblem("error" in res ? (typeof res.error === "string" ? res.error : res.error.message) : t("unavailable"));
    },
  });
  const saveBtn = el("button", {
    type: "button",
    className: "primary",
    textContent: t("save"),
    onclick: async () => {
      const providers = draftProviders
        .filter((p) => p.name.trim() || p.url.trim())
        .map((p) => ({
          name: p.name.trim(),
          type: p.type,
          ...(p.url.trim() ? { url: p.url.trim() } : {}),
          ...(p.apiKey.trim() ? { apiKey: p.apiKey.trim() } : {}),
        }));
      const text: Record<string, string> = {};
      const params: Record<string, ModelParamsView> = {};
      const seenKeys = new Set<string>();
      for (const k of removedTasks) { text[k] = ""; params[k] = {}; }
      for (const task of draftTasks) {
        const key = task.key.trim();
        const parsed = parseDraftParams(task.params, task.stops);
        if (!parsed) return setProblem(t("invalid_input"));
        const hasData = Boolean(task.model.trim()) || Object.keys(parsed).length > 0;
        if (!key) {
          if (hasData) return setProblem(t("invalid_input"));
          if (task.origKey) { text[task.origKey] = ""; params[task.origKey] = {}; }
          continue;
        }
        if (seenKeys.has(key)) return setProblem(t("invalid_input"));
        seenKeys.add(key);
        if (task.origKey && task.origKey !== key && !seenKeys.has(task.origKey)) { text[task.origKey] = ""; params[task.origKey] = {}; }
        text[key] = task.model.trim();
        params[key] = parsed;
      }
      const prices: Record<string, ModelPriceView> = {};
      for (const p of draftPrices) {
        const model = p.model.trim();
        if (!model && !p.input.trim() && !p.cached.trim() && !p.output.trim()) continue;
        const input = Number(p.input.trim());
        const output = Number(p.output.trim());
        const cached = p.cached.trim() ? Number(p.cached.trim()) : undefined;
        if (!model || !p.input.trim() || !p.output.trim() || !Number.isFinite(input) || !Number.isFinite(output) || input < 0 || output < 0 || (cached !== undefined && (!Number.isFinite(cached) || cached < 0))) {
          return setProblem(t("invalid_input"));
        }
        prices[model] = { input, output, ...(cached !== undefined ? { cached } : {}) };
      }
      saveBtn.disabled = true;
      statusMsg.className = "models-status";
      statusMsg.textContent = "";
      const res = await post<{ ok: true; modelConfig: Start["modelConfig"]; hasSpeech?: boolean; hasImage?: boolean }>("/models", { providers, text, params, prices });
      saveBtn.disabled = false;
      if ("ok" in res && res.ok) {
        state.info.modelConfig = res.modelConfig;
        state.info.models = res.modelConfig.text;
        state.info.hasModel = Boolean(res.modelConfig.text.default);
        state.info.hasSpeech = res.hasSpeech ?? Boolean(res.modelConfig.text.speech);
        state.info.hasImage = res.hasImage ?? Boolean(res.modelConfig.text.image);
        dispatchEvent(new Event("covel:models"));
        document.querySelector(".no-model-bar")?.toggleAttribute("hidden", state.info.hasModel);
        document.querySelector(".model-guide")?.toggleAttribute("hidden", state.info.hasModel);
        removedTasks.clear();
        draftProviders.splice(0, draftProviders.length, ...res.modelConfig.providers.map((p) => ({ ...p, type: p.type ?? "openai-compatible", apiKey: "" })));
        if (draftProviders.length === 0) draftProviders.push({ name: "main", type: "openai-compatible", url: "", apiKey: "", hasKey: false, keySource: "none" });
        draftTasks.splice(0, draftTasks.length, ...buildTasks(res.modelConfig));
        draftPrices.splice(0, draftPrices.length, ...buildPrices(res.modelConfig));
        renderProviders();
        renderTasks();
        renderPrices();
        statusMsg.textContent = t("saved");
      } else {
        setProblem(res.error.message || t(res.error.code));
      }
    },
  });
  const addProviderBtn = el("button", { type: "button", textContent: t("add_provider"), onclick: () => { draftProviders.push({ name: "", type: "openai-compatible", url: "", apiKey: "", hasKey: false, keySource: "none" }); renderProviders(); } });
  const addTaskBtn = el("button", { type: "button", textContent: t("add_task"), onclick: () => { draftTasks.push({ key: "", builtin: false, model: "", params: {}, stops: [] }); renderTasks(); } });
  const addPriceBtn = el("button", { type: "button", textContent: t("add_price"), onclick: () => { draftPrices.push({ model: "", input: "", cached: "", output: "" }); renderPrices(); } });
  modelsSection.append(
    el("h4", { textContent: t("providers") }), providersBox, addProviderBtn,
    el("h4", { textContent: t("task_models") }), tasksBox, addTaskBtn,
    el("details", { className: "model-extra" }, pricesSummary, pricesList, addPriceBtn),
    el("div", { className: "save-actions" }, testBtn, saveBtn), statusMsg,
  );
  return modelsSection;
}
