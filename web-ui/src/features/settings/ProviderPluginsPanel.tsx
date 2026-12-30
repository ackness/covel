import { Check, Copy, ExternalLink, KeyRound, Plus, RefreshCw, Trash2, Upload } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { postApi, withLanguage } from "@/api/client.ts";
import { PanelSection, StatusBadge, SurfaceCard } from "@/components/patterns.tsx";
import { Alert } from "@/components/ui/alert.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button, IconButton } from "@/components/ui/button.tsx";
import { Input } from "@/components/ui/input.tsx";
import { Textarea } from "@/components/ui/textarea.tsx";
import type { ProviderAccountView, ProviderPluginView, ProviderUsageView } from "../../../../web/messages.ts";
import { useApp } from "@/state/app.tsx";
import { useToast } from "@/state/toast.tsx";

type ActiveAuthFlow =
  | { pluginId: string; methodId: string; kind: "oauth"; runId: string; authorizeUrl: string; loopbackActive: boolean; note?: string }
  | { pluginId: string; methodId: string; kind: "device"; runId: string; verifyUrl: string; userCode: string; intervalSec: number }
  | { pluginId: string; methodId: string; kind: "import"; placeholder?: string };

const ACCOUNT_TONE: Record<ProviderAccountView["status"], "success" | "warning" | "danger"> = {
  ready: "success",
  expiring: "warning",
  needs_reauth: "danger",
};

function isSameAuthFlow(cur: ActiveAuthFlow | null, active: ActiveAuthFlow): boolean {
  if (cur === active) return true;
  return Boolean(cur && "runId" in active && "runId" in cur && cur.runId === active.runId);
}

