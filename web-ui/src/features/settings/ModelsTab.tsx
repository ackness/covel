import { ChevronDown, Plus, PlugZap, Trash2 } from "lucide-react";
import { useActionState, useState } from "react";
import { postApi, syncPublicModelFlag, type Start } from "@/api/client.ts";
import { EmptyState, PanelSection, SettingRow, StatusBadge, SurfaceCard } from "@/components/patterns.tsx";
import { Alert } from "@/components/ui/alert.tsx";
import { Button, IconButton } from "@/components/ui/button.tsx";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible.tsx";
import { Input } from "@/components/ui/input.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.tsx";
import { Separator } from "@/components/ui/separator.tsx";
import type { ModelParamsView, ModelPriceView, ProviderType, PublicModelsView, ReasoningEffort } from "../../../../web/messages.ts";
import { useApp } from "@/state/app.tsx";
import { useToast } from "@/state/toast.tsx";

const BUILTIN_TASKS: readonly [string, string, boolean][] = [
  ["default", "role_default", true],
  ["narrate", "role_narrate", false],
  ["judge", "role_judge", false],
  ["suggest", "role_suggest", false],
  ["author", "role_author", false],
  ["speech", "role_speech", false],
  ["image", "role_image", false],
];

const PROVIDER_TYPES: readonly [ProviderType, string, string][] = [
  ["openai-compatible", "provider_openai_compatible", "https://api.example.com/v1"],
  ["openai", "provider_openai", "https://api.openai.com/v1"],
  ["anthropic", "provider_anthropic", "https://api.anthropic.com/v1"],
  ["google", "provider_google", "https://generativelanguage.googleapis.com/v1beta"],
];

const EFFORTS: readonly ReasoningEffort[] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const EFFORT_EMPTY = "__covel_effort_unset__";

const NUM_PARAMS: readonly [
  keyof Omit<ModelParamsView, "reasoningEffort" | "stopSequences">,
  string,
  { min?: number; max?: number; step: string; int?: boolean },
][] = [
  ["maxOutputTokens", "max_output_tokens", { min: 1, step: "1", int: true }],
  ["temperature", "temperature", { min: 0, max: 2, step: "0.05" }],
  ["topP", "top_p", { min: 0, max: 1, step: "0.05" }],
  ["topK", "top_k", { min: 1, step: "1", int: true }],
  ["presencePenalty", "presence_penalty", { min: -2, max: 2, step: "0.1" }],
  ["frequencyPenalty", "frequency_penalty", { min: -2, max: 2, step: "0.1" }],
  ["seed", "seed", { step: "1", int: true }],
];

let uidSeq = 1;
const nextUid = () => uidSeq++;

export const encodeStop = (s: string) => s.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t");
export const decodeStop = (s: string) => s.replace(/\\([\\nrt])/g, (_, c: string) => (c === "n" ? "\n" : c === "r" ? "\r" : c === "t" ? "\t" : "\\"));

type DraftProvider = { uid: number; name: string; type: ProviderType; url: string; apiKey: string; hasKey: boolean; keySource: "env" | "file" | "none" };
type DraftParams = Record<string, string>;
type DraftStop = { uid: number; value: string };
type DraftTask = { uid: number; key: string; origKey?: string; builtin: boolean; labelKey?: string; required?: boolean; model: string; params: DraftParams; stops: DraftStop[] };
type DraftPrice = { uid: number; model: string; input: string; cached: string; output: string };
type TestState = { status: "idle" | "ok" | "error"; message: string };

function toDraftParams(params?: ModelParamsView): DraftParams {
  if (!params) return {};
  const out: DraftParams = {};
  if (params.reasoningEffort) out.reasoningEffort = params.reasoningEffort;
  for (const [k] of NUM_PARAMS) if (params[k] !== undefined) out[k] = String(params[k]);
  return out;
}

