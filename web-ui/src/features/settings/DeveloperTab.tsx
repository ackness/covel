import { ChevronDown, RefreshCw, Terminal, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { postApi, type DebugReportView } from "@/api/client.ts";
import { useConfirm } from "@/components/ConfirmDialog.tsx";
import { EmptyState, MeterBar, PanelSection, StatusBadge, SurfaceCard } from "@/components/patterns.tsx";
import { Alert } from "@/components/ui/alert.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.tsx";
import type { DebugRetentionView } from "../../../../web/messages.ts";
import { useApp } from "@/state/app.tsx";
import { useToast } from "@/state/toast.tsx";

type DebugCallDetail = { messages?: unknown; tools?: unknown; reasoning?: string; output?: unknown };
type DetailedCall = DebugReportView["calls"][number] & { detail?: DebugCallDetail };

const fmtTrace = (v: unknown) => {
  if (typeof v === "string") return v;
  try { return JSON.stringify(v, null, 2); } catch { return String(v); }
};

function TraceDetailDisclosure({ detail, t }: { detail: DebugCallDetail | undefined; t: (key: string) => string }) {
  const [open, setOpen] = useState(false);
  const sections = detail
    ? ([["messages", "dev_trace_prompt", detail.messages], ["tools", "dev_trace_tools", detail.tools], ["reasoning", "dev_trace_reasoning", detail.reasoning], ["output", "dev_trace_raw", detail.output]] as const)
        .filter(([, , val]) => val !== undefined && val !== null && (typeof val !== "string" || val.trim().length > 0) && (!Array.isArray(val) || val.length > 0))
    : [];
  if (sections.length === 0) return null;
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="pt-1.5">
      <CollapsibleTrigger asChild>
        <Button variant="ghost" size="xs" data-slot="dev-trace-toggle" className="h-6 gap-1 px-1.5 text-muted-foreground hover:text-foreground">
          <ChevronDown className={open ? "size-3 rotate-180 transition-transform" : "size-3 transition-transform"} aria-hidden="true" />
          <span>{t("dev_trace_expand")}</span>
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent data-slot="dev-trace-detail" className="mt-1.5 space-y-2 border-t border-border/70 pt-2">
        <div className="flex justify-end"><Badge variant="outline" className="text-[10px]">{t("dev_trace_redacted")}</Badge></div>
        {sections.map(([key, labelKey, val]) => (
          <div key={key} className="space-y-1">
            <div className="text-[11px] font-medium text-muted-foreground">{t(labelKey)}</div>
            <pre className="covel-scroll max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-sm border border-border bg-secondary/40 p-2 font-mono text-[11px] leading-relaxed text-foreground">{fmtTrace(val)}</pre>
          </div>
        ))}
      </CollapsibleContent>
    </Collapsible>
  );
}

const ALL_GAMES = "__covel_all_games__";
const DAY_PRESETS = [1, 7, 30, 90];
const MAX_PRESETS = [100, 500, 2000];

const fmtTime = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
};

