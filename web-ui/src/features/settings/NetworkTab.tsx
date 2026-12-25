import { ChevronDown } from "lucide-react";
import { useEffect, useState } from "react";
import { postApi, type NetworkView } from "@/api/client.ts";
import { ActionBar } from "@/components/ActionBar.tsx";
import { PanelSection, SettingRow, SurfaceCard } from "@/components/patterns.tsx";
import { SecretInput } from "@/components/SecretInput.tsx";
import { Alert } from "@/components/ui/alert.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible.tsx";
import { Input } from "@/components/ui/input.tsx";
import { Switch } from "@/components/ui/switch.tsx";
import { useApp } from "@/state/app.tsx";
import { useToast } from "@/state/toast.tsx";
import type { DirtyGuard } from "./index.tsx";

export function NetworkTab({ registerDirtyGuard }: { registerDirtyGuard?: (guard: DirtyGuard | null) => void }) {
  const { info, refreshStart, t } = useApp();
  const { toast } = useToast();

  const initialNet = info?.network;
  const [proxyUrl, setProxyUrl] = useState(initialNet?.proxyUrl ?? "");
  const [noProxy, setNoProxy] = useState((initialNet?.noProxy ?? []).join(", "));
  const [useEnv, setUseEnv] = useState(initialNet?.useEnv ?? true);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [clearAuth, setClearAuth] = useState(false);
  const [authOpen, setAuthOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");

  const isDirty = Boolean(
    info?.canEditModels &&
    (proxyUrl.trim() !== (initialNet?.proxyUrl ?? "").trim() ||
      noProxy.split(",").map((s) => s.trim()).filter(Boolean).join(",") !== (initialNet?.noProxy ?? []).join(",") ||
      useEnv !== (initialNet?.useEnv ?? true) ||
      username.trim() !== "" ||
      password !== "" ||
      clearAuth),
  );

  useEffect(() => {
    if (!registerDirtyGuard) return;
    registerDirtyGuard(() => ({ dirty: isDirty, busy }));
    return () => registerDirtyGuard(null);
  }, [registerDirtyGuard, isDirty, busy]);

  if (!info) return null;
  const net = info.network;

  if (!info.canEditModels) {
    const label = net.proxyUrl || (net.effectiveSource === "env" && net.envProxy ? `${t("proxy_env_active")}: ${net.envProxy}` : "-");
    return (
      <PanelSection title={t("network")} description={t("network_hint")}>
        <SurfaceCard className="space-y-1">
          <span className="text-xs text-muted-foreground">{t("proxy_url")}</span>
          <p className="covel-tabular text-sm font-medium text-foreground">{label}</p>
        </SurfaceCard>
      </PanelSection>
    );
  }

  const syncFromView = (next: NetworkView) => {
    setProxyUrl(next.proxyUrl);
    setNoProxy(next.noProxy.join(", "));
    setUseEnv(next.useEnv);
    setUsername("");
    setPassword("");
    setClearAuth(false);
  };

  const submit = async (payload: {
    proxyUrl: string;
    noProxy: string[];
    useEnv: boolean;
    username?: string;
    password?: string;
    clearAuth: boolean;
  }) => {
    setBusy(true);
    setErrorMsg("");
    try {
      const res = await postApi<{ ok: true; network: NetworkView }>("/network", payload);
      if ("ok" in res && res.ok) {
        syncFromView(res.network);
        await refreshStart();
        toast({ title: t("saved"), variant: "success" });
      } else {
        setErrorMsg(res.error.message || t(res.error.code));
      }
    } finally {
      setBusy(false);
    }
  };

  const showClear = Boolean(net.proxyUrl || net.noProxy.length > 0 || !net.useEnv || net.hasAuth || net.envWarning);

  return (
    <PanelSection title={t("network")} description={t("network_hint")}>
      {net.effectiveSource === "env" && net.envProxy ? (
        <Alert variant="info">{`${t("proxy_env_active")}: ${net.envProxy}`}</Alert>
      ) : null}
      {net.envWarning ? <Alert variant="warning">{net.envWarning}</Alert> : null}

      <SurfaceCard className="space-y-4">
        <div className="space-y-1.5">
          <label htmlFor="proxy-url" className="text-xs font-medium text-foreground">
            {t("proxy_url")}
          </label>
          <Input
            id="proxy-url"
            value={proxyUrl}
            placeholder={t("proxy_url_hint")}
            aria-label={t("proxy_url")}
            onChange={(e) => setProxyUrl(e.target.value)}
          />
        </div>

        <div className="space-y-1.5">
          <label htmlFor="proxy-no-proxy" className="text-xs font-medium text-foreground">
            {t("proxy_no_proxy")}
          </label>
          <Input
            id="proxy-no-proxy"
            value={noProxy}
            placeholder={t("proxy_no_proxy_hint")}
            aria-label={t("proxy_no_proxy")}
            onChange={(e) => setNoProxy(e.target.value)}
          />
        </div>

        <SettingRow
          label={t("proxy_use_env")}
          htmlFor="proxy-use-env"
          className="py-1"
          control={
            <Switch
              id="proxy-use-env"
              checked={useEnv}
              aria-label={t("proxy_use_env")}
              onCheckedChange={setUseEnv}
            />
          }
        />

        <Collapsible open={authOpen} onOpenChange={setAuthOpen}>
          <CollapsibleTrigger asChild>
            <Button variant="ghost" size="sm" className="w-full justify-between px-2">
              <span>{t("proxy_auth")}</span>
              <ChevronDown className={authOpen ? "size-4 rotate-180 transition-transform" : "size-4 transition-transform"} aria-hidden="true" />
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent className="space-y-3 pt-2">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <label htmlFor="proxy-user" className="text-xs text-muted-foreground">
                  {t("proxy_username")}
                </label>
                <Input
                  id="proxy-user"
                  autoComplete="off"
                  value={username}
                  aria-label={t("proxy_username")}
                  onChange={(e) => setUsername(e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="proxy-pass" className="text-xs text-muted-foreground">
                  {t("proxy_password")}
                </label>
                <SecretInput
                  id="proxy-pass"
                  value={password}
                  aria-label={t("proxy_password")}
                  showLabel={t("show_secret")}
                  hideLabel={t("hide_secret")}
                  clearLabel={t("clear")}
                  onClear={() => setPassword("")}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </div>
            </div>
            {net.hasAuth ? (
              <div className="space-y-1">
                <p className="text-xs text-muted-foreground">{t("proxy_auth_saved")}</p>
                <SettingRow
                  label={t("proxy_clear_auth")}
                  htmlFor="proxy-clear-auth"
                  className="py-1"
                  control={
                    <Switch
                      id="proxy-clear-auth"
                      checked={clearAuth}
                      aria-label={t("proxy_clear_auth")}
                      onCheckedChange={setClearAuth}
                    />
                  }
                />
              </div>
            ) : null}
          </CollapsibleContent>
        </Collapsible>
      </SurfaceCard>

      {errorMsg ? <Alert variant="destructive">{errorMsg}</Alert> : null}

      <ActionBar
        dirty={isDirty}
        dirtyLabel={t("unsaved_changes")}
        end={
          <>
            {showClear ? (
              <Button
                variant="secondary"
                size="sm"
                disabled={busy}
                onClick={() => void submit({ proxyUrl: "", noProxy: [], useEnv: true, clearAuth: true })}
              >
                {t("clear_proxy")}
              </Button>
            ) : null}
            <Button
              variant="primary"
              size="sm"
              loading={busy}
              onClick={() => {
                const list = noProxy.split(",").map((s) => s.trim()).filter(Boolean);
                void submit({
                  proxyUrl: proxyUrl.trim(),
                  noProxy: list,
                  useEnv,
                  ...(username.trim() ? { username: username.trim() } : {}),
                  ...(password ? { password } : {}),
                  clearAuth,
                });
              }}
            >
              {t("save_proxy")}
            </Button>
          </>
        }
      />
    </PanelSection>
  );
}