function parseDraftParams(draft: DraftParams, stops: readonly DraftStop[]): ModelParamsView | null {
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
  const cleanStops = stops.map((s) => decodeStop(s.value)).filter((s) => s.length > 0);
  if (cleanStops.length > 0) out.stopSequences = cleanStops;
  return out;
}

function buildProviders(config: Start["modelConfig"]): DraftProvider[] {
  const list: DraftProvider[] = config.providers.map((p) => ({
    uid: nextUid(),
    name: p.name,
    type: p.type ?? "openai-compatible",
    url: p.url,
    apiKey: "",
    hasKey: p.hasKey,
    keySource: p.keySource,
  }));
  if (list.length === 0) {
    list.push({ uid: nextUid(), name: "main", type: "openai-compatible", url: "", apiKey: "", hasKey: false, keySource: "none" });
  }
  return list;
}

function buildTasks(config: Start["modelConfig"]): DraftTask[] {
  const seen = new Set(BUILTIN_TASKS.map(([key]) => key));
  const extras = [...new Set([...Object.keys(config.text), ...Object.keys(config.params ?? {})])].filter((k) => !seen.has(k));
  return [
    ...BUILTIN_TASKS.map(([key, labelKey, required]) => ({
      uid: nextUid(),
      key,
      builtin: true,
      labelKey,
      required,
      model: config.text[key] ?? "",
      params: toDraftParams(config.params?.[key]),
      stops: (config.params?.[key]?.stopSequences ?? []).map((v) => ({ uid: nextUid(), value: encodeStop(v) })),
    })),
    ...extras.map((key) => ({
      uid: nextUid(),
      key,
      origKey: key,
      builtin: false,
      model: config.text[key] ?? "",
      params: toDraftParams(config.params?.[key]),
      stops: (config.params?.[key]?.stopSequences ?? []).map((v) => ({ uid: nextUid(), value: encodeStop(v) })),
    })),
  ];
}

function buildPrices(config: Start["modelConfig"]): DraftPrice[] {
  return Object.entries(config.prices ?? {}).map(([model, p]) => ({
    uid: nextUid(),
    model,
    input: String(p.input),
    cached: p.cached !== undefined ? String(p.cached) : "",
    output: String(p.output),
  }));
}

