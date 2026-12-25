import type { Json, Result } from "#kernel";
import { GitBranch, Plus } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { postApi, streamGameEvents, withLanguage, type ScreenEvent, type ViewsEvent } from "@/api/client.ts";
import { PanelSection, SettingRow, StatusBadge, SurfaceCard } from "@/components/patterns.tsx";
import { SchemaForm } from "@/components/SchemaForm.tsx";
import type { SchemaFormHandle } from "@/components/schema-form-types.ts";
import { Alert } from "@/components/ui/alert.tsx";
import { Button } from "@/components/ui/button.tsx";
import { ScrollArea } from "@/components/ui/scroll-area.tsx";
import { Separator } from "@/components/ui/separator.tsx";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet.tsx";
import { Switch } from "@/components/ui/switch.tsx";
import { cn } from "@/lib/utils";
import { useApp } from "@/state/app.tsx";
import { useToast } from "@/state/toast.tsx";
import { PortraitsPanel } from "./PortraitsPanel.tsx";
import { ProposalPanel } from "./ProposalPanel.tsx";
import { SavesPanel } from "./SavesPanel.tsx";

/**
 * Right-side Game Settings Sheet (Slice 4):
 * Per-game player settings (`kernel@1/change.set`), story routes/branches (`kernel@1/goto`),
 * saved games (download/rename/delete via Tier 3 ConfirmDialog), portraits, proposals, and extensions/plugins.
 */