function safeAuthHref(raw: string): string | undefined {
  try {
    const parsed = new URL(raw);
    const isLoopback = parsed.protocol === "http:" && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]");
    return parsed.protocol === "https:" || isLoopback ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

/** Generic authentication and multi-account manager for trusted host provider plugins. */
export function ProviderPluginsPanel({
  plugins,
  onUsePlugin,
}: {
  plugins: readonly ProviderPluginView[];
  onUsePlugin: (plugin: ProviderPluginView) => void;
}) {
  const { language, refreshStart, t } = useApp();
  const { toast } = useToast();
  const [flow, setFlow] = useState<ActiveAuthFlow | null>(null);
  const [textInput, setTextInput] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [flowError, setFlowError] = useState<{ pluginId: string; message: string } | null>(null);
  const [usages, setUsages] = useState<Record<string, ProviderUsageView>>({});
  const pollRef = useRef<number | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const flowRef = useRef<ActiveAuthFlow | null>(null);
  flowRef.current = flow;

  const stopPolling = () => {
    if (pollRef.current !== null) {
      window.clearTimeout(pollRef.current);
      pollRef.current = null;
    }
  };

  useEffect(() => () => stopPolling(), []);

  useEffect(() => {
    stopPolling();
    if (!flow) return;
    if (flow.kind === "import" || (flow.kind === "oauth" && !flow.loopbackActive)) return;
    let cancelled = false;
    let delayMs = flow.kind === "device" ? Math.max(2000, flow.intervalSec * 1000) : 1500;

    const tick = async () => {
      if (cancelled) return;
      const res = await postApi<
        | { status: "pending"; slowDown?: boolean }
        | { status: "authorized"; account: ProviderAccountView }
        | { status: "failed"; message: string }
      >(withLanguage(`/provider-plugins/${encodeURIComponent(flow.pluginId)}/auth/poll`, language), {
        method: flow.methodId,
        runId: flow.runId,
      });
      if (cancelled) return;
      if ("error" in res || res.status === "failed") {
        setFlowError({ pluginId: flow.pluginId, message: "error" in res ? (res.error.message || t(res.error.code)) : res.message });
        setFlow((prev) => {
          if (!prev || prev.kind === "import" || prev.runId !== flow.runId) return prev;
          return prev.kind === "oauth" ? { ...prev, loopbackActive: false } : null;
        });
        return;
      }
      if (res.status === "authorized") {
        setFlow(null);
        setTextInput("");
        setFlowError(null);
        await refreshStart();
        toast({ title: t("saved"), variant: "success" });
        return;
      }
      if (res.slowDown) delayMs = Math.min(delayMs + 3000, 15_000);
      pollRef.current = window.setTimeout(() => { void tick(); }, delayMs);
    };
    pollRef.current = window.setTimeout(() => { void tick(); }, delayMs);
    return () => {
      cancelled = true;
      stopPolling();
    };
  }, [flow, language, refreshStart, t, toast]);

  if (plugins.length === 0) return null;

  const startAuth = async (plugin: ProviderPluginView, method: ProviderPluginView["authMethods"][number]) => {
    if (busy) return;
    setFlow(null);
    setFlowError(null);
    setTextInput("");
    if (method.kind === "import") {
      setFlow({ pluginId: plugin.pluginId, methodId: method.id, kind: "import", placeholder: method.inputPlaceholder });
      return;
    }
    setBusy(`${plugin.pluginId}:${method.id}`);
    const res = await postApi<
      | { kind: "oauth"; runId: string; authorizeUrl: string; loopbackActive: boolean; note?: string }
      | { kind: "device"; runId: string; verifyUrl: string; userCode: string; intervalSec: number }
      | { kind: "import" }
    >(withLanguage(`/provider-plugins/${encodeURIComponent(plugin.pluginId)}/auth/start`, language), { method: method.id });
    setBusy(null);
    if ("error" in res) {
      setFlowError({ pluginId: plugin.pluginId, message: res.error.message || t(res.error.code) });
      return;
    }
    if (res.kind === "oauth") {
      setFlow({ pluginId: plugin.pluginId, methodId: method.id, kind: "oauth", runId: res.runId, authorizeUrl: res.authorizeUrl, loopbackActive: res.loopbackActive, note: res.note });
    } else if (res.kind === "device") {
      setFlow({ pluginId: plugin.pluginId, methodId: method.id, kind: "device", runId: res.runId, verifyUrl: res.verifyUrl, userCode: res.userCode, intervalSec: res.intervalSec });
    } else {
      setFlow({ pluginId: plugin.pluginId, methodId: method.id, kind: "import", placeholder: method.inputPlaceholder });
    }
  };

  const completeFlow = async () => {
    const active = flowRef.current;
    if (!active || !textInput.trim() || busy) return;
    setBusy("complete");
    setFlowError(null);
    const input: Record<string, string> = active.kind === "oauth"
      ? { callbackUrl: textInput.trim() }
      : { rawJson: textInput.trim() };
    const payload: Record<string, string | Record<string, string>> = active.kind === "oauth"
      ? { method: active.methodId, runId: active.runId, input }
      : { method: active.methodId, input };
    const res = await postApi<{ ok: true }>(
      withLanguage(`/provider-plugins/${encodeURIComponent(active.pluginId)}/auth/complete`, language),
      payload,
    );
    setBusy(null);
    // Ignore stale manual completion if auto-polling already finished or user switched flows.
    if (!isSameAuthFlow(flowRef.current, active)) return;
    if ("error" in res) {
      setFlowError({ pluginId: active.pluginId, message: res.error.message || t(res.error.code) });
      return;
    }
    setFlow(null);
    setFlowError(null);
    setTextInput("");
    await refreshStart();
    toast({ title: t("saved"), variant: "success" });
  };

  const runAccountAction = async (pluginId: string, accountId: string, action: "set_default" | "refresh" | "remove" | "usage") => {
    if (busy) return;
    setBusy(`${pluginId}:${accountId}:${action}`);
    setFlowError(null);
    const res = await postApi<{ ok: true; account?: ProviderAccountView | null; usage?: ProviderUsageView | null }>(
      withLanguage(`/provider-plugins/${encodeURIComponent(pluginId)}/accounts`, language),
      { action, accountId },
    );
    setBusy(null);
    if ("error" in res) {
      toast({ title: res.error.message || t(res.error.code), variant: "destructive" });
      return;
    }
    if (action === "usage") {
      if (res.usage) setUsages((prev) => ({ ...prev, [`${pluginId}:${accountId}`]: res.usage! }));
      else toast({ title: t("unavailable"), variant: "destructive" });
      return;
    }
    if (action === "refresh") {
      await refreshStart();
      toast({
        title: res.account ? t("saved") : t("provider_plugins_sign_in_needed"),
        variant: res.account ? "success" : "warning",
      });
      return;
    }
    await refreshStart();
    toast({ title: t("saved"), variant: "success" });
  };

  return (
    <PanelSection title={t("provider_plugins_title")}>
      <div className="space-y-3" data-slot="provider-plugins">
        {plugins.map((plugin) => {
          const activeHere = flow?.pluginId === plugin.pluginId ? flow : null;
          return (
            <SurfaceCard key={plugin.pluginId} className="space-y-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-sm font-semibold text-foreground">{plugin.label}</span>
                    <StatusBadge tone={plugin.ready ? "success" : "warning"}>
                      {t(plugin.ready ? "provider_plugins_ready" : "provider_plugins_sign_in_needed")}
                    </StatusBadge>
                  </div>
                  <div className="flex flex-wrap items-center gap-1">
                    {plugin.capabilities.map((cap) => (
                      <Badge key={cap} variant="secondary" className="text-[11px]">{t(`cap_${cap}`)}</Badge>
                    ))}
                  </div>
                </div>
                <Button variant="outline" size="xs" disabled={!plugin.ready} onClick={() => onUsePlugin(plugin)}>
                  <Plus aria-hidden="true" />
                  {t("provider_plugins_add")}
                </Button>
              </div>

              {plugin.problem ? <Alert variant="destructive">{plugin.problem}</Alert> : null}

              {plugin.accounts.length > 0 ? (
                <div className="divide-y divide-border/70 rounded-sm border border-border/70 bg-secondary/30 px-2.5">
                  {plugin.accounts.map((acc) => {
                    const usage = usages[`${plugin.pluginId}:${acc.id}`];
                    return (
                      <div key={acc.id} className="space-y-1.5 py-2">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                            <span className="truncate text-xs font-medium text-foreground">{acc.email || acc.label}</span>
                            {acc.plan ? <Badge variant="secondary" className="text-[11px]">{acc.plan}</Badge> : null}
                            {acc.isDefault ? <Badge variant="default" className="text-[11px]">{t("current")}</Badge> : null}
                            {acc.status !== "ready" ? (
                              <StatusBadge tone={ACCOUNT_TONE[acc.status]}>{t("provider_plugins_sign_in_needed")}</StatusBadge>
                            ) : null}
                          </div>
                          <div className="flex items-center gap-1">
                            {!acc.isDefault ? (
                              <Button variant="ghost" size="xs" disabled={Boolean(busy)} onClick={() => void runAccountAction(plugin.pluginId, acc.id, "set_default")}>
                                <Check aria-hidden="true" />
                                {t("provider_plugins_set_default")}
                              </Button>
                            ) : null}
                            <Button variant="ghost" size="xs" loading={busy === `${plugin.pluginId}:${acc.id}:usage`} disabled={Boolean(busy)} onClick={() => void runAccountAction(plugin.pluginId, acc.id, "usage")}>
                              {t("provider_plugins_usage")}
                            </Button>
                            <IconButton variant="ghost" size="icon-sm" aria-label={t("provider_plugins_refresh")} disabled={Boolean(busy)} onClick={() => void runAccountAction(plugin.pluginId, acc.id, "refresh")}>
                              <RefreshCw aria-hidden="true" />
                            </IconButton>
                            <IconButton variant="ghost" size="icon-sm" aria-label={t("delete")} disabled={Boolean(busy)} onClick={() => void runAccountAction(plugin.pluginId, acc.id, "remove")}>
                              <Trash2 className="text-muted-foreground hover:text-destructive" aria-hidden="true" />
                            </IconButton>
                          </div>
                        </div>
                        {usage ? <p className="covel-tabular text-xs text-muted-foreground">{usage.summary}</p> : null}
                      </div>
                    );
                  })}
                </div>
              ) : null}

              {plugin.authMethods.length > 0 ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  {plugin.authMethods.map((method) => (
                    <Button
                      key={method.id}
                      variant={activeHere?.methodId === method.id ? "primary" : "secondary"}
                      size="xs"
                      loading={busy === `${plugin.pluginId}:${method.id}`}
                      disabled={Boolean(busy)}
                      onClick={() => void startAuth(plugin, method)}
                    >
                      <KeyRound aria-hidden="true" />
                      {method.label}
                    </Button>
                  ))}
                </div>
              ) : null}

              {activeHere ? (
                <div className="space-y-2.5 rounded-sm border border-border bg-secondary/40 p-3">
                  {activeHere.kind === "oauth" ? (
                    <>
                      <div className="flex flex-wrap items-center gap-2">
                        {safeAuthHref(activeHere.authorizeUrl) ? (
                          <a
                            href={safeAuthHref(activeHere.authorizeUrl)}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex h-8 items-center gap-1.5 rounded-sm bg-primary px-3 text-xs font-medium text-primary-foreground transition-colors hover:opacity-90"
                          >
                            <ExternalLink className="size-3.5" aria-hidden="true" />
                            {t("provider_plugins_open_auth")}
                          </a>
                        ) : null}
                        {activeHere.loopbackActive ? (
                          <span className="text-xs text-muted-foreground">{t("provider_plugins_waiting_callback")}</span>
                        ) : null}
                      </div>
                      {activeHere.note ? <p className="text-xs text-muted-foreground">{activeHere.note}</p> : null}
                      <div className="flex items-center gap-2">
                        <Input
                          value={textInput}
                          placeholder={t("provider_plugins_callback_placeholder")}
                          aria-label={t("provider_plugins_callback_placeholder")}
                          onChange={(e) => setTextInput(e.target.value)}
                        />
                        <Button variant="primary" size="xs" loading={busy === "complete"} disabled={!textInput.trim()} onClick={() => void completeFlow()}>
                          {t("provider_plugins_complete")}
                        </Button>
                      </div>
                    </>
                  ) : null}

                  {activeHere.kind === "device" ? (
                    <div className="space-y-2">
                      <p className="text-xs text-muted-foreground">{t("provider_plugins_device_hint")}</p>
                      <div className="flex flex-wrap items-center gap-2">
                        <code className="covel-tabular rounded-sm border border-border bg-background px-2.5 py-1 font-mono text-sm font-semibold tracking-wider text-foreground">
                          {activeHere.userCode}
                        </code>
                        <Button
                          variant="outline"
                          size="xs"
                          onClick={() => {
                            void navigator.clipboard?.writeText(activeHere.userCode);
                            toast({ title: t("provider_plugins_copy_code"), variant: "success" });
                          }}
                        >
                          <Copy aria-hidden="true" />
                          {t("provider_plugins_copy_code")}
                        </Button>
                        {safeAuthHref(activeHere.verifyUrl) ? (
                          <a
                            href={safeAuthHref(activeHere.verifyUrl)}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex h-7 items-center gap-1.5 rounded-sm bg-primary px-2.5 text-xs font-medium text-primary-foreground transition-colors hover:opacity-90"
                          >
                            <ExternalLink className="size-3" aria-hidden="true" />
                            {t("provider_plugins_open_auth")}
                          </a>
                        ) : null}
                      </div>
                      <p className="text-xs text-muted-foreground">{t("provider_plugins_waiting_device")}</p>
                    </div>
                  ) : null}

                  {activeHere.kind === "import" ? (
                    <div className="space-y-2">
                      <Textarea
                        rows={4}
                        className="font-mono text-xs"
                        value={textInput}
                        placeholder={activeHere.placeholder || "{ \"tokens\": { \"access_token\": \"...\" } }"}
                        aria-label={t("provider_plugins_import_submit")}
                        onChange={(e) => setTextInput(e.target.value)}
                      />
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <input
                            ref={fileRef}
                            type="file"
                            accept="application/json,.json"
                            className="sr-only"
                            onChange={(e) => {
                              const file = e.target.files?.[0];
                              e.target.value = "";
                              if (!file) return;
                              void file.text().then((txt) => setTextInput(txt));
                            }}
                          />
                          <Button variant="outline" size="xs" onClick={() => fileRef.current?.click()}>
                            <Upload aria-hidden="true" />
                            {t("provider_plugins_import_file")}
                          </Button>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <Button variant="ghost" size="xs" onClick={() => { setFlow(null); setFlowError(null); }}>{t("cancel")}</Button>
                          <Button variant="primary" size="xs" loading={busy === "complete"} disabled={!textInput.trim()} onClick={() => void completeFlow()}>
                            {t("provider_plugins_import_submit")}
                          </Button>
                        </div>
                      </div>
                    </div>
                  ) : null}

                  {activeHere.kind !== "import" ? (
                    <div className="flex justify-end">
                      <Button variant="ghost" size="xs" onClick={() => { setFlow(null); setFlowError(null); }}>{t("cancel")}</Button>
                    </div>
                  ) : null}
                </div>
              ) : null}
              {flowError?.pluginId === plugin.pluginId ? <Alert variant="destructive">{flowError.message}</Alert> : null}
            </SurfaceCard>
          );
        })}
      </div>
    </PanelSection>
  );
}