export function DeveloperTab() {
  const { info, gameId, t } = useApp();
  const { confirm } = useConfirm();
  const { toast } = useToast();

  const [activeGame, setActiveGame] = useState(gameId ?? "");
  const [report, setReport] = useState<DebugReportView | null>(null);
  const [errorMsg, setErrorMsg] = useState("");
  const [loading, setLoading] = useState(false);
  const [savingRetention, setSavingRetention] = useState(false);

  const load = useCallback(async (game: string, signal?: AbortSignal) => {
    setLoading(true);
    setErrorMsg("");
    const res = await fetch(`/debug${game ? `?game=${encodeURIComponent(game)}` : ""}`, { signal }).catch(() => undefined);
    if (signal?.aborted) return;
    setLoading(false);
    if (!res?.ok) {
      setErrorMsg(t("unavailable"));
      return;
    }
    setReport((await res.json()) as DebugReportView);
  }, [t]);

  useEffect(() => {
    const ac = new AbortController();
    void load(activeGame, ac.signal);
    return () => ac.abort();
  }, [activeGame, load]);

  if (!info || !info.canDebug) return null;

  const fmtCost = (cost?: number) => (cost === undefined ? t("debug_unpriced") : `$${cost < 0.01 ? cost.toFixed(5) : cost.toFixed(4)}`);

  const saveRetention = async (days: number, maxRecords: number) => {
    if (savingRetention) return;
    setSavingRetention(true);
    const res = await postApi<{ ok: true; retention: DebugRetentionView }>("/debug/retention", { days, maxRecords });
    setSavingRetention(false);
    if ("ok" in res && res.ok) {
      toast({ title: t("saved"), variant: "success", durationMs: 2200 });
      void load(activeGame);
    } else {
      setErrorMsg(t(res.error.code));
    }
  };

  const handleClear = async () => {
    const ok = await confirm({
      title: t("debug_clear"),
      description: activeGame || t("debug_all_games"),
      confirmLabel: t("debug_clear"),
      cancelLabel: t("cancel"),
      variant: "destructive",
      onConfirm: async () => {
        const res = await postApi<{ ok: true }>("/debug/clear", activeGame ? { game: activeGame } : {});
        if ("ok" in res && res.ok) return undefined;
        return t(res.error.code);
      },
    });
    if (ok) {
      toast({ title: t("debug_cleared"), variant: "success" });
      void load(activeGame);
    }
  };

  const gameIds = [...new Set([...(activeGame ? [activeGame] : []), ...info.games.map((g) => g.id), ...(report?.games ?? [])])];
  const daysVal = report?.retention.days ?? 7;
  const maxVal = report?.retention.maxRecords ?? 500;
  const dayOptions = DAY_PRESETS.includes(daysVal) ? DAY_PRESETS : [...DAY_PRESETS, daysVal].sort((a, b) => a - b);
  const maxOptions = MAX_PRESETS.includes(maxVal) ? MAX_PRESETS : [...MAX_PRESETS, maxVal].sort((a, b) => a - b);

  return (
    <div className="space-y-4">
      <PanelSection
        title={t("developer")}
        action={
          <div className="flex items-center gap-1.5">
            <Button variant="secondary" size="xs" loading={loading} onClick={() => void load(activeGame)}>
              <RefreshCw aria-hidden="true" />
              {t("debug_refresh")}
            </Button>
            <Button variant="destructive" size="xs" onClick={() => void handleClear()}>
              <Trash2 aria-hidden="true" />
              {t("debug_clear")}
            </Button>
          </div>
        }
      >
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
          <div className="space-y-1">
            <span className="text-xs text-muted-foreground">{t("debug_game")}</span>
            <Select
              value={activeGame || ALL_GAMES}
              onValueChange={(val) => setActiveGame(val === ALL_GAMES ? "" : val)}
            >
              <SelectTrigger aria-label={t("debug_game")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL_GAMES}>{t("debug_all_games")}</SelectItem>
                {gameIds.map((id) => (
                  <SelectItem key={id} value={id}>
                    {info.games.find((g) => g.id === id)?.title || id}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-1">
            <span className="text-xs text-muted-foreground">{t("debug_retention")}</span>
            <Select
              value={String(daysVal)}
              disabled={savingRetention}
              onValueChange={(val) => void saveRetention(Number(val), maxVal)}
            >
              <SelectTrigger aria-label={`${t("debug_retention")} (${t("debug_days", { count: daysVal })})`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {dayOptions.map((d) => (
                  <SelectItem key={d} value={String(d)}>
                    {t("debug_days", { count: d })}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-1">
            <span className="text-xs text-muted-foreground">{t("debug_calls_count", { count: maxVal })}</span>
            <Select
              value={String(maxVal)}
              disabled={savingRetention}
              onValueChange={(val) => void saveRetention(daysVal, Number(val))}
            >
              <SelectTrigger aria-label={t("debug_calls_count", { count: maxVal })}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {maxOptions.map((n) => (
                  <SelectItem key={n} value={String(n)}>
                    {t("debug_calls_count", { count: n })}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>

        {errorMsg ? <Alert variant="destructive">{errorMsg}</Alert> : null}

        {report ? (
          <SurfaceCard level="raised" className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <strong className="covel-tabular text-sm font-semibold text-foreground">
                  {t("debug_calls_count", { count: report.totals.calls })}
                </strong>
                {report.totals.failed > 0 ? (
                  <StatusBadge tone="danger">{t("debug_failed_count", { count: report.totals.failed })}</StatusBadge>
                ) : null}
              </div>
              <div className="covel-tabular flex items-center gap-3 text-xs text-muted-foreground">
                <span>{fmtCost(report.totals.cost)}</span>
                <span>{`${report.totals.ms} ms`}</span>
              </div>
            </div>

            <MeterBar
              label={`${t("debug_cache")} (${t("debug_input", { count: report.totals.input })} / ${t("debug_output", { count: report.totals.output })})`}
              valueText={`${report.totals.cached} (${report.totals.cacheShare}%)`}
              share={report.totals.input > 0 ? Math.min(1, report.totals.cached / report.totals.input) : 0}
            />
          </SurfaceCard>
        ) : null}

        {report && report.calls.length === 0 ? (
          <EmptyState icon={<Terminal aria-hidden="true" />} title={t("debug_empty")} />
        ) : null}

        {report && report.calls.length > 0 ? (
          <div className="space-y-2">
            {(report.calls as DetailedCall[]).map((c) => (
              <SurfaceCard key={`${c.game}:${c.step}:${c.id}:${c.time}`} className="space-y-1 py-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <strong className="text-xs font-semibold text-foreground">{c.purpose}</strong>
                    {c.model ? <Badge variant="secondary" className="covel-tabular">{c.model}</Badge> : null}
                    {!c.ok ? <StatusBadge tone="danger">{c.error ? t(c.error) : t("unavailable")}</StatusBadge> : null}
                  </div>
                  <span className="covel-tabular text-xs text-muted-foreground">{fmtTime(c.time)}</span>
                </div>
                <div className="covel-tabular text-xs text-muted-foreground">
                  {`${t("debug_input", { count: c.input })} / ${t("debug_output", { count: c.output })} | ${t("debug_cache")} ${c.cacheShare}% | ${c.ms} ms | ${fmtCost(c.cost)}`}
                </div>
                <TraceDetailDisclosure detail={c.detail} t={t} />
              </SurfaceCard>
            ))}
          </div>
        ) : null}
      </PanelSection>
    </div>
  );
}
