import type { Json } from "#kernel";
import { BookOpen, ChevronDown, ChevronUp, Loader2, Search } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { HistoryExpandResult, HistoryHit, HistorySearchResult, HistoryTurnView } from "@/api/client.ts";
import { EmptyState, ListSkeleton, StatusBadge } from "@/components/patterns.tsx";
import { Alert } from "@/components/ui/alert.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog.tsx";
import { Input } from "@/components/ui/input.tsx";

type CallDirect = (
  name: string,
  input: Json,
  at?: number,
) => Promise<{ ok: true; value: Json } | { ok: false; code: string; message: string }>;

function highlightText(text: string, rawQuery: string): ReactNode {
  const terms = [...new Set(rawQuery.trim().split(/\s+/).filter(Boolean))].sort((a, b) => b.length - a.length);
  if (terms.length === 0) return text;
  const escaped = terms.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const re = new RegExp(`(${escaped.join("|")})`, "gi");
  return text.split(re).map((part, i) => (i % 2 === 1 ? <mark key={i} className="rounded-xs bg-primary/25 px-0.5 text-foreground">{part}</mark> : part));
}

/** Branch-accurate full-history search and immutable episode directory over `history@1` (non-blocking during streaming). */
export function HistoryDialog({
  open,
  onOpenChange,
  encodedId,
  seen,
  callDirect,
  t,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  encodedId: string;
  seen: number | undefined;
  callDirect: CallDirect;
  t: (key: string, values?: Record<string, string | number>) => string;
}) {
  const [query, setQuery] = useState("");
  const [submitted, setSubmitted] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<HistorySearchResult | null>(null);
  const [hits, setHits] = useState<HistoryHit[]>([]);
  const [expanded, setExpanded] = useState<Record<string, HistoryTurnView[]>>({});
  const [expandingKey, setExpandingKey] = useState<string | null>(null);
  const reqRef = useRef(0);

  const runSearch = useCallback(
    async (q: string, cursor = 0, append = false) => {
      const reqId = ++reqRef.current;
      setLoading(true);
      setError(null);
      setExpandingKey(null);
      if (!append) setExpanded({});
      const res = await callDirect("history@1/search", { query: q, limit: 20, cursor }, seen);
      if (reqRef.current !== reqId) return;
      setLoading(false);
      if (!res.ok) {
        setError(res.message || t(res.code));
        return;
      }
      const data = res.value as HistorySearchResult;
      setResult(data);
      setSubmitted(q.trim());
      setHits((prev) => (append ? [...prev, ...data.hits] : data.hits));
    },
    [callDirect, seen, t],
  );

  /* Immediately clear stale results whenever the save or branch head changes, then re-query cleanly while open. */
  useEffect(() => {
    reqRef.current += 1;
    setResult(null);
    setHits([]);
    setExpanded({});
    setExpandingKey(null);
    setError(null);
    if (!open) return;
    void runSearch(query, 0, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, encodedId, seen]);

  const loadExpandRange = useCallback(
    async (key: string, from: number, until: number, append: boolean) => {
      const reqId = reqRef.current;
      setExpandingKey(key);
      const res = await callDirect("history@1/expand", { from, until }, seen);
      if (reqRef.current !== reqId) return;
      setExpandingKey(null);
      if (!res.ok) {
        setError(res.message || t(res.code));
        return;
      }
      const data = res.value as HistoryExpandResult;
      setExpanded((prev) => ({ ...prev, [key]: append ? [...(prev[key] ?? []), ...data.turns] : data.turns }));
    },
    [callDirect, seen, t],
  );

  const toggleExpand = useCallback(
    async (key: string, from: number, until: number) => {
      if (expanded[key]) {
        setExpanded((prev) => {
          const next = { ...prev };
          delete next[key];
          return next;
        });
        return;
      }
      await loadExpandRange(key, from, until, false);
    },
    [expanded, loadExpandRange],
  );

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void runSearch(query, 0, false);
  };

  const renderExpanded = (turns: readonly HistoryTurnView[]) => (
    <div className="mt-2 space-y-2 border-t border-border/70 pt-2">
      {turns.map((turn) => (
        <div key={turn.turn} className="space-y-1 text-xs">
          <div className="covel-tabular font-medium text-muted-foreground">{t("history_turn_label", { count: turn.turn + 1 })}</div>
          {turn.player ? <p className="rounded-sm bg-secondary/70 px-2 py-1 text-foreground">{turn.player}</p> : null}
          <p className="whitespace-pre-wrap leading-relaxed text-foreground/90">{turn.story}</p>
        </div>
      ))}
    </div>
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent closeLabel={t("close")} className="flex max-h-[85vh] max-w-2xl flex-col overflow-hidden">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <BookOpen className="size-4 text-primary" aria-hidden="true" />
            <span>{t("history_title")}</span>
            {result ? <StatusBadge tone="idle" className="covel-tabular">{t("history_turns_indexed", { count: result.totalTurns })}</StatusBadge> : null}
          </DialogTitle>
          <DialogDescription>{t("history_description")}</DialogDescription>
        </DialogHeader>

        <div data-slot="history-dialog" className="flex min-h-0 flex-1 flex-col gap-3 px-5 py-4">
          <form onSubmit={handleSubmit} className="flex items-center gap-2">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute start-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
              <Input
                value={query}
                onChange={(e) => {
                  const next = e.target.value;
                  setQuery(next);
                  if (!next.trim() && submitted) void runSearch("", 0, false);
                }}
                placeholder={t("history_search_placeholder")}
                aria-label={t("history_search_placeholder")}
                className="ps-8"
              />
            </div>
            <Button type="submit" variant="primary" size="sm" disabled={loading}>
              {loading ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <Search className="size-3.5" aria-hidden="true" />}
              <span>{t("search")}</span>
            </Button>
          </form>

          {error ? <Alert variant="destructive">{error}</Alert> : null}

          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto pe-1">
            {loading && !result ? (
              <ListSkeleton label={t("loading")} className="pt-1" />
            ) : submitted ? (
              <section className="space-y-2">
                <div className="covel-tabular flex items-center justify-between text-xs font-medium text-muted-foreground">
                  <span>{t("history_hits", { count: result?.totalHits ?? 0 })}</span>
                </div>
                {hits.length === 0 && !loading ? (
                  <EmptyState icon={<Search aria-hidden="true" />} title={t("history_no_hits")} />
                ) : (
                  <div className="divide-y divide-border/70 border-t border-border/70">
                    {hits.map((hit) => {
                      const key = `hit:${hit.turn}`;
                      const openTurns = expanded[key];
                      return (
                        <div key={key} className="space-y-1.5 py-2.5">
                          <div className="flex items-center justify-between gap-2">
                            <StatusBadge tone="idle" className="covel-tabular">{t("history_turn_label", { count: hit.turn + 1 })}</StatusBadge>
                            <Button
                              type="button"
                              variant="ghost"
                              size="xs"
                              loading={expandingKey === key}
                              disabled={expandingKey === key}
                              onClick={() => void toggleExpand(key, hit.turn, hit.turn + 1)}
                            >
                              {expandingKey !== key ? (openTurns ? <ChevronUp className="size-3.5" aria-hidden="true" /> : <ChevronDown className="size-3.5" aria-hidden="true" />) : null}
                              <span>{t(openTurns ? "history_collapse" : "history_expand")}</span>
                            </Button>
                          </div>
                          {openTurns ? (
                            <div className="space-y-1.5 border-t border-border/70 pt-2 text-xs">
                              {openTurns[0]?.player ? <p className="rounded-sm bg-secondary/70 px-2 py-1 text-foreground">{highlightText(openTurns[0].player, submitted)}</p> : null}
                              <p className="whitespace-pre-wrap leading-relaxed text-foreground/90">{highlightText(openTurns[0]?.story ?? "", submitted)}</p>
                            </div>
                          ) : (
                            <>
                              {hit.player ? <p className="text-xs font-medium text-muted-foreground">{highlightText(hit.player, submitted)}</p> : null}
                              <p className="text-xs leading-relaxed text-foreground/90">{highlightText(hit.snippet, submitted)}</p>
                            </>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
                {result?.nextCursor !== null && result?.nextCursor !== undefined ? (
                  <div className="flex justify-center pt-1">
                    <Button type="button" variant="secondary" size="xs" disabled={loading} onClick={() => void runSearch(submitted, result.nextCursor!, true)}>
                      {t("history_load_more")}
                    </Button>
                  </div>
                ) : null}
              </section>
            ) : (
              <section className="space-y-2">
                <div className="text-xs font-medium text-muted-foreground">{t("history_episodes")}</div>
                {result && result.episodes.length > 0 ? (
                  <div className="divide-y divide-border/70 border-t border-border/70">
                    {result.episodes.map((ep) => {
                      const key = `ep:${ep.from}:${ep.until}`;
                      const openTurns = expanded[key];
                      const spanEnd = Math.min(ep.until, ep.from + 20);
                      return (
                        <div key={key} className="space-y-1.5 py-2.5">
                          <div className="flex items-center justify-between gap-2">
                            <StatusBadge tone="idle" className="covel-tabular">{t("history_episode_range", { names: `${ep.from + 1}-${ep.until}` })}</StatusBadge>
                            <Button
                              type="button"
                              variant="ghost"
                              size="xs"
                              loading={expandingKey === key}
                              disabled={expandingKey === key}
                              onClick={() => void toggleExpand(key, ep.from, spanEnd)}
                            >
                              {expandingKey !== key ? (openTurns ? <ChevronUp className="size-3.5" aria-hidden="true" /> : <ChevronDown className="size-3.5" aria-hidden="true" />) : null}
                              <span>{t(openTurns ? "history_collapse" : "history_expand")}</span>
                            </Button>
                          </div>
                          <p className="whitespace-pre-wrap text-xs leading-relaxed text-foreground/90">{ep.text}</p>
                          {openTurns ? (
                            <>
                              {renderExpanded(openTurns)}
                              {openTurns.length > 0 && openTurns.at(-1)!.turn + 1 < ep.until ? (
                                <div className="flex justify-center pt-1">
                                  <Button
                                    type="button"
                                    variant="secondary"
                                    size="xs"
                                    disabled={expandingKey === key}
                                    onClick={() => {
                                      const nextFrom = openTurns.at(-1)!.turn + 1;
                                      void loadExpandRange(key, nextFrom, Math.min(ep.until, nextFrom + 20), true);
                                    }}
                                  >
                                    {t("history_load_more")}
                                  </Button>
                                </div>
                              ) : null}
                            </>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                ) : !loading ? (
                  <EmptyState icon={<BookOpen aria-hidden="true" />} title={t("history_no_episodes")} />
                ) : null}
              </section>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
