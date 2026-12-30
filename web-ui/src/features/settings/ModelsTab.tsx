import { ChevronDown, Plus, PlugZap, RefreshCw, Trash2 } from "lucide-react";
import { useActionState, useEffect, useMemo, useRef, useState } from "react";
import { localModelBase } from "../../../../web/shared/model-relay.ts";
import { fetchModelList, postApi, type ModelList, type Start } from "@/api/client.ts";
import { ActionBar } from "@/components/ActionBar.tsx";
import { useConfirm } from "@/components/ConfirmDialog.tsx";
import { EmptyState, PanelSection, SettingRow, StatusBadge, SurfaceCard } from "@/components/patterns.tsx";
import { ModelSuggestions, ProviderPlanNotice, ProviderPresetGroups } from "@/components/ProviderPresets.tsx";
import { SecretInput } from "@/components/SecretInput.tsx";
import { Alert } from "@/components/ui/alert.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button, IconButton } from "@/components/ui/button.tsx";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible.tsx";
import { Input } from "@/components/ui/input.tsx";
import { Select, SelectContent, SelectField, SelectTrigger, SelectValue } from "@/components/ui/select.tsx";
import { Switch } from "@/components/ui/switch.tsx";
import { Separator } from "@/components/ui/separator.tsx";
import type {
  DirectProviderType,
  ModelParamsView,
  ModelPriceView,
  ProviderCapability,
  ProviderPluginView,
  ProviderType,
  PublicModelsView,
  ReasoningEffort,
} from "../../../../web/messages.ts";
import {
  capabilitiesForProvider,
  DEFAULT_PROVIDER_PRESET,
  emitModelsUpdated,
  findProviderPreset,
  isPresetUrlForOtherType,
  presetModelsForCapability,
  DIRECT_PROVIDER_TYPES,
  PROVIDER_PRESETS,
  providerPlanFor,
  taskCapability,
  type ProviderPreset,
} from "@/lib/model-presets.ts";
import {
  applyPublicModel,
  clearPublicModel,
  clearPublicModelFeedback,
  hasRawStoredPublicModel,
  publicKeyFor,
  readStoredPublicModel,
  subscribeStoredPublicModel,
} from "@/lib/public-model-store.ts";
import { useApp } from "@/state/app.tsx";
import { useToast } from "@/state/toast.tsx";
import type { DirtyGuard } from "./index.tsx";
import { ProviderPluginsPanel } from "./ProviderPluginsPanel.tsx";

const TEXT_TASKS = new Map([
  ["default", "role_default"],
  ["narrate", "role_narrate"],
  ["judge", "role_judge"],
  ["suggest", "role_suggest"],
  ["compact", "role_compact"],
  ["author", "role_author"],
]);

const PROTOCOL_TASKS = new Map([
  ["decision", "task_decision"],
  ["image", "role_image"],
  ["speech", "role_speech"],
  ["transcribe", "role_transcribe"],
]);

const BUILTIN_TASKS = new Map([...TEXT_TASKS, ...PROTOCOL_TASKS]);

const FEATURED_PRESETS = PROVIDER_PRESETS.filter((p) => p.featured);
const EFFORTS: readonly ReasoningEffort[] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const EFFORT_EMPTY = "__covel_effort_unset__";
const ACCOUNT_AUTO = "__covel_account_auto__";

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

const encodeStop = (s: string) => s.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t");
const decodeStop = (s: string) => s.replace(/\\([\\nrt])/g, (_, c: string) => (c === "n" ? "\n" : c === "r" ? "\r" : c === "t" ? "\t" : "\\"));

function providerKeyHintKey(p: Pick<DraftProvider, "keySource" | "hasKey">, local?: boolean): string {
  if (p.keySource === "env") return "key_env_hint";
  if (p.hasKey) return "key_saved_hint";
  return local ? "provider_local_key_hint" : "key_none_hint";
}

type DraftProvider = {
  uid: number;
  name: string;
  type: ProviderType;
  url: string;
  apiKey: string;
  hasKey: boolean;
  keySource: "env" | "file" | "plugin" | "none";
  plugin?: string;
  account?: string;
};
type DraftParams = Record<string, string>;
type DraftStop = { uid: number; value: string };
type DraftTask = { uid: number; key: string; origKey?: string; labelKey?: string; model: string; params: DraftParams; stops: DraftStop[] };
type DraftPrice = { uid: number; model: string; input: string; cached: string; output: string };
type TestState = { status: "idle" | "ok" | "error"; task?: string; message: string };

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
    ...(p.plugin ? { plugin: p.plugin } : {}),
    ...(p.account ? { account: p.account } : {}),
  }));
  if (list.length === 0) {
    list.push({
      uid: nextUid(),
      name: DEFAULT_PROVIDER_PRESET.name,
      type: DEFAULT_PROVIDER_PRESET.type,
      url: DEFAULT_PROVIDER_PRESET.url,
      apiKey: "",
      hasKey: false,
      keySource: "none",
    });
  }
  return list;
}