function PublicModelsPanel({ pm }: { pm: PublicModelsView }) {
  const { refreshStart, clearModelLost, t } = useApp();
  const { toast } = useToast();

  const choices = pm.active && !pm.allowed.some((a) => a.url === pm.active!.url)
    ? [...pm.allowed, { url: pm.active.url, type: pm.active.type }]
    : pm.allowed;
  const initial = pm.active ?? { type: choices[0]!.type, url: choices[0]!.url, model: "", hasKey: false };

  const [url, setUrl] = useState(initial.url);
  const [type, setType] = useState<ProviderType>(initial.type);
  const [model, setModel] = useState(initial.model);
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [statusError, setStatusError] = useState("");

  const hasActive = Boolean(pm.active?.hasKey);
  const sameActive = Boolean(hasActive && pm.active?.url === url && pm.active?.type === type);

  const [testState, runTest, testing] = useActionState<TestState, FormData>(async () => {
    if (!model.trim()) return { status: "error", message: t("invalid_input") };
    const res = await postApi<{ ok: true } | { ok: false; error: string }>("/models/test", {
      type,
      url,
      model: model.trim(),
      ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
    });
    if ("ok" in res && res.ok) return { status: "ok", message: t("test_ok") };
    const msg = "error" in res ? (typeof res.error === "string" ? res.error : res.error.message) : t("unavailable");
    return { status: "error", message: msg };
  }, { status: "idle", message: "" });

  const handleApply = async () => {
    if (!model.trim() || (!apiKey.trim() && !sameActive)) {
      setStatusError(t("invalid_input"));
      return;
    }
    setBusy(true);
    setStatusError("");
    const res = await postApi<{ ok: true; publicModels: PublicModelsView; hasModel: boolean }>("/models", {
      type,
      url,
      model: model.trim(),
      ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
    });
    if ("ok" in res && res.ok) {
      setApiKey("");
      syncPublicModelFlag(res.hasModel, !res.hasModel);
      const refreshed = await refreshStart();
      if (refreshed?.hasModel) clearModelLost();
      setBusy(false);
      // Yield a macrotask so React commits refreshed `info` before `covel:models` listeners inspect `getInfo()`.
      await new Promise<void>((r) => setTimeout(r, 0));
      dispatchEvent(new CustomEvent("covel:models", { detail: { hasModel: Boolean(refreshed?.hasModel ?? res.hasModel) } }));
      toast({ title: t("public_model_active"), variant: "success" });
    } else {
      setBusy(false);
      setStatusError(res.error.message || t(res.error.code));
    }
  };

  const handleClear = async () => {
    setBusy(true);
    setStatusError("");
    const res = await postApi<{ ok: true; publicModels: PublicModelsView; hasModel: boolean }>("/models", { clear: true });
    if ("ok" in res && res.ok) {
      setApiKey("");
      syncPublicModelFlag(false, true);
      clearModelLost();
      const refreshed = await refreshStart();
      setBusy(false);
      await new Promise<void>((r) => setTimeout(r, 0));
      dispatchEvent(new CustomEvent("covel:models", { detail: { hasModel: Boolean(refreshed?.hasModel) } }));
      toast({ title: t("public_model_cleared"), variant: "success" });
    } else {
      setBusy(false);
      setStatusError(res.error.message || t(res.error.code));
    }
  };

  return (
    <PanelSection
      title={t("models")}
      action={hasActive ? <StatusBadge tone="success">{t("current")}</StatusBadge> : undefined}
    >
      <Alert variant="info">{t("public_model_note")}</Alert>

      <SurfaceCard className="space-y-3">
        <div className="space-y-1.5">
          <label htmlFor="pub-model-url" className="text-xs font-medium text-foreground">
            {t("provider_url")}
          </label>
          <Select
            value={url}
            onValueChange={(next) => {
              setUrl(next);
              const match = choices.find((c) => c.url === next);
              if (match) setType(match.type);
            }}
          >
            <SelectTrigger id="pub-model-url" aria-label={t("provider_url")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {choices.map((entry) => (
                <SelectItem key={entry.url} value={entry.url}>
                  {entry.url}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <label htmlFor="pub-model-type" className="text-xs font-medium text-foreground">
              {t("provider_type")}
            </label>
            <Select value={type} onValueChange={(next) => setType(next as ProviderType)}>
              <SelectTrigger id="pub-model-type" aria-label={t("provider_type")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {PROVIDER_TYPES.map(([val, labelKey]) => (
                  <SelectItem key={val} value={val}>
                    {t(labelKey)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="pub-model-id" className="text-xs font-medium text-foreground">
              {t("price_model")}
            </label>
            <Input
              id="pub-model-id"
              value={model}
              placeholder={t("public_model_placeholder")}
              aria-label={t("price_model")}
              onChange={(e) => setModel(e.target.value)}
            />
          </div>
        </div>

        <div className="space-y-1.5">
          <label htmlFor="pub-model-key" className="text-xs font-medium text-foreground">
            {t("api_key")}
          </label>
          <Input
            id="pub-model-key"
            type="password"
            autoComplete="off"
            value={apiKey}
            placeholder={sameActive ? t("public_key_active_hint") : t("public_key_placeholder")}
            aria-label={t("api_key")}
            onChange={(e) => setApiKey(e.target.value)}
          />
        </div>
      </SurfaceCard>

      {statusError ? <Alert variant="destructive">{statusError}</Alert> : null}
      {testState.status === "ok" ? <Alert variant="success">{testState.message}</Alert> : null}
      {testState.status === "error" ? <Alert variant="destructive">{testState.message}</Alert> : null}

      <div className="flex flex-wrap items-center justify-end gap-2">
        <form action={runTest}>
          <Button type="submit" variant="secondary" size="sm" loading={testing} disabled={busy}>
            <PlugZap aria-hidden="true" />
            {testing ? t("testing") : t("test_connection")}
          </Button>
        </form>
        {hasActive ? (
          <Button variant="destructive" size="sm" disabled={busy || testing} onClick={() => void handleClear()}>
            {t("public_model_clear")}
          </Button>
        ) : null}
        <Button variant="primary" size="sm" loading={busy} disabled={testing} onClick={() => void handleApply()}>
          {t("public_model_apply")}
        </Button>
      </div>
    </PanelSection>
  );
}

function TaskParamsSection({
  task,
  onChange,
}: {
  task: DraftTask;
  onChange: (updater: (prev: DraftTask) => DraftTask) => void;
}) {
  const { t } = useApp();
  const [open, setOpen] = useState(false);

  const count = Object.values(task.params).filter((v) => v.trim()).length + (task.stops.some((s) => s.value.length > 0) ? 1 : 0);
  const effortChoices: [string, string][] = [
    [EFFORT_EMPTY, task.key === "default" ? t("reasoning_default") : "-"],
    ...(task.key === "default" ? [] : ([["provider-default", t("reasoning_default")]] as [string, string][])),
    ...EFFORTS.map((level): [string, string] => [level, level]),
  ];
  const currentEffort = task.params.reasoningEffort || EFFORT_EMPTY;

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger asChild>
        <Button variant="ghost" size="xs" className="w-full justify-between px-2 text-muted-foreground hover:text-foreground">
          <span>{count > 0 ? `${t("model_params")} (${count})` : t("model_params")}</span>
          <ChevronDown className={open ? "size-3.5 rotate-180 transition-transform" : "size-3.5 transition-transform"} aria-hidden="true" />
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent className="space-y-3 pt-2">
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <div className="space-y-1">
            <span className="text-xs text-muted-foreground">{t("reasoning_effort")}</span>
            <Select
              value={currentEffort}
              onValueChange={(val) =>
                onChange((prev) => ({
                  ...prev,
                  params: { ...prev.params, reasoningEffort: val === EFFORT_EMPTY ? "" : val },
                }))
              }
            >
              <SelectTrigger aria-label={t("reasoning_effort")} className="h-8 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {effortChoices.map(([val, label]) => (
                  <SelectItem key={val} value={val}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {NUM_PARAMS.map(([paramKey, labelKey, meta]) => (
            <div key={paramKey} className="space-y-1">
              <span className="text-xs text-muted-foreground">{t(labelKey)}</span>
              <Input
                type="number"
                className="covel-tabular h-8 text-xs"
                value={task.params[paramKey] ?? ""}
                min={meta.min}
                max={meta.max}
                step={meta.step}
                aria-label={t(labelKey)}
                onChange={(e) => {
                  const val = e.target.value;
                  onChange((prev) => ({ ...prev, params: { ...prev.params, [paramKey]: val } }));
                }}
              />
            </div>
          ))}
        </div>

        <div className="space-y-2">
          <span className="text-xs font-medium text-muted-foreground">{t("stop_sequences")}</span>
          <div className="space-y-1.5">
            {task.stops.map((stop) => (
              <div key={stop.uid} className="flex items-center gap-1.5">
                <Input
                  className="covel-tabular h-8 flex-1 text-xs"
                  value={stop.value}
                  placeholder={t("stop_sequences_hint")}
                  aria-label={t("stop_sequences")}
                  onChange={(e) => {
                    const val = e.target.value;
                    onChange((prev) => ({
                      ...prev,
                      stops: prev.stops.map((item) => (item.uid === stop.uid ? { ...item, value: val } : item)),
                    }));
                  }}
                />
                <IconButton
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("delete")}
                  onClick={() =>
                    onChange((prev) => ({
                      ...prev,
                      stops: prev.stops.filter((item) => item.uid !== stop.uid),
                    }))
                  }
                >
                  <Trash2 className="text-muted-foreground hover:text-destructive" aria-hidden="true" />
                </IconButton>
              </div>
            ))}
          </div>
          <Button
            variant="outline"
            size="xs"
            onClick={() => onChange((prev) => ({ ...prev, stops: [...prev.stops, { uid: nextUid(), value: "" }] }))}
          >
            <Plus aria-hidden="true" />
            {t("add")}
          </Button>
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

export function ModelsTab() {
  const { info, refreshStart, t } = useApp();
  const { toast } = useToast();

  const [providers, setProviders] = useState<DraftProvider[]>(() => (info ? buildProviders(info.modelConfig) : []));
  const [tasks, setTasks] = useState<DraftTask[]>(() => (info ? buildTasks(info.modelConfig) : []));
  const [removedTasks, setRemovedTasks] = useState<string[]>([]);
  const [prices, setPrices] = useState<DraftPrice[]>(() => (info ? buildPrices(info.modelConfig) : []));
  const [pricesOpen, setPricesOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");

  const [testState, runTest, testing] = useActionState<TestState, FormData>(async () => {
    const target = (tasks.find((task) => task.key === "default")?.model ?? "").trim();
    const slash = target.indexOf("/");
    const provName = slash > 0 ? target.slice(0, slash) : providers[0]?.name.trim() ?? "";
    const modelName = slash > 0 ? target.slice(slash + 1) : "";
    const draft = providers.find((p) => p.name.trim() === provName);
    const url = draft?.url.trim() ?? "";
    if (!provName || !modelName || !draft || (draft.type === "openai-compatible" && !url)) {
      return { status: "error", message: t("invalid_input") };
    }
    const res = await postApi<{ ok: true } | { ok: false; error: string }>("/models/test", {
      provider: provName,
      type: draft.type,
      model: modelName,
      url,
      ...(draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}),
    });
    if ("ok" in res && res.ok) return { status: "ok", message: t("test_ok") };
    const msg = "error" in res ? (typeof res.error === "string" ? res.error : res.error.message) : t("unavailable");
    return { status: "error", message: msg };
  }, { status: "idle", message: "" });

  if (!info) return null;

  if (info.modelConfigError) {
    return (
      <PanelSection title={t("models")}>
        <Alert variant="destructive" title={t("models")}>
          {info.modelConfigError}
        </Alert>
      </PanelSection>
    );
  }

  if (!info.canEditModels) {
    if (info.publicMode && info.publicModels && info.publicModels.allowed.length > 0) {
      return <PublicModelsPanel pm={info.publicModels} />;
    }
    const entries = Object.entries(info.models);
    return (
      <PanelSection title={t("models")}>
        {entries.length > 0 ? (
          <SurfaceCard className="divide-y divide-border/70">
            {entries.map(([role, name]) => (
              <SettingRow key={role} label={role} control={<span className="covel-tabular text-xs text-muted-foreground">{name}</span>} />
            ))}
          </SurfaceCard>
        ) : (
          <EmptyState title={t("no_model")} />
        )}
      </PanelSection>
    );
  }

  const urlHint = (type: ProviderType) => {
    const [, , hint] = PROVIDER_TYPES.find(([id]) => id === type) ?? PROVIDER_TYPES[0]!;
    return type === "openai-compatible" ? hint : `${t("provider_url_default")} (${hint})`;
  };

  const handleSave = async () => {
    setSaveError("");
    const cleanProviders = providers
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
    for (const k of removedTasks) {
      text[k] = "";
      params[k] = {};
    }
    for (const task of tasks) {
      const key = task.key.trim();
      const parsed = parseDraftParams(task.params, task.stops);
      if (!parsed) return setSaveError(t("invalid_input"));
      const hasData = Boolean(task.model.trim()) || Object.keys(parsed).length > 0;
      if (!key) {
        if (hasData) return setSaveError(t("invalid_input"));
        if (task.origKey) {
          text[task.origKey] = "";
          params[task.origKey] = {};
        }
        continue;
      }
      if (seenKeys.has(key)) return setSaveError(t("invalid_input"));
      seenKeys.add(key);
      if (task.origKey && task.origKey !== key && !seenKeys.has(task.origKey)) {
        text[task.origKey] = "";
        params[task.origKey] = {};
      }
      text[key] = task.model.trim();
      params[key] = parsed;
    }
    const cleanPrices: Record<string, ModelPriceView> = {};
    for (const p of prices) {
      const model = p.model.trim();
      if (!model && !p.input.trim() && !p.cached.trim() && !p.output.trim()) continue;
      const input = Number(p.input.trim());
      const output = Number(p.output.trim());
      const cached = p.cached.trim() ? Number(p.cached.trim()) : undefined;
      if (
        !model ||
        !p.input.trim() ||
        !p.output.trim() ||
        !Number.isFinite(input) ||
        !Number.isFinite(output) ||
        input < 0 ||
        output < 0 ||
        (cached !== undefined && (!Number.isFinite(cached) || cached < 0))
      ) {
        return setSaveError(t("invalid_input"));
      }
      cleanPrices[model] = { input, output, ...(cached !== undefined ? { cached } : {}) };
    }

    setSaving(true);
    const res = await postApi<{ ok: true; modelConfig: Start["modelConfig"]; hasSpeech?: boolean; hasImage?: boolean }>("/models", {
      providers: cleanProviders,
      text,
      params,
      prices: cleanPrices,
    });
    if ("ok" in res && res.ok) {
      setRemovedTasks([]);
      setProviders(buildProviders(res.modelConfig));
      setTasks(buildTasks(res.modelConfig));
      setPrices(buildPrices(res.modelConfig));
      const refreshed = await refreshStart();
      setSaving(false);
      await new Promise<void>((r) => setTimeout(r, 0));
      dispatchEvent(new CustomEvent("covel:models", { detail: { hasModel: Boolean(refreshed?.hasModel) } }));
      toast({ title: t("saved"), variant: "success" });
    } else {
      setSaving(false);
      setSaveError(res.error.message || t(res.error.code));
    }
  };

  return (
    <div className="space-y-6">
      {!info.hasModel ? (
        <Alert variant="info" title={t("model_guide_title")}>
          {t("model_guide_body")}
        </Alert>
      ) : null}

      {info.sharedModels ? (
        <p className="text-xs text-muted-foreground">{t("models_shared_note")}</p>
      ) : null}

      <PanelSection
        title={t("providers")}
        action={
          <Button
            variant="outline"
            size="xs"
            onClick={() =>
              setProviders((prev) => [
                ...prev,
                { uid: nextUid(), name: "", type: "openai-compatible", url: "", apiKey: "", hasKey: false, keySource: "none" },
              ])
            }
          >
            <Plus aria-hidden="true" />
            {t("add_provider")}
          </Button>
        }
      >
        <div className="space-y-3">
          {providers.map((p) => {
            const keyHint = p.keySource === "env" ? t("key_env_hint") : p.hasKey ? t("key_saved_hint") : t("key_none_hint");
            return (
              <SurfaceCard key={p.uid} className="space-y-2.5">
                <div className="flex items-center gap-2">
                  <Input
                    value={p.name}
                    placeholder={t("provider_name")}
                    aria-label={t("provider_name")}
                    onChange={(e) => {
                      const val = e.target.value;
                      setProviders((prev) => prev.map((item) => (item.uid === p.uid ? { ...item, name: val } : item)));
                    }}
                  />
                  <IconButton
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t("delete")}
                    onClick={() => setProviders((prev) => prev.filter((item) => item.uid !== p.uid))}
                  >
                    <Trash2 className="text-muted-foreground hover:text-destructive" aria-hidden="true" />
                  </IconButton>
                </div>

                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <div className="space-y-1">
                    <span className="text-xs text-muted-foreground">{t("provider_type")}</span>
                    <Select
                      value={p.type}
                      onValueChange={(next) =>
                        setProviders((prev) => prev.map((item) => (item.uid === p.uid ? { ...item, type: next as ProviderType } : item)))
                      }
                    >
                      <SelectTrigger aria-label={t("provider_type")}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {PROVIDER_TYPES.map(([val, labelKey]) => (
                          <SelectItem key={val} value={val}>
                            {t(labelKey)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="space-y-1">
                    <span className="text-xs text-muted-foreground">{t("provider_url")}</span>
                    <Input
                      type="url"
                      value={p.url}
                      placeholder={urlHint(p.type)}
                      aria-label={t("provider_url")}
                      onChange={(e) => {
                        const val = e.target.value;
                        setProviders((prev) => prev.map((item) => (item.uid === p.uid ? { ...item, url: val } : item)));
                      }}
                    />
                  </div>
                </div>

                <Input
                  type="password"
                  autoComplete="off"
                  value={p.apiKey}
                  placeholder={keyHint}
                  aria-label={t("api_key")}
                  onChange={(e) => {
                    const val = e.target.value;
                    setProviders((prev) => prev.map((item) => (item.uid === p.uid ? { ...item, apiKey: val } : item)));
                  }}
                />
              </SurfaceCard>
            );
          })}
        </div>
      </PanelSection>

      <Separator />

      <PanelSection
        title={t("task_models")}
        action={
          <Button
            variant="outline"
            size="xs"
            onClick={() =>
              setTasks((prev) => [...prev, { uid: nextUid(), key: "", builtin: false, model: "", params: {}, stops: [] }])
            }
          >
            <Plus aria-hidden="true" />
            {t("add_task")}
          </Button>
        }
      >
        <div className="space-y-2.5">
          {tasks.map((task) => {
            const placeholder =
              task.key === "speech"
                ? t("role_speech_optional")
                : task.key === "image"
                  ? t("role_image_optional")
                  : task.required
                    ? t("role_placeholder")
                    : t("role_optional");
            const updateTask = (updater: (prev: DraftTask) => DraftTask) =>
              setTasks((prev) => prev.map((item) => (item.uid === task.uid ? updater(item) : item)));

            return (
              <SurfaceCard key={task.uid} className="space-y-2 py-2.5">
                {task.builtin ? (
                  <SettingRow
                    label={t(task.labelKey!)}
                    className="py-0.5"
                    control={
                      <Input
                        className="w-full sm:w-56"
                        value={task.model}
                        placeholder={placeholder}
                        aria-label={t(task.labelKey!)}
                        onChange={(e) => {
                          const val = e.target.value;
                          updateTask((prev) => ({ ...prev, model: val }));
                        }}
                      />
                    }
                  />
                ) : (
                  <div className="space-y-2">
                    <div className="flex items-center gap-2">
                      <Input
                        value={task.key}
                        placeholder={t("task_name")}
                        aria-label={t("task_name")}
                        onChange={(e) => {
                          const val = e.target.value;
                          updateTask((prev) => ({ ...prev, key: val }));
                        }}
                      />
                      <IconButton
                        variant="ghost"
                        size="icon-sm"
                        aria-label={t("delete")}
                        onClick={() => {
                          if (task.origKey) setRemovedTasks((prev) => [...prev, task.origKey!]);
                          setTasks((prev) => prev.filter((item) => item.uid !== task.uid));
                        }}
                      >
                        <Trash2 className="text-muted-foreground hover:text-destructive" aria-hidden="true" />
                      </IconButton>
                    </div>
                    <Input
                      value={task.model}
                      placeholder={t("role_placeholder")}
                      aria-label={t("price_model")}
                      onChange={(e) => {
                        const val = e.target.value;
                        updateTask((prev) => ({ ...prev, model: val }));
                      }}
                    />
                  </div>
                )}

                {task.key !== "speech" && task.key !== "image" ? (
                  <TaskParamsSection task={task} onChange={updateTask} />
                ) : null}
              </SurfaceCard>
            );
          })}
        </div>
      </PanelSection>

      <Separator />

      <Collapsible open={pricesOpen} onOpenChange={setPricesOpen}>
        <div className="flex items-center justify-between gap-2">
          <CollapsibleTrigger asChild>
            <Button variant="ghost" size="sm" className="gap-2 px-2">
              <span className="text-sm font-semibold text-foreground">
                {prices.length > 0 ? `${t("model_prices")} (${prices.length})` : t("model_prices")}
              </span>
              <ChevronDown className={pricesOpen ? "size-4 rotate-180 transition-transform" : "size-4 transition-transform"} aria-hidden="true" />
            </Button>
          </CollapsibleTrigger>
          <Button
            variant="outline"
            size="xs"
            onClick={() => {
              setPricesOpen(true);
              setPrices((prev) => [...prev, { uid: nextUid(), model: "", input: "", cached: "", output: "" }]);
            }}
          >
            <Plus aria-hidden="true" />
            {t("add_price")}
          </Button>
        </div>
        <CollapsibleContent className="space-y-2.5 pt-2.5">
          {prices.map((p) => (
            <SurfaceCard key={p.uid} className="space-y-2.5">
              <div className="flex items-center gap-2">
                <Input
                  value={p.model}
                  placeholder={t("role_placeholder")}
                  aria-label={t("price_model")}
                  onChange={(e) => {
                    const val = e.target.value;
                    setPrices((prev) => prev.map((item) => (item.uid === p.uid ? { ...item, model: val } : item)));
                  }}
                />
                <IconButton
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("delete")}
                  onClick={() => setPrices((prev) => prev.filter((item) => item.uid !== p.uid))}
                >
                  <Trash2 className="text-muted-foreground hover:text-destructive" aria-hidden="true" />
                </IconButton>
              </div>
              <div className="grid grid-cols-3 gap-2">
                {(["input", "cached", "output"] as const).map((fieldKey) => (
                  <div key={fieldKey} className="space-y-1">
                    <span className="text-xs text-muted-foreground">{t(`price_${fieldKey}`)}</span>
                    <Input
                      type="number"
                      min={0}
                      step="0.01"
                      className="covel-tabular h-8 text-xs"
                      value={p[fieldKey]}
                      placeholder={fieldKey === "cached" ? "-" : "0"}
                      aria-label={t(`price_${fieldKey}`)}
                      onChange={(e) => {
                        const val = e.target.value;
                        setPrices((prev) => prev.map((item) => (item.uid === p.uid ? { ...item, [fieldKey]: val } : item)));
                      }}
                    />
                  </div>
                ))}
              </div>
            </SurfaceCard>
          ))}
        </CollapsibleContent>
      </Collapsible>

      {saveError ? <Alert variant="destructive">{saveError}</Alert> : null}
      {testState.status === "ok" ? <Alert variant="success">{testState.message}</Alert> : null}
      {testState.status === "error" ? <Alert variant="destructive">{testState.message}</Alert> : null}

      <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
        <form action={runTest}>
          <Button type="submit" variant="secondary" size="sm" loading={testing} disabled={saving}>
            <PlugZap aria-hidden="true" />
            {testing ? t("testing") : t("test_connection")}
          </Button>
        </form>
        <Button variant="primary" size="sm" loading={saving} disabled={testing} onClick={() => void handleSave()}>
          {t("save")}
        </Button>
      </div>
    </div>
  );
}
