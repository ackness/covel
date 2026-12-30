import { ChevronDown, ShieldCheck, Wand2 } from "lucide-react";
import { useState } from "react";
import { postApi, withLanguage, type ExternalPluginPermission, type Start } from "@/api/client.ts";
import { useConfirm } from "@/components/ConfirmDialog.tsx";
import { EmptyState, PanelSection, StatusBadge, SurfaceCard } from "@/components/patterns.tsx";
import { Alert } from "@/components/ui/alert.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible.tsx";
import { useApp } from "@/state/app.tsx";
import { useToast } from "@/state/toast.tsx";

const RISK_KEYS: Record<string, string> = {
  "model@1": "perm_risk_model",
  "agent@1": "perm_risk_agent",
  "watch@1": "perm_risk_watch",
  "narration@1": "perm_risk_narration",
  "kernel@1": "perm_risk_kernel",
  "facts@1": "perm_risk_facts",
  "values@1": "perm_risk_values",
};

const STATUS_TONE: Record<ExternalPluginPermission["status"], "success" | "warning" | "danger"> = {
  trusted: "success",
  untrusted: "warning",
  changed: "danger",
};

type PermissionUpdate = {
  ok: true;
  permissions: ExternalPluginPermission[];
  plugins: Start["plugins"];
  worlds: Start["worlds"];
};

