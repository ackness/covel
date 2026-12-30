import { Check, Moon, PlugZap, RefreshCw, Sun } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { postApi } from "@/api/client.ts";
import { SecretInput } from "@/components/SecretInput.tsx";
import { SegmentedControl } from "@/components/SegmentedControl.tsx";
import { languageDisplayName } from "@/features/settings/GeneralTab.tsx";
import { Alert } from "@/components/ui/alert.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog.tsx";
import { Input } from "@/components/ui/input.tsx";
import { Select, SelectContent, SelectField, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select.tsx";
import type { DirectProviderType, ProviderType } from "../../../../web/messages.ts";
import { DEFAULT_PROVIDER_PRESET, emitModelsUpdated, findProviderPreset, isPresetUrlForOtherType, PROVIDER_PRESETS, type ProviderPreset } from "@/lib/model-presets.ts";
import { isBuiltinTheme } from "@/lib/theme-rescue.ts";
import { cn } from "@/lib/utils";
import { useApp } from "@/state/app.tsx";
import { useToast } from "@/state/toast.tsx";

const QUICK_PRESETS = PROVIDER_PRESETS.filter((p) => p.onboarding);
const CLOUD_PRESETS = PROVIDER_PRESETS.filter((p) => p.category === "cloud");
const LOCAL_PRESETS = PROVIDER_PRESETS.filter((p) => p.category === "local");
const DIRECT_TYPES: readonly [DirectProviderType, string][] = [
  ["openai-compatible", "provider_openai_compatible"],
  ["openai", "provider_openai"],
  ["anthropic", "provider_anthropic"],
  ["google", "provider_google"],
  ["vercel", "provider_vercel"],
];

type StepId = "lang" | "model" | "theme";

type OnboardingDraft = {
  presetId: string;
  name: string;
  type: ProviderType;
  url: string;
  apiKey: string;
  model: string;
  plugin?: string;
};

function resolveOnboardingModel(providerName: string, rawModel: string, keepExact = false): { model: string; fullRef: string } {
  const trimmed = rawModel.trim();
  const prefix = `${providerName}/`;
  const model = !keepExact && trimmed.startsWith(prefix) ? trimmed.slice(prefix.length) : trimmed;
  return { model, fullRef: model ? `${prefix}${model}` : "" };
}

/** Compact non-blocking 3-step setup wizard (Language -> optional Quick Model -> Theme Pack). */
export function OnboardingDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (next: boolean) => void }) {
  const { info, language, activeTheme, activeMode, dualMode, setLanguage, setTheme, setEffectiveMode, refreshStart, t } = useApp();
  const { toast } = useToast();
  const showModel = Boolean(info && !info.publicMode && info.canEditModels && !info.hasModel && !info.modelConfigError);
  const steps = useMemo<StepId[]>(() => (showModel ? ["lang", "model", "theme"] : ["lang", "theme"]), [showModel]);

  const [stepIndex, setStepIndex] = useState(0);
  const [draft, setDraft] = useState<OnboardingDraft>(() => ({
    presetId: DEFAULT_PROVIDER_PRESET.id,
    name: DEFAULT_PROVIDER_PRESET.name,
    type: DEFAULT_PROVIDER_PRESET.type,
    url: DEFAULT_PROVIDER_PRESET.url,
    apiKey: "",
    model: DEFAULT_PROVIDER_PRESET.model,
  }));
  const [busy, setBusy] = useState<"idle" | "test" | "save">("idle");
  const [status, setStatus] = useState<{ ok: boolean; text: string; key: string } | null>(null);
  const [discovered, setDiscovered] = useState<{ status: "idle" | "loading" | "ok" | "error"; models: string[]; truncated?: boolean; error?: string }>({ status: "idle", models: [] });
  const [pickedModel, setPickedModel] = useState<string | null>(null);
  const testReqRef = useRef(0);
  const discoverReqRef = useRef(0);
  const draftKey = JSON.stringify([draft.name.trim(), draft.type, draft.url.trim(), draft.apiKey, draft.model.trim(), draft.plugin ?? ""]);
  const resolved = resolveOnboardingModel(draft.name.trim() || "custom", draft.model, pickedModel !== null && pickedModel === draft.model.trim());
  const canDiscover = Boolean(
    draft.name.trim() &&
    draft.type !== "vercel" &&
    (draft.type !== "openai-compatible" || draft.url.trim()) &&
    (draft.type !== "plugin" || draft.plugin),
  );

  useEffect(() => {
    testReqRef.current += 1;
    discoverReqRef.current += 1;
    setStatus(null);
    setDiscovered({ status: "idle", models: [] });
    setBusy("idle");
    setDraft((d) => (d.apiKey ? { ...d, apiKey: "" } : d));
    if (open) setStepIndex(0);
    return () => {
      testReqRef.current += 1;
      discoverReqRef.current += 1;
    };
  }, [open]);
  if (!info) return null;

  const readyPlugins = (info.providerPlugins ?? []).filter((p) => p.ready);
  const idx = Math.min(stepIndex, steps.length - 1);
  const current = steps[idx]!;
  const isLast = idx === steps.length - 1;
  const builtin = info.themes.filter((item) => isBuiltinTheme(item.id));
  const themeChoices = builtin.length > 0 ? builtin : info.themes.slice(0, 5);
  const activePreset = draft.type === "plugin" ? undefined : (PROVIDER_PRESETS.find((p) => p.id === draft.presetId) ?? findProviderPreset(draft));
  const activePlugin = draft.plugin ? readyPlugins.find((p) => p.sourceId === draft.plugin) : undefined;
  const exampleModels = draft.type === "plugin" ? (activePlugin?.defaultModels ?? []) : (activePreset?.models ?? []);

  const updateDraft = (fn: (d: OnboardingDraft) => OnboardingDraft, clearDiscovered = true) => {
    if (busy === "save") return;
    testReqRef.current += 1;
    if (busy === "test") setBusy("idle");
    setStatus(null);
    if (clearDiscovered) {
      discoverReqRef.current += 1;
      setDiscovered({ status: "idle", models: [] });
    }
    setDraft(fn);
  };

  const selectPreset = (p: ProviderPreset) => {
    setPickedModel(null);
    updateDraft(() => ({ presetId: p.id, name: p.name, type: p.type, url: p.url, apiKey: "", model: p.model }));
  };

  const selectPlugin = (sourceId: string) => {
    const plugin = readyPlugins.find((p) => p.sourceId === sourceId);
    if (!plugin) return;
    setPickedModel(null);
    updateDraft(() => ({
      presetId: `plugin:${plugin.sourceId}`,
      name: plugin.providerId,
      type: "plugin",
      url: plugin.baseUrl,
      apiKey: "",
      model: plugin.defaultModels[0] ?? "",
      plugin: plugin.sourceId,
    }));
  };

  const visibleStatus = status && status.key === draftKey ? status : null;
  const finish = () => {
    testReqRef.current += 1;
    discoverReqRef.current += 1;
    setStatus(null);
    setDiscovered({ status: "idle", models: [] });
    setDraft((d) => (d.apiKey ? { ...d, apiKey: "" } : d));
    try { localStorage.setItem("onboardingDone", "1"); } catch {}
    onOpenChange(false);
  };

  const providerPayload = () => (
    draft.type === "plugin"
      ? { name: draft.name.trim(), type: "plugin" as const, ...(draft.plugin ? { plugin: draft.plugin } : {}) }
      : {
          name: draft.name.trim(),
          type: draft.type,
          ...(draft.url.trim() ? { url: draft.url.trim() } : {}),
          ...(draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}),
        }
  );

  const handleDiscover = async () => {
    if (!canDiscover || busy === "save") return;
    const reqId = ++discoverReqRef.current;
    setDiscovered({ status: "loading", models: [] });
    const res = await postApi<{ ok: true; models: string[]; truncated?: true } | { ok: false; error: string }>("/models/discover", {
      provider: draft.name.trim(),
      type: draft.type,
      ...(draft.type === "plugin"
        ? { ...(draft.plugin ? { plugin: draft.plugin } : {}) }
        : { url: draft.url.trim(), ...(draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}) }),
    });
    if (reqId !== discoverReqRef.current) return;
    if ("ok" in res && res.ok) {
      setDiscovered({ status: "ok", models: res.models, truncated: Boolean(res.truncated) });
      if (!draft.model.trim() && res.models[0]) {
        const first = res.models[0]!;
        setPickedModel(first);
        setDraft((d) => (d.model.trim() ? d : { ...d, model: first }));
      }
    } else {
      const msg = "error" in res ? (typeof res.error === "string" ? res.error : res.error.message || t(res.error.code)) : t("unavailable");
      setDiscovered({ status: "error", models: [], error: msg });
    }
  };

  const handleTest = async () => {
    if (!resolved.model || !draft.name.trim() || busy !== "idle") return;
    const reqId = ++testReqRef.current;
    const reqKey = draftKey;
    setBusy("test");
    setStatus(null);
    const { name: provider, ...rest } = providerPayload();
    const res = await postApi<{ ok: true } | { ok: false; error: string }>("/models/test", { provider, ...rest, model: resolved.model });
    if (reqId !== testReqRef.current) return;
    setBusy("idle");
    if ("ok" in res && res.ok) setStatus({ ok: true, text: t("test_ok"), key: reqKey });
    else setStatus({ ok: false, text: typeof res.error === "string" ? res.error : res.error.message || t(res.error.code), key: reqKey });
  };

  const handleSaveModel = async () => {
    if (!resolved.fullRef || !draft.name.trim() || busy !== "idle") return;
    const reqId = ++testReqRef.current;
    discoverReqRef.current += 1;
    setDiscovered((d) => (d.status === "loading" ? { status: "idle", models: [] } : d));
    const reqKey = draftKey;
    setBusy("save");
    setStatus(null);
    const res = await postApi<{ ok: true }>("/models", {
      providers: [providerPayload()],
      text: { default: resolved.fullRef },
    });
    if ("ok" in res && res.ok) {
      const refreshed = await refreshStart();
      await emitModelsUpdated(Boolean(refreshed?.hasModel ?? true));
      if (reqId !== testReqRef.current) return;
      setBusy("idle");
      setDraft((d) => ({ ...d, apiKey: "" }));
      toast({ title: t("saved"), variant: "success" });
      setStepIndex(steps.length - 1);
    } else {
      if (reqId !== testReqRef.current) return;
      setBusy("idle");
      setStatus({ ok: false, text: res.error.message || t(res.error.code), key: reqKey });
    }
  };

  const activeLang = info.languages.includes(language)
    ? language
    : (info.languages.find((c) => language.toLowerCase() === c.toLowerCase() || language.toLowerCase().startsWith(`${c.toLowerCase()}-`)) ?? info.languages[0] ?? "en");

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) finish(); }}>
      <DialogContent closeLabel={t("close")} data-slot="onboarding-wizard" className="w-[min(94vw,34rem)]">
        <DialogHeader>
          <DialogTitle>{t("onboarding_title")}</DialogTitle>
          <DialogDescription>{t("onboarding_step", { count: `${idx + 1} / ${steps.length}` })}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4 px-5 py-4">
          {current === "lang" ? (
            <div className="space-y-3" data-slot="onboarding-step-lang">
              <p className="text-sm text-muted-foreground">{t("onboarding_lang_desc")}</p>
              <SegmentedControl
                fullWidth
                aria-label={t("language")}
                value={activeLang}
                options={info.languages.map((lang) => ({ value: lang, label: languageDisplayName(lang) }))}
                onValueChange={setLanguage}
              />
            </div>
          ) : null}

          {current === "model" ? (
            <div className="space-y-3" data-slot="onboarding-step-model">
              <p className="text-sm text-muted-foreground">{t("onboarding_model_desc")}</p>
              <div className="flex flex-wrap items-center gap-1.5">
                {QUICK_PRESETS.map((p) => (
                  <Button key={p.id} size="xs" variant={draft.presetId === p.id ? "primary" : "outline"} disabled={busy === "save"} onClick={() => selectPreset(p)}>
                    {p.label}
                  </Button>
                ))}
                <Select
                  value={QUICK_PRESETS.some((p) => p.id === draft.presetId) ? "" : draft.presetId}
                  disabled={busy === "save"}
                  onValueChange={(val) => {
                    if (val === "__custom__") {
                      setPickedModel(null);
                      updateDraft(() => ({ presetId: "__custom__", name: "custom", type: "openai-compatible", url: "", apiKey: "", model: "" }));
                      return;
                    }
                    if (val.startsWith("plugin:")) {
                      selectPlugin(val.slice("plugin:".length));
                      return;
                    }
                    const hit = PROVIDER_PRESETS.find((p) => p.id === val);
                    if (hit) selectPreset(hit);
                  }}
                >
                  <SelectTrigger aria-label={t("provider_preset_more")} className="h-7 w-auto min-w-[7.5rem] px-2.5 text-xs">
                    <SelectValue placeholder={t("provider_preset_more")} />
                  </SelectTrigger>
                  <SelectContent>
                    {readyPlugins.length > 0 ? (
                      <SelectGroup>
                        <SelectLabel>{t("provider_preset_plugins")}</SelectLabel>
                        {readyPlugins.map((pl) => (
                          <SelectItem key={pl.sourceId} value={`plugin:${pl.sourceId}`} className="text-xs">
                            {pl.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    ) : null}
                    <SelectGroup>
                      <SelectLabel>{t("provider_preset_cloud")}</SelectLabel>
                      {CLOUD_PRESETS.map((p) => (
                        <SelectItem key={p.id} value={p.id} className="text-xs">{p.label}</SelectItem>
                      ))}
                    </SelectGroup>
                    <SelectGroup>
                      <SelectLabel>{t("provider_preset_local")}</SelectLabel>
                      {LOCAL_PRESETS.map((p) => (
                        <SelectItem key={p.id} value={p.id} className="text-xs">{p.label}</SelectItem>
                      ))}
                    </SelectGroup>
                    <SelectGroup>
                      <SelectItem value="__custom__" className="text-xs">{t("provider_preset_custom")}</SelectItem>
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-2">
                {draft.type !== "plugin" ? (
                  <>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <SelectField
                        aria-label={t("provider_type")}
                        disabled={busy === "save"}
                        value={draft.type}
                        options={DIRECT_TYPES.map(([val, labelKey]) => ({ value: val, label: t(labelKey) }))}
                        onValueChange={(next) => {
                          const nextType = next as DirectProviderType;
                          updateDraft((d) => {
                            if (d.type === nextType) return d;
                            const clearUrl = isPresetUrlForOtherType(d.url, nextType);
                            const presetMatches = PROVIDER_PRESETS.some((p) => p.id === d.presetId && p.type === nextType);
                            return {
                              ...d,
                              type: nextType,
                              apiKey: "",
                              ...(clearUrl ? { url: "" } : {}),
                              ...(!presetMatches ? { presetId: "__custom__" } : {}),
                            };
                          });
                        }}
                      />
                      <Input
                        disabled={busy === "save"}
                        value={draft.url}
                        onChange={(e) => updateDraft((d) => ({ ...d, url: e.target.value }))}
                        placeholder={t("provider_url_default")}
                        aria-label={t("provider_url")}
                      />
                    </div>
                    <SecretInput
                      disabled={busy === "save"}
                      value={draft.apiKey}
                      onChange={(e) => updateDraft((d) => ({ ...d, apiKey: e.target.value }))}
                      placeholder={activePreset?.local ? t("provider_local_key_hint") : t("public_key_placeholder")}
                      aria-label={t("api_key")}
                      showLabel={t("show_secret")}
                      hideLabel={t("hide_secret")}
                    />
                  </>
                ) : null}
                <Input
                  list={discovered.models.length > 0 ? "covel-onboarding-models" : undefined}
                  disabled={busy === "save"}
                  value={draft.model}
                  onChange={(e) => {
                    const next = e.target.value;
                    setPickedModel(discovered.models.includes(next.trim()) ? next.trim() : null);
                    updateDraft((d) => ({ ...d, model: next }), false);
                  }}
                  placeholder={activePreset?.model ?? t("public_model_placeholder")}
                  aria-label={t("role_default")}
                />
                {discovered.models.length > 0 ? (
                  <datalist id="covel-onboarding-models">
                    {discovered.models.map((id) => <option key={id} value={id} />)}
                  </datalist>
                ) : null}
                {exampleModels.length > 0 && discovered.status !== "ok" ? (
                  <div className="flex flex-wrap items-center gap-1">
                    <span className="text-[11px] text-muted-foreground">{`${t("model_examples")}:`}</span>
                    {exampleModels.map((id) => (
                      <Button
                        key={id}
                        type="button"
                        size="xs"
                        variant={resolved.model === id ? "primary" : "outline"}
                        disabled={busy === "save"}
                        onClick={() => { setPickedModel(null); updateDraft((d) => ({ ...d, model: id }), false); }}
                      >
                        {id}
                      </Button>
                    ))}
                  </div>
                ) : null}
              </div>

              {discovered.status === "ok" ? (
                <div className="space-y-1.5">
                  <p className="covel-tabular text-xs text-muted-foreground">
                    {t("models_found", { count: discovered.truncated ? `${discovered.models.length}+` : discovered.models.length })}
                  </p>
                  {discovered.models.length > 0 ? (
                    <div className="flex max-h-24 flex-wrap gap-1 overflow-y-auto">
                      {discovered.models.slice(0, 12).map((id) => (
                        <Button
                          key={id}
                          type="button"
                          size="xs"
                          variant={resolved.model === id ? "primary" : "outline"}
                          disabled={busy === "save"}
                          onClick={() => { setPickedModel(id); updateDraft((d) => ({ ...d, model: id }), false); }}
                        >
                          {id}
                        </Button>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}
              {discovered.status === "error" && discovered.error ? <p className="text-xs text-destructive">{discovered.error}</p> : null}
              {visibleStatus ? <Alert variant={visibleStatus.ok ? "success" : "destructive"}>{visibleStatus.text}</Alert> : null}
              <div className="flex flex-wrap items-center gap-2">
                <Button type="button" variant="outline" size="sm" loading={discovered.status === "loading"} disabled={!canDiscover || busy === "save"} onClick={() => void handleDiscover()}>
                  <RefreshCw aria-hidden="true" />
                  {t("fetch_models")}
                </Button>
                <Button variant="secondary" size="sm" loading={busy === "test"} disabled={busy !== "idle" || !resolved.model} onClick={() => void handleTest()}>
                  <PlugZap aria-hidden="true" />
                  {busy === "test" ? t("testing") : t("test_connection")}
                </Button>
                <Button variant="primary" size="sm" loading={busy === "save"} disabled={busy !== "idle" || !resolved.fullRef} onClick={() => void handleSaveModel()}>
                  {t("save")}
                </Button>
              </div>
            </div>
          ) : null}

          {current === "theme" ? (
            <div className="space-y-3" data-slot="onboarding-step-theme">
              <p className="text-sm text-muted-foreground">{t("onboarding_theme_desc")}</p>
              <div className="grid grid-cols-2 gap-2">
                {themeChoices.map((item) => {
                  const selected = activeTheme === item.id;
                  return (
                    <button key={item.id} type="button" aria-pressed={selected} onClick={() => setTheme(item.id)} className={cn("flex cursor-pointer items-center justify-between gap-2 rounded-md border px-3 py-2 text-start text-xs font-medium transition-colors hover:bg-accent/50", selected ? "border-primary bg-primary/10 text-foreground ring-1 ring-primary/30" : "border-border bg-card text-foreground")}>
                      <span className="truncate">{item.title}</span>
                      {selected ? <Check className="size-3.5 shrink-0 text-primary" aria-hidden="true" /> : null}
                    </button>
                  );
                })}
              </div>
              {dualMode ? (
                <div className="flex items-center justify-between gap-2 pt-1">
                  <span className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                    {activeMode === "dark" ? <Moon className="size-3.5" aria-hidden="true" /> : <Sun className="size-3.5" aria-hidden="true" />}
                    {activeMode === "dark" ? t("dark_mode") : t("light_mode")}
                  </span>
                  <SegmentedControl size="sm" aria-label={t("appearance")} value={activeMode} options={[{ value: "dark", label: t("dark_mode") }, { value: "light", label: t("light_mode") }]} onValueChange={(next) => setEffectiveMode(next as "dark" | "light")} />
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        <DialogFooter className="justify-between">
          <Button variant="ghost" size="sm" onClick={finish}>{t("onboarding_skip")}</Button>
          <div className="flex items-center gap-2">
            {idx > 0 ? <Button variant="outline" size="sm" onClick={() => setStepIndex(Math.max(0, idx - 1))}>{t("onboarding_back")}</Button> : null}
            <Button variant="primary" size="sm" onClick={isLast ? finish : () => setStepIndex((i) => Math.min(steps.length - 1, i + 1))}>
              {isLast ? t("onboarding_finish") : t("onboarding_next")}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
