import { useEffect, useRef, useState } from "react";
import type { ReleaseNotes } from "../../../../web/messages.ts";
import { postApi, withLanguage } from "@/api/client.ts";
import { ListSkeleton } from "@/components/patterns.tsx";
import { Alert } from "@/components/ui/alert.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog.tsx";
import { useApp } from "@/state/app.tsx";

export const formatBytes = (n: number) => (n >= 1024 * 1024 ? `${(n / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

export function UpdateButtons({ notes = false }: { notes?: boolean }) {
  const { updateStatus: st, runUpdateAction, installBusy: busy, setInstallBusy: setBusy, t } = useApp();
  if (!st) return null;
  const apply = async (mode?: "full" | "incremental") => {
    setBusy(true);
    const ok = await runUpdateAction(mode ? { action: "apply", mode } : { action: "restart" });
    if (mode || !ok) setBusy(false);
  };
  if (st.state === "ready") return <Button variant="primary" size="xs" loading={busy} onClick={() => void apply()}>
    {t(busy ? "update_restarting" : "update_restart")}
  </Button>;
  const incremental = st.state === "available" && st.canApply && !st.requiresShellUpgrade;
  if (incremental || (!notes && st.canApplyFull && st.state !== "downloading")) return <>
    {st.canApplyFull && st.fullBytes ? <Button variant="outline" size="xs" disabled={busy} onClick={() => void apply("full")}>
      {t("update_full_download", { names: formatBytes(st.fullBytes) })}
    </Button> : null}
    {incremental ? <Button variant="primary" size="xs" disabled={busy} onClick={() => void apply("incremental")}>{t(notes ? "notes_install" : "update_download")}</Button> : null}
  </>;
  if (!notes) return null;
  if (st.state === "downloading") {
    const total = st.appliedMode === "full" ? st.fullBytes : st.downloadBytes;
    return <Button size="xs" loading className="covel-tabular">{t("update_downloading")} {total ? Math.min(100, Math.floor(100 * (st.downloadedBytes ?? 0) / total)) + "%" : null}</Button>;
  }
  return st.releaseUrl ? <Button size="xs" variant="primary" asChild><a href={st.releaseUrl} target="_blank" rel="noopener noreferrer">{t("notes_page")}</a></Button> : null;
}

function Contents() {
  const { t, language } = useApp();
  const [state, setState] = useState<{ kind: "loading" } | { kind: "error" } | { kind: "ready"; data: ReleaseNotes }>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const ac = new AbortController();
    setState({ kind: "loading" });
    void fetch(withLanguage("/update?notes", language), { signal: ac.signal })
      .then(async r => r.ok ? { kind: "ready" as const, data: await r.json() as ReleaseNotes } : { kind: "error" as const })
      .catch(() => ({ kind: "error" as const }))
      .then(value => { if (!ac.signal.aborted) setState(value); });
    return () => ac.abort();
  }, [language, attempt]);
  if (state.kind === "loading") return <ListSkeleton label={t("loading")} className="p-5" />;
  if (state.kind === "error") return (
    <div className="p-5">
      <Alert variant="destructive" action={<Button variant="secondary" size="xs" onClick={() => setAttempt(n => n + 1)}>{t("retry")}</Button>}>
        {t("unavailable")}
      </Alert>
    </div>
  );
  const { data } = state;
  if (!data.items?.length) return <p role="status" className="p-5 text-sm text-muted-foreground">{t("notes_empty")}</p>;
  const groups = ["features", "improvements", "performance", "fixes", "other"].flatMap(id => {
    const items = data.items.filter(i => i.category === id);
    const areas = Array.from(Map.groupBy(items, i => i.area ?? ""), ([name, rows], n) => ({ name, rows, key: id + n }));
    return items.length ? [{ id, label: t("notes_" + id), count: items.length, areas }] : [];
  });
  const jump = (id: string, label: string, count?: number) => (
    <button key={id} type="button"
      className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-sm px-2 py-1.5 text-start hover:bg-accent hover:text-foreground"
      onClick={() => {
        const target = document.getElementById("notes-" + id);
        target?.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
        target?.focus({ preventScroll: true });
      }}>
      {count ? <>{label}<Badge className="covel-tabular">{count}</Badge></> : <span className="ps-3">{label}</span>}
    </button>
  );
  return <div className="grid min-h-0 grid-rows-[auto_minmax(0,1fr)] [overflow-wrap:anywhere] sm:grid-cols-[12rem_minmax(0,1fr)] sm:grid-rows-1">
    <nav data-slot="release-nav" aria-label={t("update_open_release")} className="grid grid-cols-2 content-start sm:block max-h-[20dvh] overflow-auto border-b border-border p-2 text-xs text-muted-foreground sm:max-h-none sm:border-e sm:border-b-0">
      {groups.map(g => <div key={g.id}>{jump(g.id, g.label, g.count)}{g.areas.map(a => a.name && jump(a.key, a.name))}</div>)}
    </nav>
    <div data-slot="release-body" tabIndex={0} className="space-y-5 overflow-auto scroll-pt-4 px-5 py-4 text-sm">
      {data.total > 1 ? <p className="covel-tabular text-xs text-muted-foreground">{t("notes_range", {
        count: data.total, names: data.versions.length,
      })}{" \u00b7 v" + data.versions.at(-1) + " \u2013 v" + data.versions[0]}</p> : null}
      {groups.map(g => <section key={g.id} className="space-y-3">
        <h3 id={"notes-" + g.id} tabIndex={-1} className="flex items-center gap-2 font-semibold outline-none">{g.label}<Badge className="covel-tabular">{g.count}</Badge></h3>
        {g.areas.map(a => <div key={a.key}>
          {a.name ? <h4 id={"notes-" + a.key} tabIndex={-1} className="mb-1 text-xs font-medium text-muted-foreground outline-none">{a.name}</h4> : null}
          <ul className="list-disc space-y-2 ps-4 marker:text-muted-foreground">
            {a.rows.map((i, n) => <li key={n}>{i.summary}
              {i.details.length ? <span className="text-muted-foreground">{t("notes_details", { names: new Intl.ListFormat(language).format(i.details) })}</span> : null}
              <small className="covel-tabular ms-2 font-mono text-muted-foreground">v{i.version}{i.pr ? " #" + i.pr : ""}</small>
            </li>)}
          </ul>
        </div>)}
      </section>)}
    </div>
  </div>;
}

export function ReleaseDialog() {
  const { updateStatus: st, info, notesOpen, setNotesOpen, openOverlays, t, language } = useApp();
  const dismissedRef = useRef(new Set<string>());
  const current = st?.currentVersion ?? info!.build.version;
  const target = st?.state !== "up_to_date" ? st?.latestVersion : undefined;
  const sameVerBuild = Boolean(target && target === current && st?.latestCommit && st.latestCommit !== st.currentCommit);
  const dismissId = target ? (sameVerBuild ? `${target}@${st!.latestCommit}` : target) : undefined;
  const key = "covel:notes:" + dismissId;
  useEffect(() => {
    let seen = false;
    try { seen = Boolean(dismissId && localStorage.getItem(key)); } catch {}
    if (!openOverlays && dismissId && (st?.state === "available" || st?.state === "ready")
      && st.ignoredVersion !== dismissId && !dismissedRef.current.has(dismissId) && !seen) setNotesOpen(true);
  }, [openOverlays, st, dismissId, key, setNotesOpen]);
  if (!notesOpen) return null;
  const close = () => {
    if (dismissId) {
      dismissedRef.current.add(dismissId);
      try { localStorage.setItem(key, "1"); } catch {}
      if (st?.shellVersion) void postApi("/update", { action: "dismiss", version: dismissId });
    }
    setNotesOpen(false);
  };
  return <Dialog open onOpenChange={close}>
    <DialogContent data-slot="release-notes" closeLabel={t("close")} className="max-h-[min(88dvh,46rem)] w-[min(94vw,54rem)] [overflow-wrap:anywhere]">
      <DialogHeader className="sm:flex-row sm:items-baseline sm:gap-4">
        <DialogTitle>{t(target ? "notes_target" : "notes_title", { names: target || current })}</DialogTitle>
        <DialogDescription className={target ? undefined : "sr-only"}>{target ? t("notes_since", { names: current }) : t("update_open_release")}</DialogDescription>
      </DialogHeader>
      <Contents key={[language, st?.channel, st?.customUrl, dismissId || current].join(":")} />
      {st?.requiresShellUpgrade || st?.error ? <p role="status" className="max-h-24 overflow-auto px-5 py-2 text-xs">{st.error || t("update_shell_required")}</p> : null}
      <DialogFooter aria-live="polite">
        <Button size="xs" variant="ghost" onClick={close}>{t(target ? "notes_later" : "close")}</Button>
        <UpdateButtons notes />
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
