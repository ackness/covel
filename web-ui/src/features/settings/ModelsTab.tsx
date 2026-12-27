import { ChevronDown, Plus, PlugZap, RefreshCw, Trash2 } from "lucide-react";
import { useActionState, useEffect, useMemo, useRef, useState } from "react";
import { postApi, type Start } from "@/api/client.ts";
import { ActionBar } from "@/components/ActionBar.tsx";
import { useConfirm } from "@/components/ConfirmDialog.tsx";
import { EmptyState, PanelSection, SettingRow, StatusBadge, SurfaceCard } from "@/components/patterns.tsx";
import { SecretInput } from "@/components/SecretInput.tsx";
import { Alert } from "@/components/ui/alert.tsx";
import { Button, IconButton } from "@/components/ui/button.tsx";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible.tsx";
import { Input } from "@/components/ui/input.tsx";
import { SelectField } from "@/components/ui/select.tsx";
import { Separator } from "@/components/ui/separator.tsx";
import type { ModelParamsView, ModelPriceView, ProviderType, PublicModelsView, ReasoningEffort } from "../../../../web/messages.ts";
import { emitModelsUpdated, PROVIDER_PRESETS } from "@/lib/model-presets.ts";
import { applyPublicModel, clearPublicModel, hasRawStoredPublicModel, readStoredPublicModel, subscribeStoredPublicModel } from "@/lib/public-model-store.ts";
import { useApp } from "@/state/app.tsx";
import { useToast } from "@/state/toast.tsx";
import type { DirtyGuard } from "./index.tsx";

const BUILTIN_TASKS: readonly [string, string, boolean][] = [
  ["default", "role_default", true],
  ["narrate", "role_narrate", false],
  ["judge", "role_judge", false],
  ["suggest", "role_suggest", false],
  ["author", "role_author", false],
  ["speech", "role_speech", false],
  ["transcribe", "role_transcribe", false],
  ["image", "role_image", false],
  ["decision", "task_decision", false],
];