function buildTasks(config: Start["modelConfig"]): DraftTask[] {
  const keys = new Set([...BUILTIN_TASKS.keys(), ...Object.keys(config.text), ...Object.keys(config.params ?? {})]);
  const freshEmpty = config.providers.length === 0 && Object.keys(config.text).length === 0;
  return Array.from(keys, (key) => {
    const labelKey = BUILTIN_TASKS.get(key);
    const params = config.params?.[key];
    return {
      uid: nextUid(),
      key,
      ...(labelKey ? { labelKey } : { origKey: key }),
      model: config.text[key] ?? (freshEmpty && key === "default" ? `${DEFAULT_PROVIDER_PRESET.name}/${DEFAULT_PROVIDER_PRESET.model}` : ""),
      params: toDraftParams(params),
      stops: (params?.stopSequences ?? []).map((v) => ({ uid: nextUid(), value: encodeStop(v) })),
    };
  });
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

function snapshotModels(
  providers: readonly DraftProvider[],
  tasks: readonly DraftTask[],
  removedTasks: readonly string[],
  prices: readonly DraftPrice[],
): string {
  return JSON.stringify({
    p: providers.map(({ name, type, url, apiKey, plugin, account }) => [name.trim(), type, url.trim(), apiKey, plugin ?? "", account ?? ""]),
    t: tasks.map(({ key, model, params, stops }) => [key.trim(), model.trim(), params, stops.map((s) => s.value)]),
    r: removedTasks,
    c: prices.map(({ model, input, cached, output }) => [model.trim(), input.trim(), cached.trim(), output.trim()]),
  });
}

function PublicModelsPanel({ pm, registerDirtyGuard }: {
  pm: PublicModelsView;
  registerDirtyGuard?: (guard: DirtyGuard | null) => void;
}) {
  const { refreshStart, clearModelLost, language, t } = useApp();
  const { toast } = useToast();
  const stored = readStoredPublicModel();
  const activeOrStored = pm.active ?? stored;

  const editable = pm.custom || pm.relay;
  const first = pm.allowed[0]!;
  const initial = activeOrStored ?? { ...first, model: findProviderPreset(first)?.model ?? "" };
  const options = pm.allowed.map((a) => ({ value: a.url, label: findProviderPreset(a)?.label ?? a.url }));
  const access = editable
    ? t(pm.custom ? "public_model_custom" : "public_model_restricted")
    : t("public_model_allowed", { names: new Intl.ListFormat(language).format(options.map((o) => o.label)) });
  if (editable) options.push({ value: "custom", label: t("provider_preset_custom") });
  else if (!options.some((o) => o.value === initial.url)) options.push({ value: initial.url, label: initial.url });

  const [url, setUrl] = useState(initial.url);
  const [type, setType] = useState<DirectProviderType>(initial.type);
  const [model, setModel] = useState(initial.model);
  const [apiKey, setApiKey] = useState("");
  const [baseline, setBaseline] = useState({ url: initial.url, type: initial.type, model: initial.model });
  const [busy, setBusy] = useState(false);
  const [statusError, setStatusError] = useState("");
  const [, bumpStore] = useState(0);
  useEffect(() => {
    const ac = new AbortController();
    subscribeStoredPublicModel(() => bumpStore((n) => n + 1), ac.signal);
    return () => ac.abort();
  }, []);

  const [planAuthorized, setPlanAuthorized] = useState(false);
  const requiresAuthorization = providerPlanFor(url)?.requiresAuthorization;
  const pendingAuthorization = requiresAuthorization && !planAuthorized;
  const matchedPreset = findProviderPreset({ type, url });
  const exampleModels = matchedPreset?.models ?? [];
  const local = pm.relay && localModelBase(url.trim());
  const canClear = pm.active || hasRawStoredPublicModel();
  const sameActive = Boolean(pm.active?.hasKey && pm.active.url === url && pm.active?.type === type);
  const sameStored = Boolean(stored?.apiKey && stored.url === url && stored.type === type);
  const [probe, setProbe] = useState<"test" | "discover">();
  const [list, setList] = useState<ModelList>();
  const testing = probe !== undefined;
  const [connected, setConnected] = useState(false);
  const resetFeedback = () => { setConnected(false); setStatusError(""); };
  const changeKey = (key: string) => {
    setList(undefined);
    setApiKey(key);
  };
  const changeEndpoint = (next: string, protocol = type) => {
    resetFeedback();
    setPlanAuthorized(false);
    changeKey("");
    setType(protocol);
    setUrl(next);
  };
  const runProbe = async (action: "test" | "discover") => {
    resetFeedback();
    if (!url.trim() || (action === "test" && !model.trim())) return setStatusError(t("invalid_input"));
    const key = apiKey.trim() || publicKeyFor(url.trim(), type);
    const target = { type, url: url.trim(), ...(planAuthorized ? { planAuthorized } : {}), ...(key ? { apiKey: key } : {}) };
    const relay = local ? { type, url: target.url, apiKey: key } : undefined;
    setProbe(action);
    if (action === "discover") {
      setList(undefined);
      const res = await fetchModelList(target, relay);
      if (res.ok) setList(res);
      else setStatusError(typeof res.error === "string" ? res.error : res.error.message);
    } else {
      const res = await postApi<{ ok: true } | { ok: false; error: string }>("/models/test", { ...target, model: model.trim() }, undefined, relay);
      if (res.ok) setConnected(true);
      else setStatusError(typeof res.error === "string" ? res.error : res.error.message);
    }
    setProbe(undefined);
  };

  const isDirty = url !== baseline.url || type !== baseline.type || model.trim() !== baseline.model || apiKey !== "";

  useEffect(() => {
    if (!registerDirtyGuard) return;
    registerDirtyGuard(() => ({ dirty: isDirty, busy: busy || testing }));
    return () => registerDirtyGuard(null);
  }, [registerDirtyGuard, isDirty, busy, testing]);

  const finishPublic = async (res: Awaited<ReturnType<typeof applyPublicModel>>, cleared: boolean) => {
    if ("ok" in res && res.ok) {
      setApiKey("");
      const savedUrl = res.publicModels.active?.url ?? url;
      setUrl(savedUrl);
      setBaseline({ url: savedUrl, type, model: model.trim() });
      if (cleared) clearModelLost();
      const refreshed = await refreshStart();
      if (!cleared && refreshed?.hasModel) clearModelLost();
      setBusy(false);
      await emitModelsUpdated(Boolean(refreshed?.hasModel ?? (cleared ? false : res.hasModel)), cleared);
      const key = cleared
        ? (res.localCleared === false ? "public_model_clear_local_failed" : "public_model_cleared")
        : (res.persisted ? "public_model_active" : res.staleLeft ? "public_model_stale_local" : "public_model_session_only");
      const warn = cleared ? res.localCleared === false : !res.persisted;
      toast({ title: t(key), variant: warn ? "warning" : "success" });
    } else {
      setBusy(false);
      setStatusError(res.error.message || t(res.error.code));
    }
  };

  const handleApply = async () => {
    if (!url.trim() || !model.trim() || (!local && !apiKey.trim() && !sameActive && !sameStored)) return setStatusError(t("invalid_input"));
    setBusy(true);
    setStatusError("");
    await finishPublic(await applyPublicModel({ type, url, model, apiKey, planAuthorized }), false);
  };
  const handleClear = async () => {
    setBusy(true);
    resetFeedback();
    setPlanAuthorized(false);
    setList(undefined);
    await finishPublic(await clearPublicModel(), true);
  };

  return (
    <PanelSection
      title={t("models")}
      action={pm.active ? <StatusBadge tone="success">{t("current")}</StatusBadge> : undefined}
    >
      <Alert variant="info" title={t("public_model_limits")} className="wrap-anywhere">
        <p>{access} {t(pm.relay ? "public_model_relay_on" : "public_model_relay_off")}</p>
        <p>{t("public_model_private")}</p>
        <p>{local ? t("public_relay_note", { names: location.origin }) : t("public_model_note")}</p>
      </Alert>

      <SurfaceCard className="space-y-3">
        <fieldset className="min-w-0 space-y-3" disabled={testing || busy} onChange={resetFeedback}>
          <div className="space-y-1.5">
            <label htmlFor="pub-model-preset" className="text-xs font-medium text-foreground">{t(editable ? "providers" : "provider_url")}</label>
            <SelectField
              id="pub-model-preset"
              value={options.some((o) => o.value === url) ? url : "custom"}
              options={options}
              onValueChange={(next) => {
                const entry = pm.allowed.find((c) => c.url === next) ?? (initial.url === next ? initial : undefined);
                changeEndpoint(entry?.url ?? "", entry?.type ?? "openai-compatible");
                setModel(entry ? findProviderPreset(entry)?.model ?? "" : "");
              }}
            />
          </div>
          {editable ? (
            <div className="space-y-1.5">
              <label htmlFor="pub-model-url" className="text-xs font-medium text-foreground">{t("provider_url")}</label>
              <Input id="pub-model-url" type="url" value={url} placeholder="https://api.example.com/v1"
                onChange={(event) => changeEndpoint(event.target.value)} />
              {!local && <p className="text-xs text-muted-foreground">{t(pm.custom ? "public_custom_note" : "public_relay_only")}</p>}
            </div>
          ) : <p className="wrap-anywhere font-mono text-xs text-muted-foreground">{url}</p>}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label htmlFor="pub-model-type" className="text-xs font-medium text-foreground">{t("provider_type")}</label>
              <SelectField
                id="pub-model-type"
                value={type}
                options={DIRECT_PROVIDER_TYPES.map(([value, key]) => ({
                  value, label: t(value === "openai" || value === "openai-compatible" ? key + "_protocol" : key),
                }))}
                onValueChange={(next) => changeEndpoint(url, next as DirectProviderType)}
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="pub-model-id" className="text-xs font-medium text-foreground">{t("price_model")}</label>
              <Input
                id="pub-model-id"
                value={model}
                placeholder={matchedPreset?.model ?? t("public_model_placeholder")}
                aria-label={t("price_model")}
                onChange={(e) => setModel(e.target.value)}
              />
            </div>
          </div>

          <ProviderPlanNotice url={url} />
          {requiresAuthorization && (
            <SettingRow label={t("provider_plan_authorized")} htmlFor="pub-plan-consent" compact
              control={<Switch id="pub-plan-consent" checked={planAuthorized} onCheckedChange={(checked) => { setPlanAuthorized(checked); setList(undefined); }} />} />
          )}
          <div className="space-y-1.5">
            <label htmlFor="pub-model-key" className="text-xs font-medium text-foreground">{t("api_key")}</label>
            <SecretInput
              id="pub-model-key"
              value={apiKey}
              placeholder={sameStored ? t("public_key_active_hint") : sameActive ? t("public_key_session_hint") : t(local ? "provider_local_key_hint" : "public_key_placeholder")}
              aria-label={t("api_key")}
              showLabel={t("show_secret")}
              hideLabel={t("hide_secret")}
              clearLabel={t("clear")}
              onClear={() => { resetFeedback(); changeKey(""); }}
              onChange={(e) => changeKey(e.target.value)}
            />
          </div>
          <Button size="xs" variant="outline" loading={probe === "discover"} disabled={!url.trim() || pendingAuthorization}
            onClick={() => void runProbe("discover")}>
            <RefreshCw aria-hidden="true" />
            {t("fetch_models")}
          </Button>
          <ModelSuggestions key={list ? "live" : "preset"} examples={exampleModels} list={list} selected={model.trim()}
            onPick={(id) => { resetFeedback(); setModel(id); }} />
        </fieldset>
      </SurfaceCard>

      {statusError ? <Alert variant="destructive">{statusError}</Alert> : null}
      {connected ? <Alert variant="success">{t("test_ok")}</Alert> : null}

      <ActionBar
        sticky
        dirty={isDirty}
        dirtyLabel={t("unsaved_changes")}
        end={
          <>
            <Button onClick={() => void runProbe("test")} variant="secondary" size="sm" loading={probe === "test"} disabled={busy || testing || pendingAuthorization}>
              <PlugZap aria-hidden="true" />
              {probe === "test" ? t("testing") : t("test_connection")}
            </Button>
            {canClear ? (
              <Button variant="destructive" size="sm" disabled={busy || testing} onClick={() => void handleClear()}>
                {t(pm.active && !pm.active.hasKey ? "public_model_remove" : "public_model_clear")}
              </Button>
            ) : null}
            <Button variant="primary" size="sm" loading={busy} disabled={testing || pendingAuthorization} onClick={() => void handleApply()}>
              {t("public_model_apply")}
            </Button>
          </>
        }
      />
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
          <span className="covel-tabular">{count > 0 ? `${t("model_params")} (${count})` : t("model_params")}</span>
          <ChevronDown className={open ? "size-3.5 rotate-180 transition-transform" : "size-3.5 transition-transform"} aria-hidden="true" />
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent className="space-y-3 pt-2">
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <div className="space-y-1">
            <span className="text-xs text-muted-foreground">{t("reasoning_effort")}</span>
            <SelectField
              aria-label={t("reasoning_effort")}
              className="h-8 text-xs"
              value={currentEffort}
              options={effortChoices.map(([val, label]) => ({ value: val, label }))}
              onValueChange={(val) => onChange((prev) => ({ ...prev, params: { ...prev.params, reasoningEffort: val === EFFORT_EMPTY ? "" : val } }))}
            />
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

export function ModelsTab({ registerDirtyGuard }: { registerDirtyGuard?: (guard: DirtyGuard | null) => void }) {
  const { info, refreshStart, clearModelLost, t } = useApp();
  const { confirm } = useConfirm();
  const { toast } = useToast();

  const [initialState] = useState(() => {
    const p = info ? buildProviders(info.modelConfig) : [];
    const tk = info ? buildTasks(info.modelConfig) : [];
    const pr = info ? buildPrices(info.modelConfig) : [];
    return { providers: p, tasks: tk, prices: pr, snap: snapshotModels(p, tk, [], pr) };
  });
  const [providers, setProviders] = useState<DraftProvider[]>(initialState.providers);
  const [tasks, setTasks] = useState<DraftTask[]>(initialState.tasks);
  const [removedTasks, setRemovedTasks] = useState<string[]>([]);
  const [prices, setPrices] = useState<DraftPrice[]>(initialState.prices);
  const [baselineSnap, setBaselineSnap] = useState<string>(initialState.snap);
  const [pricesOpen, setPricesOpen] = useState(false);
  const [presetSelectValue, setPresetSelectValue] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [discovered, setDiscovered] = useState<Record<number, { status: "loading" | "ok" | "error"; models: string[]; truncated?: boolean; error?: string }>>({});
  const discoverSeqRef = useRef<Record<number, number>>({});

  const providerPlugins = info?.providerPlugins ?? [];
  const pluginBySource = useMemo(() => new Map(providerPlugins.map((p) => [p.sourceId, p])), [providerPlugins]);

  const [testState, runTest, testing] = useActionState<TestState, FormData>(async (_prev, formData) => {
    const taskKey = String(formData.get("task") || "default");
    const kind = taskCapability(taskKey);
    const task = tasks.find((item) => item.key === taskKey);
    const target = (task?.model ?? "").trim();
    const slash = target.indexOf("/");
    const provName = slash > 0 ? target.slice(0, slash) : providers[0]?.name.trim() ?? "";
    const modelName = slash > 0 ? target.slice(slash + 1) : "";
    const draft = providers.find((p) => p.name.trim() === provName);
    const url = draft?.url.trim() ?? "";
    const taskLabel = task?.labelKey ? t(task.labelKey) : taskKey;
    if (!provName || !modelName || !draft || (draft.type === "openai-compatible" && !url) || (draft.type === "plugin" && !draft.plugin)) {
      return { status: "error", task: taskKey, message: `${t("invalid_input")} (${taskLabel})` };
    }
    const res = await postApi<{ ok: true } | { ok: false; error: string }>("/models/test", {
      provider: provName,
      type: draft.type,
      model: modelName,
      ...(draft.type === "plugin"
        ? { ...(draft.plugin ? { plugin: draft.plugin } : {}), ...(draft.account ? { account: draft.account } : {}) }
        : { url, ...(draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}) }),
      ...(kind !== "text" ? { kind } : {}),
    });
    if ("ok" in res && res.ok) return { status: "ok", task: taskKey, message: t("test_ok") };
    const msg = "error" in res ? (typeof res.error === "string" ? res.error : res.error.message) : t("unavailable");
    return { status: "error", task: taskKey, message: msg };
  }, { status: "idle", message: "" });

  const isDirty = useMemo(
    () => Boolean(info?.canEditModels) && snapshotModels(providers, tasks, removedTasks, prices) !== baselineSnap,
    [info?.canEditModels, providers, tasks, removedTasks, prices, baselineSnap],
  );

  useEffect(() => {
    if (!registerDirtyGuard || !info?.canEditModels) return;
    registerDirtyGuard(() => ({ dirty: isDirty, busy: saving || testing }));
    return () => registerDirtyGuard(null);
  }, [registerDirtyGuard, info?.canEditModels, isDirty, saving, testing]);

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
      return <PublicModelsPanel pm={info.publicModels} registerDirtyGuard={registerDirtyGuard} />;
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
          <EmptyState
            title={t("no_model_demo")}
            description={info.publicMode ? t("public_model_demo_only") : undefined}
            action={
              info.publicMode && hasRawStoredPublicModel() ? (
                <Button variant="destructive" size="sm" onClick={() => void clearPublicModelFeedback({ clearModelLost, refreshStart, toast, t })}>
                  {t("public_model_clear")}
                </Button>
              ) : undefined
            }
          />
        )}
      </PanelSection>
    );
  }

  const urlHint = (type: ProviderType) => {
    const [, , hint] = DIRECT_PROVIDER_TYPES.find(([id]) => id === type) ?? DIRECT_PROVIDER_TYPES[0]!;
    return type === "openai-compatible" ? hint : `${t("provider_url_default")} (${hint})`;
  };

  const providerCapabilitiesOf = (p: DraftProvider): readonly ProviderCapability[] =>
    capabilitiesForProvider(p.type, p.plugin ? pluginBySource.get(p.plugin)?.capabilities : undefined);

  const handleSave = async () => {
    setSaveError("");
    const cleanProviders = providers
      .filter((p) => p.name.trim() || p.url.trim() || p.plugin)
      .map((p) => (
        p.type === "plugin"
          ? { name: p.name.trim(), type: "plugin" as const, ...(p.plugin ? { plugin: p.plugin } : {}), ...(p.account ? { account: p.account } : {}) }
          : {
              name: p.name.trim(),
              type: p.type,
              ...(p.url.trim() ? { url: p.url.trim() } : {}),
              ...(p.apiKey.trim() ? { apiKey: p.apiKey.trim() } : {}),
            }
      ));
    const text: Record<string, string> = {};
    const params: Record<string, ModelParamsView> = {};
    const seenKeys = new Set<string>();
    for (const k of removedTasks) {
      text[k] = "";
      params[k] = {};
    }
    for (const task of tasks) {
      const key = task.key.trim();
      const label = task.labelKey ? t(task.labelKey) : key || t("task_name");
      const parsed = parseDraftParams(task.params, task.stops);
      if (!parsed) return setSaveError(`${t("invalid_input")} (${label})`);
      const hasData = Boolean(task.model.trim()) || Object.keys(parsed).length > 0;
      if (!key) {
        if (hasData) return setSaveError(`${t("invalid_input")} (${t("task_name")})`);
        if (task.origKey) {
          text[task.origKey] = "";
          params[task.origKey] = {};
        }
        continue;
      }
      if (seenKeys.has(key)) return setSaveError(`${t("invalid_input")} (${key})`);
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
        return setSaveError(`${t("invalid_input")} (${model || t("model_prices")})`);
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
      const nextP = buildProviders(res.modelConfig);
      const nextT = buildTasks(res.modelConfig);
      const nextC = buildPrices(res.modelConfig);
      setRemovedTasks([]);
      discoverSeqRef.current = {};
      setDiscovered({});
      setProviders(nextP);
      setTasks(nextT);
      setPrices(nextC);
      setBaselineSnap(snapshotModels(nextP, nextT, [], nextC));
      const refreshed = await refreshStart();
      setSaving(false);
      await emitModelsUpdated(Boolean(refreshed?.hasModel));
      toast({ title: t("saved"), variant: "success" });
    } else {
      setSaving(false);
      setSaveError(res.error.message || t(res.error.code));
    }
  };

  const clearDiscovered = (uid: number) => {
    discoverSeqRef.current[uid] = (discoverSeqRef.current[uid] ?? 0) + 1;
    setDiscovered((prev) => { if (!(uid in prev)) return prev; const next = { ...prev }; delete next[uid]; return next; });
  };

  const canReplaceSingleDefault = () => {
    if (providers.length !== 1) return false;
    const only = providers[0]!;
    if (only.hasKey || only.apiKey.trim()) return false;
    const blank = !only.name.trim() && !only.url.trim() && !only.plugin;
    const untouchedDefault = only.name === DEFAULT_PROVIDER_PRESET.name && only.type === DEFAULT_PROVIDER_PRESET.type && only.url === DEFAULT_PROVIDER_PRESET.url && info.modelConfig.providers.length === 0;
    return blank || untouchedDefault;
  };

  const syncUntouchedDefaultTask = (nextRef: string) => {
    setTasks((prev) => prev.map((tk) => {
      if (tk.key !== "default") return tk;
      const cur = tk.model.trim();
      const isInitialDefault = cur === "" || cur === `${DEFAULT_PROVIDER_PRESET.name}/${DEFAULT_PROVIDER_PRESET.model}`;
      return isInitialDefault ? { ...tk, model: nextRef } : tk;
    }));
  };

  const pickUniqueProviderName = (base: string, existing: readonly DraftProvider[]) => {
    const names = new Set(existing.map((item) => item.name.trim()));
    let name = base;
    for (let i = 2; names.has(name); i++) name = `${base}-${i}`;
    return name;
  };

  const applyProviderPreset = (preset: ProviderPreset) => {
    if (canReplaceSingleDefault()) {
      clearDiscovered(providers[0]!.uid);
      setProviders([{ ...providers[0]!, uid: nextUid(), name: preset.name, type: preset.type, url: preset.url, plugin: undefined, account: undefined }]);
      syncUntouchedDefaultTask(`${preset.name}/${preset.model}`);
      return;
    }
    const name = pickUniqueProviderName(preset.name, providers);
    setProviders((prev) => [...prev, { uid: nextUid(), name, type: preset.type, url: preset.url, apiKey: "", hasKey: false, keySource: "none" }]);
  };

  const applyPluginProvider = (plugin: ProviderPluginView) => {
    const firstModel = plugin.defaultModels[0];
    const replace = canReplaceSingleDefault();
    const name = replace ? plugin.providerId : pickUniqueProviderName(plugin.providerId, providers);
    const next: DraftProvider = {
      uid: nextUid(), name, type: "plugin", url: plugin.baseUrl,
      apiKey: "", hasKey: plugin.ready, keySource: "plugin", plugin: plugin.sourceId,
    };
    if (replace) {
      clearDiscovered(providers[0]!.uid);
      setProviders([next]);
      if (firstModel) syncUntouchedDefaultTask(`${plugin.providerId}/${firstModel}`);
      return;
    }
    setProviders((prev) => [...prev, next]);
  };

  const removeProvider = async (p: DraftProvider) => {
    if (p.hasKey && p.keySource !== "plugin") {
      const ok = await confirm({
        title: `${t("delete")}: ${p.name || t("providers")}`,
        description: t("key_saved_hint"),
        confirmLabel: t("delete"),
        cancelLabel: t("cancel"),
        variant: "destructive",
      });
      if (!ok) return;
    }
    setProviders((prev) => prev.filter((item) => item.uid !== p.uid));
    clearDiscovered(p.uid);
  };

  const patchProvider = (uid: number, patch: Partial<DraftProvider>) => {
    setProviders((prev) => prev.map((item) => (item.uid === uid ? { ...item, ...patch } : item)));
    clearDiscovered(uid);
  };
  const patchPrice = (uid: number, patch: Partial<DraftPrice>) =>
    setPrices((prev) => prev.map((item) => (item.uid === uid ? { ...item, ...patch } : item)));

  const fetchProviderModels = async (p: DraftProvider) => {
    const provName = p.name.trim();
    if (!provName || (p.type === "openai-compatible" && !p.url.trim()) || (p.type === "plugin" && !p.plugin)) return;
    const seq = (discoverSeqRef.current[p.uid] ?? 0) + 1;
    discoverSeqRef.current[p.uid] = seq;
    setDiscovered((prev) => ({ ...prev, [p.uid]: { status: "loading", models: [] } }));
    const res = await fetchModelList({
      provider: provName,
      type: p.type,
      ...(p.type === "plugin"
        ? { ...(p.plugin ? { plugin: p.plugin } : {}), ...(p.account ? { account: p.account } : {}) }
        : { url: p.url.trim(), ...(p.apiKey.trim() ? { apiKey: p.apiKey.trim() } : {}) }),
    });
    if (discoverSeqRef.current[p.uid] !== seq) return;
    setDiscovered((prev) => {
      if (discoverSeqRef.current[p.uid] !== seq) return prev;
      if ("ok" in res && res.ok) return { ...prev, [p.uid]: { status: "ok", models: res.models, truncated: Boolean(res.truncated) } };
      const msg = "error" in res ? (typeof res.error === "string" ? res.error : res.error.message) : t("unavailable");
      return { ...prev, [p.uid]: { status: "error", models: [], error: msg } };
    });
  };

  const suggestionsForCapability = (cap: ProviderCapability): string[] => {
    const out = new Set<string>();
    for (const p of providers) {
      const provName = p.name.trim();
      if (!provName) continue;
      if (!providerCapabilitiesOf(p).includes(cap)) continue;
      const rec = discovered[p.uid];
      if (rec?.status === "ok" && cap === "text") {
        for (const id of rec.models) out.add(`${provName}/${id}`);
      }
      if (p.type === "plugin" && p.plugin) {
        for (const id of pluginBySource.get(p.plugin)?.defaultModels ?? []) out.add(`${provName}/${id}`);
      } else {
        const preset = findProviderPreset(p);
        for (const id of presetModelsForCapability(preset, cap)) out.add(`${provName}/${id}`);
      }
      if (rec?.status === "ok" && cap !== "text") {
        for (const id of rec.models) out.add(`${provName}/${id}`);
      }
    }
    return [...out];
  };

  const textSuggestions = suggestionsForCapability("text");
  const protocolSuggestions: Record<Exclude<ProviderCapability, "text">, string[]> = {
    decision: suggestionsForCapability("decision"),
    image: suggestionsForCapability("image"),
    speech: suggestionsForCapability("speech"),
    transcribe: suggestionsForCapability("transcribe"),
  };

  const judgeModel = tasks.find((task) => task.key === "judge")?.model.trim();
  const textTasks = tasks.filter((task) => !PROTOCOL_TASKS.has(task.key));
  const protocolTasks = tasks.filter((task) => PROTOCOL_TASKS.has(task.key));
  const defaultTaskModel = tasks.find((task) => task.key === "default")?.model.trim() ?? "";

  const unsupportedCapabilityWarning = (task: DraftTask): string | null => {
    const cap = taskCapability(task.key);
    if (cap === "text") return null;
    const raw = task.model.trim();
    const slash = raw.indexOf("/");
    if (slash <= 0) return null;
    const prov = providers.find((p) => p.name.trim() === raw.slice(0, slash));
    if (!prov) return null;
    return providerCapabilitiesOf(prov).includes(cap) ? null : t("task_capability_unsupported", { names: t(`cap_${cap}`) });
  };

  const renderTaskCard = (task: DraftTask) => {
    const cap = taskCapability(task.key);
    const isDecision = task.key === "decision";
    const isMedia = cap === "speech" || cap === "transcribe" || cap === "image";
    const isProtocol = PROTOCOL_TASKS.has(task.key);
    const suggestions = cap === "text" ? textSuggestions : protocolSuggestions[cap];
    const listName = cap === "text" ? "covel-discovered-models" : `covel-models-${cap}`;
    const listId = suggestions.length > 0 ? listName : undefined;
    const curatedPicks = cap === "text" ? [] : protocolSuggestions[cap].slice(0, 4);
    const placeholder = isProtocol
      ? t(`role_${task.key}_optional`)
      : t(task.key === "default" ? "role_placeholder" : "role_optional");
    const capWarning = unsupportedCapabilityWarning(task);
    const updateTask = (updater: (prev: DraftTask) => DraftTask) =>
      setTasks((prev) => prev.map((item) => (item.uid === task.uid ? updater(item) : item)));

    return (
      <SurfaceCard key={task.uid} className="space-y-2 py-2.5">
        {task.labelKey ? (
          <SettingRow
            label={t(task.labelKey)}
            className="py-0.5"
            control={
              <div className="flex w-full items-center gap-1.5 sm:w-auto">
                <Input
                  list={listId}
                  className="w-full sm:w-60"
                  value={task.model}
                  placeholder={placeholder}
                  aria-label={t(task.labelKey)}
                  onChange={(e) => { const val = e.target.value; updateTask((prev) => ({ ...prev, model: val })); }}
                />
                {isProtocol ? (
                  <form action={runTest}>
                    <input type="hidden" name="task" value={task.key} />
                    <Button
                      type="submit"
                      variant="secondary"
                      size="xs"
                      data-slot={isDecision ? "test-decision-btn" : undefined}
                      loading={testing}
                      disabled={saving || !task.model.trim() || Boolean(capWarning)}
                    >
                      <PlugZap aria-hidden="true" />
                      {t("test_connection")}
                    </Button>
                  </form>
                ) : null}
              </div>
            }
          />
        ) : (
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <Input value={task.key} placeholder={t("task_name")} aria-label={t("task_name")} onChange={(e) => { const val = e.target.value; updateTask((prev) => ({ ...prev, key: val })); }} />
              <IconButton variant="ghost" size="icon-sm" aria-label={t("delete")} onClick={() => { if (task.origKey) setRemovedTasks((prev) => [...prev, task.origKey!]); setTasks((prev) => prev.filter((item) => item.uid !== task.uid)); }}>
                <Trash2 className="text-muted-foreground hover:text-destructive" aria-hidden="true" />
              </IconButton>
            </div>
            <Input list={listId} value={task.model} placeholder={t("role_placeholder")} aria-label={t("price_model")} onChange={(e) => { const val = e.target.value; updateTask((prev) => ({ ...prev, model: val })); }} />
          </div>
        )}

        {curatedPicks.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1">
            <span className="text-[11px] text-muted-foreground">{`${t("model_examples")}:`}</span>
            {curatedPicks.map((ref) => (
              <Button key={ref} type="button" size="xs" variant={task.model.trim() === ref ? "primary" : "ghost"} onClick={() => updateTask((prev) => ({ ...prev, model: ref }))}>
                {ref}
              </Button>
            ))}
          </div>
        ) : null}

        {capWarning ? <p className="text-xs text-destructive">{capWarning}</p> : null}

        {task.labelKey && task.key === "suggest" && !task.model.trim() && judgeModel ? (
          <Button size="xs" variant="link" disabled={saving} onClick={() => updateTask((prev) => ({ ...prev, model: judgeModel }))}>
            {t("copy_judge_model")}
          </Button>
        ) : null}
        {!isMedia && <TaskParamsSection task={task} onChange={updateTask} />}
      </SurfaceCard>
    );
  };

  const directTypeOptions = DIRECT_PROVIDER_TYPES.map(([val, labelKey]): readonly [ProviderType, string] => [val, labelKey]);
  const pluginTypeOptions: readonly (readonly [ProviderType, string])[] = [...directTypeOptions, ["plugin", "provider_plugin"]];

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

      {providerPlugins.length > 0 ? (
        <>
          <ProviderPluginsPanel plugins={providerPlugins} onUsePlugin={applyPluginProvider} />
          <Separator />
        </>
      ) : null}

      <PanelSection
        title={t("providers")}
        action={
          <div className="flex items-center gap-1.5">
            <Select
              value={presetSelectValue}
              onValueChange={(id) => {
                setPresetSelectValue("");
                const hit = PROVIDER_PRESETS.find((item) => item.id === id);
                if (hit) applyProviderPreset(hit);
              }}
            >
              <SelectTrigger aria-label={t("provider_preset_more")} className="h-7 w-auto min-w-[7.5rem] px-2.5 text-xs">
                <SelectValue placeholder={t("provider_preset_more")} />
              </SelectTrigger>
              <SelectContent><ProviderPresetGroups /></SelectContent>
            </Select>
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
          </div>
        }
      >
        <div className="flex flex-wrap items-center gap-1.5" data-slot="provider-presets">
          {FEATURED_PRESETS.map((preset) => (
            <Button key={preset.id} variant="ghost" size="xs" onClick={() => applyProviderPreset(preset)}>
              <Plus aria-hidden="true" />
              {preset.label}
            </Button>
          ))}
        </div>

        <div className="space-y-3">
          {providers.map((p) => {
            const preset = findProviderPreset(p);
            const pluginInfo = p.plugin ? pluginBySource.get(p.plugin) : undefined;
            const caps = providerCapabilitiesOf(p);
            const keyHint = t(providerKeyHintKey(p, preset?.local));
            const rec = discovered[p.uid];
            const canDiscover = Boolean(
              p.name.trim() &&
              (p.type !== "openai-compatible" || p.url.trim()) &&
              (p.type !== "plugin" || p.plugin),
            );
            const prefix = p.name.trim() + "/";
            const examples = p.type === "plugin" ? pluginInfo?.defaultModels : preset?.models;

            return (
              <SurfaceCard key={p.uid} className="space-y-2.5">
                <div className="flex items-center gap-2">
                  <Input value={p.name} placeholder={t("provider_name")} aria-label={t("provider_name")} onChange={(e) => patchProvider(p.uid, { name: e.target.value })} />
                  <Button variant="outline" size="xs" disabled={!canDiscover || saving} loading={rec?.status === "loading"} onClick={() => void fetchProviderModels(p)}>
                    <RefreshCw aria-hidden="true" />
                    {t("fetch_models")}
                  </Button>
                  <IconButton variant="ghost" size="icon-sm" aria-label={t("delete")} onClick={() => void removeProvider(p)}>
                    <Trash2 className="text-muted-foreground hover:text-destructive" aria-hidden="true" />
                  </IconButton>
                </div>

                <div className="flex flex-wrap items-center gap-1">
                  {caps.map((cap) => (
                    <Badge key={cap} variant="secondary" className="text-[11px] font-normal">
                      {t(`cap_${cap}`)}
                    </Badge>
                  ))}
                </div>

                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <div className="space-y-1">
                    <span className="text-xs text-muted-foreground">{t("provider_type")}</span>
                    <SelectField
                      aria-label={t("provider_type")}
                      value={p.type}
                      options={(providerPlugins.length > 0 || p.type === "plugin" ? pluginTypeOptions : directTypeOptions).map(([val, labelKey]) => ({ value: val, label: t(labelKey) }))}
                      onValueChange={(next) => {
                        const nextType = next as ProviderType;
                        if (nextType === p.type) return;
                        if (nextType === "plugin") {
                          const first = providerPlugins[0];
                          const target = (p.plugin ? pluginBySource.get(p.plugin) : undefined) ?? first;
                          patchProvider(p.uid, {
                            type: "plugin",
                            plugin: target?.sourceId,
                            account: undefined,
                            url: target?.baseUrl ?? "",
                            apiKey: "",
                            hasKey: Boolean(target?.ready),
                            keySource: "plugin",
                          });
                        } else {
                          const clearUrl = p.type === "plugin" || isPresetUrlForOtherType(p.url, nextType);
                          patchProvider(p.uid, {
                            type: nextType,
                            plugin: undefined,
                            account: undefined,
                            apiKey: "",
                            hasKey: false,
                            keySource: "none",
                            ...(clearUrl ? { url: "" } : {}),
                          });
                        }
                      }}
                    />
                  </div>
                  {p.type === "plugin" ? (
                    <div className="space-y-1">
                      <span className="text-xs text-muted-foreground">{t("provider_plugin_source")}</span>
                      <SelectField
                        aria-label={t("provider_plugin_source")}
                        value={p.plugin ?? ""}
                        options={[
                          ...providerPlugins.map((pl) => ({ value: pl.sourceId, label: pl.label })),
                          ...(p.plugin && !pluginInfo ? [{ value: p.plugin, label: `${p.plugin} (${t("unavailable")})` }] : []),
                        ]}
                        onValueChange={(next) => {
                          const hit = pluginBySource.get(next);
                          patchProvider(p.uid, { plugin: next, account: undefined, url: hit?.baseUrl ?? "", hasKey: Boolean(hit?.ready), keySource: "plugin" });
                        }}
                      />
                    </div>
                  ) : (
                    <div className="space-y-1">
                      <span className="text-xs text-muted-foreground">{t("provider_url")}</span>
                      <Input type="url" value={p.url} placeholder={urlHint(p.type)} aria-label={t("provider_url")} onChange={(e) => patchProvider(p.uid, { url: e.target.value, apiKey: "", hasKey: false, keySource: "none" })} />
                    </div>
                  )}
                </div>

                {p.type !== "plugin" && <ProviderPlanNotice url={p.url} />}
                {p.type === "plugin" ? (
                  pluginInfo && (pluginInfo.accounts.length > 0 || p.account) ? (
                    <div className="space-y-1">
                      <span className="text-xs text-muted-foreground">{t("provider_plugin_account")}</span>
                      <SelectField
                        aria-label={t("provider_plugin_account")}
                        value={p.account ?? ACCOUNT_AUTO}
                        options={[
                          { value: ACCOUNT_AUTO, label: t("provider_plugin_account_auto") },
                          ...pluginInfo.accounts.map((acc) => ({ value: acc.id, label: acc.email || acc.label })),
                          ...(p.account && !pluginInfo.accounts.some((acc) => acc.id === p.account) ? [{ value: p.account, label: `${p.account} (${t("unavailable")})` }] : []),
                        ]}
                        onValueChange={(next) => patchProvider(p.uid, { account: next === ACCOUNT_AUTO ? undefined : next })}
                      />
                    </div>
                  ) : (
                    <p className="text-xs text-muted-foreground">{t("provider_plugins_sign_in_needed")}</p>
                  )
                ) : (
                  <SecretInput
                    value={p.apiKey}
                    placeholder={keyHint}
                    aria-label={t("api_key")}
                    showLabel={t("show_secret")}
                    hideLabel={t("hide_secret")}
                    clearLabel={t("clear")}
                    onClear={() => patchProvider(p.uid, { apiKey: "" })}
                    onChange={(e) => patchProvider(p.uid, { apiKey: e.target.value })}
                  />
                )}

                {p.name.trim() && <ModelSuggestions key={rec?.status} examples={examples ?? []}
                  list={rec?.status === "ok" ? rec : undefined} disabled={saving}
                  selected={defaultTaskModel.startsWith(prefix) ? defaultTaskModel.slice(prefix.length) : ""}
                  onPick={(id) => setTasks((prev) => prev.map((tk) => tk.key === "default" ? { ...tk, model: prefix + id } : tk))} />}
                {rec?.status === "error" && rec.error ? <p className="text-xs text-destructive">{rec.error}</p> : null}
              </SurfaceCard>
            );
          })}
        </div>
        {textSuggestions.length > 0 ? (
          <datalist id="covel-discovered-models">
            {textSuggestions.map((ref) => <option key={ref} value={ref} />)}
          </datalist>
        ) : null}
        {(["decision", "image", "speech", "transcribe"] as const).map((cap) => (
          protocolSuggestions[cap].length > 0 ? (
            <datalist key={cap} id={`covel-models-${cap}`}>
              {protocolSuggestions[cap].map((ref) => <option key={ref} value={ref} />)}
            </datalist>
          ) : null
        ))}
      </PanelSection>

      <Separator />

      <PanelSection
        title={t("task_models")}
        description={t("task_models_hint")}
        action={
          <Button
            variant="outline"
            size="xs"
            onClick={() =>
              setTasks((prev) => [...prev, { uid: nextUid(), key: "", model: "", params: {}, stops: [] }])
            }
          >
            <Plus aria-hidden="true" />
            {t("add_task")}
          </Button>
        }
      >
        <div className="space-y-4">
          <div className="space-y-2">
            <h4 className="text-xs font-medium text-muted-foreground">{t("task_group_text")}</h4>
            <div className="space-y-2.5">{textTasks.map(renderTaskCard)}</div>
          </div>

          <div className="space-y-2">
            <div className="space-y-0.5">
              <h4 className="text-xs font-medium text-muted-foreground">{t("task_group_protocols")}</h4>
              <p className="text-xs text-muted-foreground/80">{t("task_protocols_hint")}</p>
            </div>
            <div className="space-y-2.5">{protocolTasks.map(renderTaskCard)}</div>
          </div>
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
                <Input value={p.model} placeholder={t("role_placeholder")} aria-label={t("price_model")} onChange={(e) => patchPrice(p.uid, { model: e.target.value })} />
                <IconButton variant="ghost" size="icon-sm" aria-label={t("delete")} onClick={() => setPrices((prev) => prev.filter((item) => item.uid !== p.uid))}>
                  <Trash2 className="text-muted-foreground hover:text-destructive" aria-hidden="true" />
                </IconButton>
              </div>
              <div className="grid grid-cols-3 gap-2">
                {(["input", "cached", "output"] as const).map((fieldKey) => (
                  <div key={fieldKey} className="space-y-1">
                    <span className="text-xs text-muted-foreground">{t(`price_${fieldKey}`)}</span>
                    <Input type="number" min={0} step="0.01" className="covel-tabular h-8 text-xs" value={p[fieldKey]} placeholder={fieldKey === "cached" ? "-" : "0"} aria-label={t(`price_${fieldKey}`)} onChange={(e) => patchPrice(p.uid, { [fieldKey]: e.target.value })} />
                  </div>
                ))}
              </div>
            </SurfaceCard>
          ))}
        </CollapsibleContent>
      </Collapsible>

      {saveError ? <Alert variant="destructive">{saveError}</Alert> : null}
      {testState.status === "ok" ? (
        <Alert
          variant="success"
          title={testState.task && testState.task !== "default" ? t(BUILTIN_TASKS.get(testState.task) ?? testState.task) : undefined}
        >
          {testState.message}
        </Alert>
      ) : null}
      {testState.status === "error" ? (
        <Alert
          variant="destructive"
          title={testState.task && testState.task !== "default" ? t(BUILTIN_TASKS.get(testState.task) ?? testState.task) : undefined}
        >
          {testState.message}
        </Alert>
      ) : null}

      <ActionBar
        dirty={isDirty}
        dirtyLabel={t("unsaved_changes")}
        className="pt-1"
        end={
          <>
            <form action={runTest}>
              <Button type="submit" variant="secondary" size="sm" loading={testing} disabled={saving}>
                <PlugZap aria-hidden="true" />
                {testing ? t("testing") : t("test_connection")}
              </Button>
            </form>
            <Button variant="primary" size="sm" loading={saving} disabled={testing} onClick={() => void handleSave()}>
              {t("save")}
            </Button>
          </>
        }
      />
    </div>
  );
}