export function PermissionsTab() {
  const { info, language, refreshStart, closeSettings, navigateStudio, t } = useApp();
  const { confirm } = useConfirm();
  const { toast } = useToast();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notices, setNotices] = useState<Record<string, string>>({});

  if (!info) return null;

  const canStudio = Boolean(info.canAuthorWorlds && !info.publicMode);
  const openPluginStudio = async (sourceSlug?: string) => {
    if (busyId) return;
    setBusyId(sourceSlug ?? "__new__");
    const res = await postApi<{ id: string }>("/studio", {
      kind: "plugin",
      mode: sourceSlug ? "edit" : "blank",
      ...(sourceSlug ? { sourceSlug } : {}),
      language,
    });
    setBusyId(null);
    if ("id" in res) {
      await refreshStart();
      closeSettings();
      navigateStudio(res.id);
    } else {
      toast({ title: t(res.error.code), description: res.error.message, variant: "destructive" });
    }
  };

  const mutate = async (kind: "grant" | "revoke", perm: ExternalPluginPermission) => {
    if (busyId || (kind === "grant" && !perm.digest)) return;
    setBusyId(perm.id);
    setNotices((prev) => {
      const next = { ...prev };
      delete next[perm.id];
      return next;
    });
    const res = await postApi<PermissionUpdate>(
      withLanguage(kind === "grant" ? "/permissions/grant" : "/permissions/revoke", language),
      kind === "grant" ? { id: perm.id, digest: perm.digest!, uses: perm.uses, slot: perm.slot ?? null, ...(perm.scope ? { scope: perm.scope } : {}) } : { id: perm.id },
    );
    setBusyId(null);
    if ("error" in res) {
      if (kind === "grant" && res.error.code === "conflict") {
        await refreshStart();
        setNotices((prev) => ({ ...prev, [perm.id]: t("perm_changed_retry") }));
      } else {
        setNotices((prev) => ({ ...prev, [perm.id]: t(res.error.code) }));
      }
      return;
    }
    await refreshStart();
    toast({ title: t(kind === "grant" ? "perm_trusted" : "perm_untrusted"), variant: "success" });
  };

  const handleGrant = async (perm: ExternalPluginPermission) => {
    if (perm.status === "changed" || perm.scope === "host") {
      const description = [
        ...(perm.status === "changed" ? [t("perm_confirm_changed")] : []),
        ...(perm.scope === "host" ? [t("perm_host_warning")] : []),
      ].join(" ");
      const ok = await confirm({
        title: perm.title,
        description,
        confirmLabel: t("confirm"),
        cancelLabel: t("cancel"),
        variant: "primary",
      });
      if (!ok) return;
    }
    await mutate("grant", perm);
  };

  const handleRevoke = async (perm: ExternalPluginPermission) => {
    const ok = await confirm({
      title: `${t("perm_revoke")}: ${perm.title}`,
      description: perm.summary || `${perm.id} / ${perm.pack}`,
      confirmLabel: t("perm_revoke"),
      cancelLabel: t("cancel"),
      variant: "destructive",
    });
    if (!ok) return;
    await mutate("revoke", perm);
  };

  return (
    <PanelSection
      title={t("permissions")}
      action={
        canStudio ? (
          <Button variant="secondary" size="xs" loading={busyId === "__new__"} onClick={() => void openPluginStudio()}>
            <Wand2 aria-hidden="true" />
            {t("studio_new_plugin")}
          </Button>
        ) : null
      }
    >
      {info.permissions.length === 0 ? (
        <EmptyState icon={<ShieldCheck aria-hidden="true" />} title={t("perm_empty")} />
      ) : (
        <div className="space-y-3">
          {info.permissions.map((perm) => {
            const busy = busyId === perm.id;
            const sensitive = new Set(perm.sensitive);
            const risks = [
              ...perm.sensitive.map((name) => RISK_KEYS[name]).filter((k): k is string => Boolean(k)),
              ...(perm.slot ? [`perm_risk_slot_${perm.slot}`] : []),
            ];
            const note = notices[perm.id];

            return (
              <SurfaceCard key={perm.id} className="space-y-2.5">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-sm font-semibold text-foreground">{perm.title}</span>
                      {perm.scope === "host" ? <Badge variant="warning">{t("perm_scope_host")}</Badge> : null}
                    </div>
                    <div className="covel-tabular font-mono text-xs text-muted-foreground">{`${perm.id} / ${perm.pack}`}</div>
                  </div>
                  <StatusBadge tone={STATUS_TONE[perm.status]}>{t(`perm_${perm.status}`)}</StatusBadge>
                </div>

                {perm.summary ? <p className="text-xs text-muted-foreground">{perm.summary}</p> : null}

                {perm.status === "changed" ? (
                  <Alert variant="warning">{t("perm_changed_warning")}</Alert>
                ) : null}

                {perm.scope === "host" ? (
                  <div className="space-y-2">
                    <Alert variant="warning">{t("perm_host_warning")}</Alert>
                    {perm.provider ? (
                      <div className="flex flex-wrap items-center gap-1.5 text-xs">
                        <span className="text-muted-foreground">{`${t("perm_host_provider")}:`}</span>
                        <Badge variant="secondary">{perm.provider.label}</Badge>
                        <code className="covel-tabular rounded-sm bg-secondary px-1.5 py-0.5 font-mono text-[11px] text-foreground">{perm.provider.baseUrl}</code>
                      </div>
                    ) : null}
                    {perm.hostPermissions?.http?.length ? (
                      <div className="flex flex-wrap items-center gap-1.5 text-xs">
                        <span className="text-muted-foreground">{`${t("perm_host_http")}:`}</span>
                        {perm.hostPermissions.http.map((rule) => (
                          <Badge key={rule.origin} variant="warning">
                            {`${rule.methods.join("/")} ${rule.origin}`}
                          </Badge>
                        ))}
                      </div>
                    ) : null}
                    {perm.hostPermissions?.secrets ? (
                      <div className="flex flex-wrap items-center gap-1.5 text-xs">
                        <Badge variant="warning">{t("perm_host_secrets")}</Badge>
                      </div>
                    ) : null}
                    {perm.hostPermissions?.loopback ? (
                      <div className="flex flex-wrap items-center gap-1.5 text-xs">
                        <span className="text-muted-foreground">{`${t("perm_host_loopback")}:`}</span>
                        <Badge variant="secondary">{`localhost:${perm.hostPermissions.loopback.ports.join("|")}${perm.hostPermissions.loopback.path}`}</Badge>
                      </div>
                    ) : null}
                  </div>
                ) : (
                  <>
                    {perm.slot ? (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-xs text-muted-foreground">{`${t("perm_slot")}:`}</span>
                        <Badge variant="warning">{t(`perm_slot_${perm.slot}`)}</Badge>
                      </div>
                    ) : null}

                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-xs text-muted-foreground">{`${t("perm_contracts")}:`}</span>
                      {perm.uses.length > 0 ? (
                        perm.uses.map((name) => (
                          <Badge key={name} variant={sensitive.has(name) ? "warning" : "secondary"}>
                            {name}
                          </Badge>
                        ))
                      ) : (
                        <span className="text-xs text-muted-foreground">{t("perm_no_contracts")}</span>
                      )}
                    </div>
                  </>
                )}

                {risks.length > 0 ? (
                  <div className="space-y-1">
                    {risks.map((key) => (
                      <p key={key} className="text-xs text-warning">
                        {t(key)}
                      </p>
                    ))}
                  </div>
                ) : null}

                {perm.digest ? (
                  <Collapsible>
                    <CollapsibleTrigger asChild>
                      <Button variant="ghost" size="xs" className="gap-1.5 px-1.5 text-muted-foreground">
                        <span className="covel-tabular font-mono">{`${t("perm_digest")}: ${perm.digest.slice(0, 12)}...`}</span>
                        <ChevronDown className="size-3" aria-hidden="true" />
                      </Button>
                    </CollapsibleTrigger>
                    <CollapsibleContent className="pt-1">
                      <code className="covel-tabular block break-all rounded-sm bg-secondary px-2 py-1 text-xs text-foreground">
                        {perm.digest}
                      </code>
                    </CollapsibleContent>
                  </Collapsible>
                ) : null}

                {perm.problem ? <Alert variant="destructive">{perm.problem}</Alert> : null}
                {note ? <Alert variant="destructive">{note}</Alert> : null}

                {info.canEditPermissions ? (
                  <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                    {canStudio && perm.editable ? (
                      <Button variant="secondary" size="xs" disabled={busy} onClick={() => void openPluginStudio(perm.id)}>
                        <Wand2 aria-hidden="true" />
                        {t("studio_edit")}
                      </Button>
                    ) : null}
                    {perm.status === "trusted" ? (
                      <Button variant="destructive" size="xs" loading={busy} onClick={() => void handleRevoke(perm)}>
                        {t("perm_revoke")}
                      </Button>
                    ) : (
                      <>
                        {perm.status === "changed" ? (
                          <Button variant="destructive" size="xs" disabled={busy} onClick={() => void handleRevoke(perm)}>
                            {t("perm_revoke")}
                          </Button>
                        ) : null}
                        <Button
                          variant="primary"
                          size="xs"
                          loading={busy}
                          disabled={!perm.digest}
                          onClick={() => void handleGrant(perm)}
                        >
                          {t("perm_grant")}
                        </Button>
                      </>
                    )}
                  </div>
                ) : null}
              </SurfaceCard>
            );
          })}
        </div>
      )}
    </PanelSection>
  );
}