export default function GameSettingsSheet() {
  const { info, language, activeWorld, encodedGameId, gameSettingsOpen, activeGame, setGameSettingsOpen, refreshStart, t } = useApp();
  const { toast } = useToast();

  const shared = activeGame && activeGame.encodedId === encodedGameId ? activeGame : null;
  const [fallbackViews, setFallbackViews] = useState<ViewsEvent | null>(null);
  const [fallbackError, setFallbackError] = useState("");
  const [viewsRev, setViewsRev] = useState(0);
  const [savingSettings, setSavingSettings] = useState(false);
  const [settingsMsg, setSettingsMsg] = useState<{ text: string; problem?: boolean } | null>(null);
  const [mutatingKey, setMutatingKey] = useState<string | null>(null);
  const [actionErr, setActionErr] = useState("");

  const views = shared ? shared.views : fallbackViews;
  const viewsError = shared ? shared.error : fallbackError;

  const formRefs = useRef(new Map<string, { current: SchemaFormHandle | null }>());
  const refFor = (id: string) => {
    let ref = formRefs.current.get(id);
    if (!ref) {
      ref = { current: null };
      formRefs.current.set(id, ref);
    }
    return ref;
  };

  const gameId = useMemo(() => {
    if (!encodedGameId) return "";
    try { return decodeURIComponent(encodedGameId); } catch { return encodedGameId; }
  }, [encodedGameId]);

  const when = useMemo(
    () => new Intl.DateTimeFormat(language, { dateStyle: "short", timeStyle: "short" }),
    [language],
  );

  useEffect(() => {
    if (gameSettingsOpen) void refreshStart();
  }, [gameSettingsOpen, refreshStart]);

  // Reuse GameView's live views snapshot when available; fall back to a short-lived SSE read only if opened standalone.
  useEffect(() => {
    if (!gameSettingsOpen || !encodedGameId || shared) return;
    const ac = new AbortController();
    setFallbackError("");
    void streamGameEvents(
      encodedGameId,
      language,
      {
        onEvent(event: ScreenEvent) {
          if (event.type === "views") {
            setFallbackViews(event);
            ac.abort();
          } else if (event.type === "failed") {
            setFallbackError(event.error.message || t(event.error.code));
          }
        },
        onHttpError(err) {
          setFallbackError(err.failure.message || t(err.failure.code));
        },
      },
      ac.signal,
    );
    return () => ac.abort();
  }, [gameSettingsOpen, encodedGameId, language, viewsRev, shared, t]);

  const callGame = useCallback(
    async (
      name: string,
      input: Json,
      at?: number,
    ): Promise<{ ok: true; value: Json } | { ok: false; code: string; message: string }> => {
      if (shared) return shared.call(name, input, at);
      if (!encodedGameId) return { ok: false, code: "not_found", message: t("not_found") };
      const res = await postApi<Result>(withLanguage(`/games/${encodedGameId}/call`, language), {
        name,
        input,
        request: crypto.randomUUID(),
        ...(at !== undefined ? { seen: at } : {}),
      });
      if ("ok" in res && res.ok) {
        setViewsRev((n) => n + 1);
        return { ok: true, value: res.value };
      }
      const err = "error" in res ? res.error : { code: "unavailable", message: t("unavailable") };
      return { ok: false, code: err.code, message: err.message || t(err.code) };
    },
    [shared, encodedGameId, language, t],
  );

  if (!info || !encodedGameId) return null;

  const configurable = views
    ? info.plugins.filter(
        (p) => views.on.includes(p.id) && p.playerSettings?.properties && Object.keys(p.playerSettings.properties).length > 0,
      )
    : [];

  const availableExtensions = views && activeWorld
    ? activeWorld.extensions.filter((e) => !views.extensions.includes(e.id))
    : [];

  const handleSavePluginSettings = async () => {
    if (!views || savingSettings) return;
    setSettingsMsg(null);
    const setPayload: Record<string, Record<string, Json>> = {};
    for (const p of configurable) {
      const handle = formRefs.current.get(p.id)?.current;
      if (!handle) continue;
      const read = handle.read();
      if (!read.ok) {
        setSettingsMsg({ text: read.message, problem: true });
        return;
      }
      const initial = views.settings?.[p.id] ?? {};
      const changed: Record<string, Json> = {};
      for (const [k, v] of Object.entries(read.value)) {
        if (JSON.stringify(v) !== JSON.stringify(initial[k])) changed[k] = v;
      }
      if (Object.keys(changed).length > 0) setPayload[p.id] = changed;
    }
    if (Object.keys(setPayload).length === 0) {
      setSettingsMsg({ text: t("no_changes") });
      return;
    }
    setSavingSettings(true);
    const res = await callGame("kernel@1/change", { set: setPayload }, views.seen);
    setSavingSettings(false);
    if (res.ok) {
      toast({ title: t("saved"), variant: "success" });
      setGameSettingsOpen(false);
    } else {
      setSettingsMsg({ text: `${t(res.code)}${res.message && res.message !== t(res.code) ? `: ${res.message}` : ""}`, problem: true });
    }
  };

  const handleChangeAction = async (key: string, input: Json) => {
    if (!views || mutatingKey) return;
    setMutatingKey(key);
    setActionErr("");
    const res = await callGame("kernel@1/change", input, views.seen);
    setMutatingKey(null);
    if (res.ok) {
      toast({ title: t("saved"), variant: "success", durationMs: 2200 });
      setGameSettingsOpen(false);
    } else {
      setActionErr(res.message || t(res.code));
    }
  };

  const handleGotoBranch = async (seq: number) => {
    if (!views || mutatingKey) return;
    setMutatingKey(`branch:${seq}`);
    setActionErr("");
    const res = await callGame("kernel@1/goto", { step: seq }, views.seen);
    setMutatingKey(null);
    if (res.ok) {
      toast({ title: t("switch"), variant: "success", durationMs: 2200 });
      setGameSettingsOpen(false);
    } else {
      setActionErr(res.message || t(res.code));
    }
  };

  return (
    <Sheet open={gameSettingsOpen} onOpenChange={setGameSettingsOpen}>
      <SheetContent side="right" closeLabel={t("close")} className="w-[min(94vw,28rem)]">
        <SheetHeader>
          <SheetTitle>{t("adjust")}</SheetTitle>
          <SheetDescription className="covel-tabular truncate">
            {activeWorld ? `${activeWorld.title} \u00b7 ${gameId}` : gameId}
          </SheetDescription>
        </SheetHeader>

        <ScrollArea className="flex-1 px-4 py-4">
          <div className="space-y-6 pb-4">
            {viewsError ? <Alert variant="destructive">{viewsError}</Alert> : null}
            {actionErr ? <Alert variant="destructive">{actionErr}</Alert> : null}

            {/* Per-game player-editable plugin settings */}
            {views && configurable.length > 0 ? (
              <>
                <PanelSection title={t("plugin_settings")}>
                  <div className="space-y-3">
                    {configurable.map((p) => (
                      <SurfaceCard key={`${gameId}:${p.id}:${views.seen}`} className="space-y-2.5">
                        <strong className="text-sm font-semibold text-foreground">{p.title}</strong>
                        <SchemaForm
                          key={`${gameId}:${p.id}:${views.seen}`}
                          schema={p.playerSettings!}
                          values={views.settings?.[p.id] ?? {}}
                          labels={p.labels}
                          formRef={refFor(p.id)}
                        />
                      </SurfaceCard>
                    ))}
                  </div>
                  {settingsMsg ? (
                    <Alert variant={settingsMsg.problem ? "destructive" : "info"}>{settingsMsg.text}</Alert>
                  ) : null}
                  <div className="flex justify-end">
                    <Button variant="primary" size="sm" loading={savingSettings} onClick={() => void handleSavePluginSettings()}>
                      {t("save")}
                    </Button>
                  </div>
                </PanelSection>
                <Separator />
              </>
            ) : null}

            {/* Story routes / branches */}
            {views ? (
              <>
                <PanelSection title={t("branches")}>
                  {views.branches.length > 1 ? (
                    <div className="space-y-2">
                      {views.branches.map((b) => {
                        const formatted = (() => {
                          const d = new Date(b.time);
                          return Number.isNaN(d.getTime()) ? b.time : when.format(d);
                        })();
                        return (
                          <SurfaceCard
                            key={b.seq}
                            level={b.active ? "raised" : "surface"}
                            className={cn("space-y-1.5 py-2.5", b.active && "border-primary/60")}
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex items-center gap-1.5">
                                <GitBranch className="size-3.5 text-muted-foreground" aria-hidden="true" />
                                <strong className="covel-tabular text-xs font-semibold text-foreground">
                                  {t("turn", { count: b.turn })}
                                </strong>
                                {b.active ? <StatusBadge tone="active">{t("current")}</StatusBadge> : null}
                              </div>
                              <span className="covel-tabular text-xs text-muted-foreground">{formatted}</span>
                            </div>
                            {b.preview ? (
                              <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">{b.preview}</p>
                            ) : null}
                            {!b.active ? (
                              <div className="flex justify-end pt-0.5">
                                <Button
                                  variant="secondary"
                                  size="xs"
                                  loading={mutatingKey === `branch:${b.seq}`}
                                  onClick={() => void handleGotoBranch(b.seq)}
                                >
                                  {t("switch")}
                                </Button>
                              </div>
                            ) : null}
                          </SurfaceCard>
                        );
                      })}
                    </div>
                  ) : (
                    <p className="text-xs text-muted-foreground">{t("no_branches")}</p>
                  )}
                </PanelSection>
                <Separator />
              </>
            ) : null}

            {/* Saved games (world saves + removed-world saves) */}
            <SavesPanel gameId={gameId} onCloseSheet={() => setGameSettingsOpen(false)} />

            {/* Portraits (D5 assets, private mode) */}
            {views && !info.publicMode ? (
              <>
                <Separator />
                <PortraitsPanel
                  gameId={gameId}
                  hasScene={views.on.includes("official.scene")}
                  seen={views.seen}
                  onCall={callGame}
                  onDone={() => setGameSettingsOpen(false)}
                />
              </>
            ) : null}

            {/* Wish / Proposals */}
            {views && views.canPropose ? (
              <>
                <Separator />
                <ProposalPanel
                  gameId={gameId}
                  seen={views.seen}
                  onCall={callGame}
                  onDone={() => setGameSettingsOpen(false)}
                />
              </>
            ) : null}

            {/* World extensions & active plugin switches */}
            {views && views.main ? (
              <>
                {availableExtensions.length > 0 ? (
                  <>
                    <Separator />
                    <PanelSection title={t("extensions")}>
                      <div className="divide-y divide-border/70">
                        {availableExtensions.map((ext) => (
                          <SettingRow
                            key={ext.id}
                            label={ext.title}
                            description={ext.problem || ext.summary}
                            control={
                              <Button
                                variant="secondary"
                                size="xs"
                                disabled={Boolean(ext.problem) || mutatingKey !== null}
                                loading={mutatingKey === `ext:${ext.id}`}
                                onClick={() => void handleChangeAction(`ext:${ext.id}`, { extension: ext.id })}
                              >
                                <Plus aria-hidden="true" />
                                {t("add")}
                              </Button>
                            }
                          />
                        ))}
                      </div>
                    </PanelSection>
                  </>
                ) : null}

                <Separator />
                <PanelSection title={t("plugins")}>
                  <div className="divide-y divide-border/70">
                    {info.plugins
                      .filter((p) => p.id !== views.main)
                      .map((p) => {
                        const checked = views.on.includes(p.id);
                        return (
                          <SettingRow
                            key={p.id}
                            label={p.title}
                            description={p.problem || p.summary}
                            htmlFor={`game-plugin-${p.id}`}
                            control={
                              <Switch
                                id={`game-plugin-${p.id}`}
                                checked={checked}
                                disabled={mutatingKey !== null}
                                aria-label={p.title}
                                onCheckedChange={() =>
                                  void handleChangeAction(`plugin:${p.id}`, checked ? { off: [p.id] } : { on: [p.id] })
                                }
                              />
                            }
                          />
                        );
                      })}
                  </div>
                </PanelSection>
              </>
            ) : null}
          </div>
        </ScrollArea>
      </SheetContent>
    </Sheet>
  );
}
