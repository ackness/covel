import { Check, Moon, PlugZap, Sun } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { postApi } from "@/api/client.ts";
import { SecretInput } from "@/components/SecretInput.tsx";
import { SegmentedControl } from "@/components/SegmentedControl.tsx";
import { languageDisplayName } from "@/features/settings/GeneralTab.tsx";
import { Alert } from "@/components/ui/alert.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog.tsx";
import { Input } from "@/components/ui/input.tsx";
import { isBuiltinTheme } from "@/lib/theme-rescue.ts";
import { cn } from "@/lib/utils";
import { useApp } from "@/state/app.tsx";
import { useToast } from "@/state/toast.tsx";
import type { ProviderType } from "../../../../web/messages.ts";

const PRESETS: readonly { label: string; name: string; type: ProviderType; url: string; model: string }[] = [
  { label: "OpenAI", name: "openai", type: "openai", url: "", model: "gpt-4o-mini" },
  { label: "Anthropic", name: "anthropic", type: "anthropic", url: "", model: "claude-sonnet-4-5" },
  { label: "Google", name: "google", type: "google", url: "", model: "gemini-2.5-flash" },
  { label: "OpenRouter", name: "openrouter", type: "openai-compatible", url: "https://openrouter.ai/api/v1", model: "openai/gpt-4o-mini" },
  { label: "Ollama", name: "ollama", type: "openai-compatible", url: "http://127.0.0.1:11434/v1", model: "llama3.2" },
];

type StepId = "lang" | "model" | "theme";

function resolveOnboardingModel(providerName: string, rawModel: string): { model: string; fullRef: string } {
  const trimmed = rawModel.trim();
  const prefix = `${providerName}/`;
  const model = trimmed.startsWith(prefix) ? trimmed.slice(prefix.length) : trimmed;
  return { model, fullRef: model ? `${prefix}${model}` : "" };
}

/** Compact non-blocking 3-step setup wizard (Language -> optional Quick Model -> Theme Pack). */
export function OnboardingDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (next: boolean) => void }) {
  const { info, language, activeTheme, activeMode, dualMode, setLanguage, setTheme, setEffectiveMode, refreshStart, t } = useApp();
  const { toast } = useToast();
  const showModel = Boolean(info && !info.publicMode && info.canEditModels && !info.hasModel && !info.modelConfigError);
  const steps = useMemo<StepId[]>(() => (showModel ? ["lang", "model", "theme"] : ["lang", "theme"]), [showModel]);

  const [stepIndex, setStepIndex] = useState(0);
  const [draft, setDraft] = useState(() => ({ name: PRESETS[0]!.name, type: PRESETS[0]!.type, url: PRESETS[0]!.url, apiKey: "", model: PRESETS[0]!.model }));
  const [busy, setBusy] = useState<"idle" | "test" | "save">("idle");
  const [status, setStatus] = useState<{ ok: boolean; text: string; key: string } | null>(null);
  const testReqRef = useRef(0);
  const draftKey = JSON.stringify([draft.name, draft.type, draft.url.trim(), draft.apiKey, draft.model.trim()]);
  const resolved = resolveOnboardingModel(draft.name, draft.model);

  useEffect(() => {
    testReqRef.current += 1;
    setStatus(null);
    setBusy("idle");
    setDraft((d) => (d.apiKey ? { ...d, apiKey: "" } : d));
    if (open) setStepIndex(0);
  }, [open]);
  if (!info) return null;

  const idx = Math.min(stepIndex, steps.length - 1);
  const current = steps[idx]!;
  const isLast = idx === steps.length - 1;
  const builtin = info.themes.filter((item) => isBuiltinTheme(item.id));
  const themeChoices = builtin.length > 0 ? builtin : info.themes.slice(0, 5);
  const updateDraft = (fn: (d: typeof draft) => typeof draft) => {
    if (busy === "save") return;
    testReqRef.current += 1;
    if (busy === "test") setBusy("idle");
    setStatus(null);
    setDraft(fn);
  };
  const visibleStatus = status && status.key === draftKey ? status : null;
  const finish = () => {
    testReqRef.current += 1;
    setStatus(null);
    setDraft((d) => (d.apiKey ? { ...d, apiKey: "" } : d));
    try { localStorage.setItem("onboardingDone", "1"); } catch {}
    onOpenChange(false);
  };

  const providerPayload = () => ({
    name: draft.name,
    type: draft.type,
    ...(draft.url.trim() ? { url: draft.url.trim() } : {}),
    ...(draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}),
  });

  const handleTest = async () => {
    if (!resolved.model || busy !== "idle") return;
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
    if (!resolved.fullRef || busy !== "idle") return;
    const reqId = ++testReqRef.current;
    const reqKey = draftKey;
    setBusy("save");
    setStatus(null);
    const res = await postApi<{ ok: true }>("/models", {
      providers: [providerPayload()],
      text: { default: resolved.fullRef },
    });
    if (reqId !== testReqRef.current) return;
    setBusy("idle");
    if ("ok" in res && res.ok) {
      setDraft((d) => ({ ...d, apiKey: "" }));
      const refreshed = await refreshStart();
      await new Promise<void>((r) => setTimeout(r, 0));
      dispatchEvent(new CustomEvent("covel:models", { detail: { hasModel: Boolean(refreshed?.hasModel ?? true) } }));
      toast({ title: t("saved"), variant: "success" });
      setStepIndex(steps.length - 1);
    } else {
      setStatus({ ok: false, text: res.error.message || t(res.error.code), key: reqKey });
    }
  };

  const activeLang = info.languages.includes(language)
    ? language
    : (info.languages.find((c) => language.toLowerCase() === c.toLowerCase() || language.toLowerCase().startsWith(`${c.toLowerCase()}-`)) ?? info.languages[0] ?? "en");

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) finish(); }}>
      <DialogContent closeLabel={t("close")} data-slot="onboarding-wizard" className="w-[min(94vw,32rem)]">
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
              <div className="flex flex-wrap gap-1.5">
                {PRESETS.map((p) => (
                  <Button key={p.name} size="xs" variant={draft.name === p.name ? "primary" : "outline"} disabled={busy === "save"} onClick={() => updateDraft(() => ({ name: p.name, type: p.type, url: p.url, apiKey: "", model: p.model }))}>
                    {p.label}
                  </Button>
                ))}
              </div>
              <div className="space-y-2">
                <Input disabled={busy === "save"} value={draft.url} onChange={(e) => updateDraft((d) => ({ ...d, url: e.target.value }))} placeholder={t("provider_url_default")} aria-label={t("provider_url")} />
                <SecretInput disabled={busy === "save"} value={draft.apiKey} onChange={(e) => updateDraft((d) => ({ ...d, apiKey: e.target.value }))} placeholder={t("public_key_placeholder")} aria-label={t("api_key")} showLabel={t("show_secret")} hideLabel={t("hide_secret")} />
                <Input disabled={busy === "save"} value={draft.model} onChange={(e) => updateDraft((d) => ({ ...d, model: e.target.value }))} placeholder={t("public_model_placeholder")} aria-label={t("role_default")} />
              </div>
              {visibleStatus ? <Alert variant={visibleStatus.ok ? "success" : "destructive"}>{visibleStatus.text}</Alert> : null}
              <div className="flex flex-wrap items-center gap-2">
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