const PROVIDER_TYPES: readonly [ProviderType, string, string][] = [
  ["openai-compatible", "provider_openai_compatible", "https://api.example.com/v1"],
  ["openai", "provider_openai", "https://api.openai.com/v1"],
  ["anthropic", "provider_anthropic", "https://api.anthropic.com/v1"],
  ["google", "provider_google", "https://generativelanguage.googleapis.com/v1beta"],
  ["vercel", "provider_vercel", "https://ai-gateway.vercel.sh/v4/ai"],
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

const encodeStop = (s: string) => s.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t");
const decodeStop = (s: string) => s.replace(/\\([\\nrt])/g, (_, c: string) => (c === "n" ? "\n" : c === "r" ? "\r" : c === "t" ? "\t" : "\\"));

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

function snapshotModels(
  providers: readonly DraftProvider[],
  tasks: readonly DraftTask[],
  removedTasks: readonly string[],
  prices: readonly DraftPrice[],
): string {
  return JSON.stringify({
    p: providers.map(({ name, type, url, apiKey }) => [name.trim(), type, url.trim(), apiKey]),
    t: tasks.map(({ key, model, params, stops }) => [key.trim(), model.trim(), params, stops.map((s) => s.value)]),
    r: removedTasks,
    c: prices.map(({ model, input, cached, output }) => [model.trim(), input.trim(), cached.trim(), output.trim()]),
  });
}

function PublicModelsPanel({
  pm,
  registerDirtyGuard,
}: {
  pm: PublicModelsView;
  registerDirtyGuard?: (guard: DirtyGuard | null) => void;
}) {
  const { refreshStart, clearModelLost, t } = useApp();
  const { toast } = useToast();
  const stored = readStoredPublicModel();
  const activeOrStored = pm.active ?? (stored ? { ...stored, hasKey: true } : undefined);

  const choices = activeOrStored && !pm.allowed.some((a) => a.url === activeOrStored.url)
    ? [...pm.allowed, { url: activeOrStored.url, type: activeOrStored.type }]
    : pm.allowed;
  const initial = activeOrStored ?? { type: choices[0]!.type, url: choices[0]!.url, model: "", hasKey: false };

  const [url, setUrl] = useState(initial.url);
  const [type, setType] = useState<ProviderType>(initial.type);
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

  const hasActive = Boolean(pm.active?.hasKey);
  const hasAnyKey = hasActive || hasRawStoredPublicModel();
  const sameActive = Boolean(hasActive && pm.active?.url === url && pm.active?.type === type);
  const sameStored = Boolean(stored && stored.url === url && stored.type === type);
  const hasKeyForSelected = sameActive || sameStored;

  const [testState, runTest, testing] = useActionState<TestState, FormData>(async () => {
    if (!model.trim()) return { status: "error", message: `${t("invalid_input")}: ${t("price_model")}` };
    const liveStored = readStoredPublicModel();
    const effectiveKey = apiKey.trim() || (liveStored && liveStored.url === url && liveStored.type === type ? liveStored.apiKey : "");
    const res = await postApi<{ ok: true } | { ok: false; error: string }>("/models/test", {
      type,
      url,
      model: model.trim(),
      ...(effectiveKey ? { apiKey: effectiveKey } : {}),
    });
    if ("ok" in res && res.ok) return { status: "ok", message: t("test_ok") };
    const msg = "error" in res ? (typeof res.error === "string" ? res.error : res.error.message) : t("unavailable");
    return { status: "error", message: msg };
  }, { status: "idle", message: "" });

  const isDirty = url !== baseline.url || type !== baseline.type || model.trim() !== baseline.model || apiKey !== "";

  useEffect(() => {
    if (!registerDirtyGuard) return;
    registerDirtyGuard(() => ({ dirty: isDirty, busy: busy || testing }));
    return () => registerDirtyGuard(null);
  }, [registerDirtyGuard, isDirty, busy, testing]);

  const finishPublic = async (res: Awaited<ReturnType<typeof applyPublicModel>>, cleared: boolean) => {
    if ("ok" in res && res.ok) {
      setApiKey("");
      setBaseline({ url, type, model: model.trim() });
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
    if (!model.trim() || (!apiKey.trim() && !hasKeyForSelected)) return setStatusError(t("invalid_input"));
    setBusy(true);
    setStatusError("");
    await finishPublic(
      await applyPublicModel({ type, url, model: model.trim(), ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}) }),
      false,
    );
  };
  const handleClear = async () => {
    setBusy(true);
    setStatusError("");
    await finishPublic(await clearPublicModel(), true);
  };

  return (
    <PanelSection
      title={t("models")}
      action={hasActive ? <StatusBadge tone="success">{t("current")}</StatusBadge> : undefined}
    >
      <Alert variant="info">{t("public_model_note")}</Alert>

      <SurfaceCard className="space-y-3">
        <div className="space-y-1.5">
          <label htmlFor="pub-model-url" className="text-xs font-medium text-foreground">{t("provider_url")}</label>
          <SelectField
            id="pub-model-url"
            aria-label={t("provider_url")}
            value={url}
            options={choices.map((entry) => ({ value: entry.url, label: entry.url }))}
            onValueChange={(next) => {
              setUrl(next);
              const match = choices.find((c) => c.url === next);
              if (match) setType(match.type);
            }}
          />
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <label htmlFor="pub-model-type" className="text-xs font-medium text-foreground">{t("provider_type")}</label>
            <SelectField
              id="pub-model-type"
              aria-label={t("provider_type")}
              value={type}
              options={PROVIDER_TYPES.map(([val, labelKey]) => ({ value: val, label: t(labelKey) }))}
              onValueChange={(next) => setType(next as ProviderType)}
            />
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
          <SecretInput
            id="pub-model-key"
            value={apiKey}
            placeholder={sameStored ? t("public_key_active_hint") : sameActive ? t("public_key_session_hint") : t("public_key_placeholder")}
            aria-label={t("api_key")}
            showLabel={t("show_secret")}
            hideLabel={t("hide_secret")}
            clearLabel={t("clear")}
            onClear={() => setApiKey("")}
            onChange={(e) => setApiKey(e.target.value)}
          />
        </div>
      </SurfaceCard>

      {statusError ? <Alert variant="destructive">{statusError}</Alert> : null}
      {testState.status === "ok" ? <Alert variant="success">{testState.message}</Alert> : null}
      {testState.status === "error" ? <Alert variant="destructive">{testState.message}</Alert> : null}

      <ActionBar
        dirty={isDirty}
        dirtyLabel={t("unsaved_changes")}
        end={
          <>
            <form action={runTest}>
              <Button type="submit" variant="secondary" size="sm" loading={testing} disabled={busy}>
                <PlugZap aria-hidden="true" />
                {testing ? t("testing") : t("test_connection")}
              </Button>
            </form>
            {hasAnyKey ? (
              <Button variant="destructive" size="sm" disabled={busy || testing} onClick={() => void handleClear()}>
                {t("public_model_clear")}
              </Button>
            ) : null}
            <Button variant="primary" size="sm" loading={busy} disabled={testing} onClick={() => void handleApply()}>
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
          <span>{count > 0 ? `${t("model_params")} (${count})` : t("model_params")}</span>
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
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [discovered, setDiscovered] = useState<Record<number, { status: "loading" | "ok" | "error"; models: string[]; truncated?: boolean; error?: string }>>({});
  const discoverSeqRef = useRef<Record<number, number>>({});

  const [testState, runTest, testing] = useActionState<TestState, FormData>(async (_prev, formData) => {
    const taskKey = String(formData.get("task") || "default");
    const kind = taskKey === "decision" ? "decision" : "text";
    const task = tasks.find((item) => item.key === taskKey);
    const target = (task?.model ?? "").trim();
    const slash = target.indexOf("/");
    const provName = slash > 0 ? target.slice(0, slash) : providers[0]?.name.trim() ?? "";
    const modelName = slash > 0 ? target.slice(slash + 1) : "";
    const draft = providers.find((p) => p.name.trim() === provName);
    const url = draft?.url.trim() ?? "";
    const taskLabel = task?.labelKey ? t(task.labelKey) : taskKey;
    if (!provName || !modelName || !draft || (draft.type === "openai-compatible" && !url)) {
      return { status: "error", message: `${t("invalid_input")} (${taskLabel})` };
    }
    const res = await postApi<{ ok: true } | { ok: false; error: string }>("/models/test", {
      provider: provName,
      type: draft.type,
      model: modelName,
      url,
      ...(kind === "decision" ? { kind: "decision" } : {}),
      ...(draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}),
    });
    if ("ok" in res && res.ok) return { status: "ok", message: t("test_ok") };
    const msg = "error" in res ? (typeof res.error === "string" ? res.error : res.error.message) : t("unavailable");
    return { status: "error", message: msg };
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
            action={
              info.publicMode && hasRawStoredPublicModel() ? (
                <Button
                  variant="destructive"
                  size="sm"
                  onClick={async () => {
                    const res = await clearPublicModel();
                    if ("ok" in res && res.ok) {
                      clearModelLost();
                      await refreshStart();
                      await emitModelsUpdated(false, true);
                      const localOk = res.localCleared !== false;
                      toast({ title: t(localOk ? "public_model_cleared" : "public_model_clear_local_failed"), variant: localOk ? "success" : "warning" });
                    } else {
                      toast({ title: res.error.message || t(res.error.code), variant: "destructive" });
                    }
                  }}
                >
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

  const applyProviderPreset = (preset: (typeof PROVIDER_PRESETS)[number]) => {
    if (providers.length === 1 && !providers[0]!.url.trim() && !providers[0]!.hasKey && !providers[0]!.apiKey.trim()) {
      clearDiscovered(providers[0]!.uid);
      setProviders([{ ...providers[0]!, uid: nextUid(), name: preset.name, type: preset.type, url: preset.url }]);
      return;
    }
    setProviders((prev) => {
      const existingNames = new Set(prev.map((item) => item.name.trim()));
      let name = preset.name;
      for (let i = 2; existingNames.has(name); i++) name = `${preset.name}-${i}`;
      return [...prev, { uid: nextUid(), name, type: preset.type, url: preset.url, apiKey: "", hasKey: false, keySource: "none" }];
    });
  };

  const removeProvider = async (p: DraftProvider) => {
    if (p.hasKey) {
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
    if (!provName || p.type === "vercel" || (p.type === "openai-compatible" && !p.url.trim())) return;
    const seq = (discoverSeqRef.current[p.uid] ?? 0) + 1;
    discoverSeqRef.current[p.uid] = seq;
    setDiscovered((prev) => ({ ...prev, [p.uid]: { status: "loading", models: [] } }));
    const res = await postApi<{ ok: true; models: string[]; truncated?: true } | { ok: false; error: string }>("/models/discover", {
      provider: provName,
      type: p.type,
      url: p.url.trim(),
      ...(p.apiKey.trim() ? { apiKey: p.apiKey.trim() } : {}),
    });
    if (discoverSeqRef.current[p.uid] !== seq) return;
    setDiscovered((prev) => {
      if (discoverSeqRef.current[p.uid] !== seq) return prev;
      if ("ok" in res && res.ok) return { ...prev, [p.uid]: { status: "ok", models: res.models, truncated: Boolean(res.truncated) } };
      const msg = "error" in res ? (typeof res.error === "string" ? res.error : res.error.message) : t("unavailable");
      return { ...prev, [p.uid]: { status: "error", models: [], error: msg } };
    });
  };

  const discoveredSuggestions = providers.flatMap((p) => {
    const provName = p.name.trim();
    const rec = discovered[p.uid];
    if (!provName || rec?.status !== "ok") return [];
    return rec.models.map((id) => `${provName}/${id}`);
  });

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
        <div className="flex flex-wrap items-center gap-1.5" data-slot="provider-presets">
          {PROVIDER_PRESETS.map((preset) => (
            <Button key={preset.name} variant="ghost" size="xs" onClick={() => applyProviderPreset(preset)}>
              <Plus aria-hidden="true" />
              {preset.label}
            </Button>
          ))}
        </div>

        <div className="space-y-3">
          {providers.map((p) => {
            const keyHint = p.keySource === "env" ? t("key_env_hint") : p.hasKey ? t("key_saved_hint") : t("key_none_hint");
            const rec = discovered[p.uid];
            const canDiscover = Boolean(p.name.trim() && p.type !== "vercel" && (p.type !== "openai-compatible" || p.url.trim()));
            return (
              <SurfaceCard key={p.uid} className="space-y-2.5">
                <div className="flex items-center gap-2">
                  <Input value={p.name} placeholder={t("provider_name")} aria-label={t("provider_name")} onChange={(e) => patchProvider(p.uid, { name: e.target.value })} />
                  {p.type !== "vercel" ? (
                    <Button variant="outline" size="xs" disabled={!canDiscover || saving} loading={rec?.status === "loading"} onClick={() => void fetchProviderModels(p)}>
                      <RefreshCw aria-hidden="true" />
                      {t("fetch_models")}
                    </Button>
                  ) : null}
                  <IconButton variant="ghost" size="icon-sm" aria-label={t("delete")} onClick={() => void removeProvider(p)}>
                    <Trash2 className="text-muted-foreground hover:text-destructive" aria-hidden="true" />
                  </IconButton>
                </div>
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <div className="space-y-1">
                    <span className="text-xs text-muted-foreground">{t("provider_type")}</span>
                    <SelectField
                      aria-label={t("provider_type")}
                      value={p.type}
                      options={PROVIDER_TYPES.map(([val, labelKey]) => ({ value: val, label: t(labelKey) }))}
                      onValueChange={(next) => patchProvider(p.uid, { type: next as ProviderType })}
                    />
                  </div>
                  <div className="space-y-1">
                    <span className="text-xs text-muted-foreground">{t("provider_url")}</span>
                    <Input type="url" value={p.url} placeholder={urlHint(p.type)} aria-label={t("provider_url")} onChange={(e) => patchProvider(p.uid, { url: e.target.value })} />
                  </div>
                </div>
                <SecretInput value={p.apiKey} placeholder={keyHint} aria-label={t("api_key")} showLabel={t("show_secret")} hideLabel={t("hide_secret")} clearLabel={t("clear")} onClear={() => patchProvider(p.uid, { apiKey: "" })} onChange={(e) => patchProvider(p.uid, { apiKey: e.target.value })} />
                {rec?.status === "ok" ? <p className="text-xs text-muted-foreground">{t("models_found", { count: rec.truncated ? `${rec.models.length}+` : rec.models.length })}</p> : null}
                {rec?.status === "error" && rec.error ? <p className="text-xs text-destructive">{rec.error}</p> : null}
              </SurfaceCard>
            );
          })}
        </div>
        {discoveredSuggestions.length > 0 ? (
          <datalist id="covel-discovered-models">
            {discoveredSuggestions.map((ref) => <option key={ref} value={ref} />)}
          </datalist>
        ) : null}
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
                : task.key === "transcribe"
                  ? t("role_transcribe_optional")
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
                      <div className="flex w-full items-center gap-1.5 sm:w-auto">
                        <Input list={discoveredSuggestions.length > 0 ? "covel-discovered-models" : undefined} className="w-full sm:w-56" value={task.model} placeholder={placeholder} aria-label={t(task.labelKey!)} onChange={(e) => { const val = e.target.value; updateTask((prev) => ({ ...prev, model: val })); }} />
                        {task.key === "decision" ? (
                          <form action={runTest}>
                            <input type="hidden" name="task" value="decision" />
                            <Button type="submit" variant="secondary" size="xs" data-slot="test-decision-btn" loading={testing} disabled={saving || !task.model.trim()}>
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
                    <Input list={discoveredSuggestions.length > 0 ? "covel-discovered-models" : undefined} value={task.model} placeholder={t("role_placeholder")} aria-label={t("price_model")} onChange={(e) => { const val = e.target.value; updateTask((prev) => ({ ...prev, model: val })); }} />
                  </div>
                )}

                {task.key !== "speech" && task.key !== "transcribe" && task.key !== "image" ? (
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
      {testState.status === "ok" ? <Alert variant="success">{testState.message}</Alert> : null}
      {testState.status === "error" ? <Alert variant="destructive">{testState.message}</Alert> : null}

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
