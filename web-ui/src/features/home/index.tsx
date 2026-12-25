import { ArrowRight, Compass, Languages, Pencil, Play, Sparkles, Upload, Wand2 } from "lucide-react";
import { Suspense, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { playerDefaultsPayload, postApi } from "@/api/client.ts";
import { ErrorBoundary } from "@/components/ErrorBoundary.tsx";
import { Alert } from "@/components/ui/alert.tsx";
import { Button } from "@/components/ui/button.tsx";
import { ScrollArea } from "@/components/ui/scroll-area.tsx";
import { useRetryableLazy } from "@/hooks/use-retryable-lazy.ts";
import { defaultReady, GettingReady, readyPayload, type ReadyDraft } from "./GettingReady.tsx";
import { SavesSection } from "./SavesSection.tsx";
import { WorldSelector } from "./WorldSelector.tsx";
import type { AuthorMode } from "@/features/world-author/index.tsx";
import { useApp } from "@/state/app.tsx";
import { useToast } from "@/state/toast.tsx";

const loadWorldAuthor = () => import("@/features/world-author/index.tsx");
const loadWorldEditor = () => import("@/features/world-editor/index.tsx");

function readGuideDismissed(): boolean {
  try {
    return localStorage.getItem("modelGuideDismissed") === "1";
  } catch {
    return false;
  }
}

export default function HomeView() {
  const { info, language, activeWorld, modelLost, setLookingAt, openSettings, navigateGame, refreshStart, t } = useApp();
  const { toast } = useToast();

  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [guideDismissed, setGuideDismissed] = useState<boolean>(readGuideDismissed);
  const [authorMode, setAuthorMode] = useState<AuthorMode | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [authorRetry, setAuthorRetry] = useState(0);
  const [editorRetry, setEditorRetry] = useState(0);

  const WorldAuthorDialog = useRetryableLazy(loadWorldAuthor, authorRetry);
  const WorldEditorDialog = useRetryableLazy(loadWorldEditor, editorRetry);
  const reloadPage = () => window.location.reload();

  const [readyState, setReadyState] = useState<{ forWorld: string; draft: ReadyDraft } | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const startingRef = useRef(false);
  const restoringRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const world = activeWorld ?? info?.worlds[0];
  const worldId = world?.id;
  const currentReady = world
    ? readyState && readyState.forWorld === world.id
      ? readyState.draft
      : defaultReady(world)
    : null;

  useEffect(() => {
    delete document.documentElement.dataset.state;
  }, []);

  const knownWorlds = useMemo(() => new Set(info?.worlds.map((w) => w.id) ?? []), [info?.worlds]);

  const visibleGames = useMemo(() => {
    if (!info) return [];
    if (!world) return info.games;
    return info.games.filter((g) => g.world === world.id || g.world === null || !knownWorlds.has(g.world));
  }, [info, world, knownWorlds]);

  const latestForWorld = useMemo(
    () => (world ? visibleGames.find((g) => g.world === world.id) : undefined),
    [visibleGames, world],
  );

  if (!info) return null;

  const canSetupModels = info.canEditModels || (info.publicModels?.allowed.length ?? 0) > 0;
  const showModelGuide = !info.modelConfigError && !info.hasModel && info.canEditModels && !guideDismissed;
  const showNoModelBar = !info.modelConfigError && !info.hasModel && !showModelGuide;
  const canAuthor = Boolean(info.canAuthorWorlds && !info.publicMode);
  const canEditWorld = Boolean(canAuthor && world?.editable);

  const handleSelectWorld = (nextId: string) => {
    if (nextId === worldId) return;
    setReadyState(null);
    setStartError(null);
    setLookingAt(nextId);
  };

  const handleDismissGuide = () => {
    try {
      localStorage.setItem("modelGuideDismissed", "1");
    } catch {}
    setGuideDismissed(true);
  };

  const handleStartNew = async () => {
    if (!world || !currentReady || world.problem || startingRef.current || restoringRef.current) return;
    startingRef.current = true;
    setStarting(true);
    setStartError(null);
    try {
      const defaults = playerDefaultsPayload(info.plugins);
      const res = await postApi<{ id: string }>("/games", {
        world: world.id,
        language,
        ...readyPayload(world, currentReady),
        ...(defaults ? { settings: defaults } : {}),
      });
      if (!mountedRef.current) return;
      if ("ok" in res && !res.ok) {
        const msg = t(res.error.code);
        setStartError(msg);
        toast({ title: msg, description: res.error.message, variant: "destructive" });
        return;
      }
      await refreshStart();
      if (!mountedRef.current) return;
      navigateGame((res as { id: string }).id);
    } finally {
      startingRef.current = false;
      if (mountedRef.current) setStarting(false);
    }
  };

  const handleFileSelected = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || restoringRef.current || startingRef.current) return;
    restoringRef.current = true;
    setRestoring(true);
    setRestoreError(null);
    try {
      const result = await postApi<{ id: string }>("/restore", file);
      if (!mountedRef.current) return;
      if ("id" in result) {
        toast({ title: t("open_save"), variant: "success" });
        await refreshStart();
        if (!mountedRef.current) return;
        navigateGame(result.id);
      } else {
        const code = result.error.code === "invalid_input" ? "invalid_save" : result.error.code;
        setRestoreError(t(code));
      }
    } finally {
      restoringRef.current = false;
      if (mountedRef.current) setRestoring(false);
    }
  };

  const handleWorldMutated = async (targetId: string) => {
    setReadyState(null);
    await refreshStart();
    setLookingAt(targetId);
  };

  return (
    <ScrollArea data-slot="home" className="anim-view-swap flex-1">
      <div
        data-slot="home-view"
        data-ui="react"
        className="home mx-auto flex w-full max-w-5xl flex-col gap-5 px-4 py-5 sm:px-8 sm:py-7"
      >
        <input
          ref={fileInputRef}
          type="file"
          accept=".json,application/json"
          className="sr-only"
          aria-label={t("open_save")}
          onChange={(e) => void handleFileSelected(e)}
        />

        {/* Contextual Model / Configuration Status Banners */}
        {info.modelConfigError ? (
          <Alert
            variant="destructive"
            data-slot="model-config-error"
            className="flex-col bg-card/92 backdrop-blur-md sm:flex-row sm:items-center"
            title={t("models")}
            action={
              <Button variant="secondary" size="sm" onClick={() => openSettings(true)}>
                {t("settings")}
              </Button>
            }
          >
            {info.modelConfigError}
          </Alert>
        ) : showModelGuide ? (
          <Alert
            variant="info"
            data-slot="model-guide"
            className="flex-col bg-card/90 backdrop-blur-md sm:flex-row sm:items-center"
            title={t("model_guide_title")}
            action={
              <div className="flex flex-wrap items-center gap-1.5 pt-1 sm:pt-0">
                <Button variant="primary" size="sm" onClick={() => openSettings(true)}>
                  {t("setup_models")}
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  data-slot="onboarding-trigger"
                  onClick={() => window.dispatchEvent(new Event("covel:open-onboarding"))}
                >
                  <Compass aria-hidden="true" />
                  {t("onboarding_open")}
                </Button>
                <Button variant="ghost" size="sm" onClick={handleDismissGuide}>
                  {t("model_guide_dismiss")}
                </Button>
              </div>
            }
          >
            {t("model_guide_body")}
          </Alert>
        ) : showNoModelBar ? (
          <Alert
            variant={modelLost ? "warning" : "info"}
            data-slot="no-model-banner"
            className="flex-col bg-card/90 backdrop-blur-md sm:flex-row sm:items-center"
            action={
              canSetupModels ? (
                <Button variant="secondary" size="sm" onClick={() => openSettings(true)}>
                  {t("setup_models")}
                </Button>
              ) : undefined
            }
          >
            {t(modelLost ? "session_model_lost" : "no_model")}
          </Alert>
        ) : null}

        {/* Editorial Hero Showcase */}
        {world ? (
          <section
            aria-labelledby="home-world-heading"
            data-slot="home-hero"
            className="hero relative overflow-hidden rounded-lg border border-border bg-card/85 shadow-[var(--card-shadow)] backdrop-blur-md"
          >
            <div className="relative flex flex-col gap-4 p-5 sm:p-6">
              <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between lg:gap-7">
                <div className="min-w-0 flex-1 space-y-2.5">
                  <h1
                    id="home-world-heading"
                    className="font-display text-2xl font-semibold tracking-tight text-foreground sm:text-3xl"
                  >
                    {world.title}
                  </h1>
                  {world.summary ? (
                    <p className="max-w-2xl text-sm leading-relaxed text-muted-foreground sm:text-[0.9375rem]">
                      {world.summary}
                    </p>
                  ) : null}
                </div>

                {world.cover ? (
                  <div className="hidden aspect-[16/10] w-64 shrink-0 overflow-hidden rounded-md border border-border bg-secondary shadow-[var(--card-shadow)] lg:block">
                    <img
                      key={`card-${world.cover}`}
                      src={`/worlds/${world.cover}`}
                      alt=""
                      className="anim-backdrop size-full object-cover"
                    />
                  </div>
                ) : null}
              </div>

              {world.problem ? (
                <Alert variant="destructive" data-slot="world-problem">
                  {world.problem}
                </Alert>
              ) : null}

              {startError ? (
                <Alert variant="destructive" data-slot="start-error">
                  {startError}
                </Alert>
              ) : null}

              {/* Primary 2-click CTAs + secondary pack actions */}
              <div className="flex flex-wrap items-center gap-2.5">
                {latestForWorld ? (
                  <>
                    <Button
                      variant="primary"
                      size="lg"
                      disabled={starting || restoring}
                      onClick={() => navigateGame(latestForWorld.id)}
                    >
                      <ArrowRight aria-hidden="true" />
                      {t("continue_latest")}
                    </Button>
                    <Button
                      variant="secondary"
                      size="lg"
                      disabled={Boolean(world.problem) || restoring}
                      loading={starting}
                      onClick={() => void handleStartNew()}
                    >
                      <Play aria-hidden="true" />
                      {t("new_game")}
                    </Button>
                  </>
                ) : (
                  <Button
                    variant="primary"
                    size="lg"
                    disabled={Boolean(world.problem) || restoring}
                    loading={starting}
                    onClick={() => void handleStartNew()}
                  >
                    <Play aria-hidden="true" />
                    {t("enter")}
                  </Button>
                )}

                <Button
                  variant="outline"
                  size="md"
                  disabled={starting}
                  loading={restoring}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Upload aria-hidden="true" />
                  {t("open_save")}
                </Button>

                {!showModelGuide ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    data-slot="onboarding-trigger"
                    onClick={() => window.dispatchEvent(new Event("covel:open-onboarding"))}
                  >
                    <Compass aria-hidden="true" />
                    {t("onboarding_open")}
                  </Button>
                ) : null}

                {canAuthor ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <Button variant="outline" size="md" onClick={() => setAuthorMode("create")}>
                      <Sparkles aria-hidden="true" />
                      {t("author_create")}
                    </Button>
                    {canEditWorld ? (
                      <>
                        <Button variant="outline" size="md" onClick={() => setEditorOpen(true)}>
                          <Pencil aria-hidden="true" />
                          {t("editor_open")}
                        </Button>
                        <Button variant="ghost" size="sm" onClick={() => setAuthorMode("revise")}>
                          <Wand2 aria-hidden="true" />
                          {t("author_revise")}
                        </Button>
                        <Button variant="ghost" size="sm" onClick={() => setAuthorMode("translate")}>
                          <Languages aria-hidden="true" />
                          {t("author_translate")}
                        </Button>
                      </>
                    ) : null}
                  </div>
                ) : null}
              </div>

              {/* Collapsed Getting Ready customizer */}
              {currentReady ? (
                <GettingReady
                  key={worldId}
                  world={world}
                  info={info}
                  value={currentReady}
                  onChange={(draft) => setReadyState({ forWorld: world.id, draft })}
                />
              ) : null}
            </div>
          </section>
        ) : null}

        {/* World Selector Cards */}
        <WorldSelector worlds={info.worlds} selectedId={worldId} onSelect={handleSelectWorld} />

        {/* Saved Games + Removed-world Saves + Restore */}
        <SavesSection
          games={visibleGames}
          allGames={info.games}
          knownWorlds={knownWorlds}
          publicMode={Boolean(info.publicMode)}
          busy={starting}
          restoring={restoring}
          restoreError={restoreError}
          onOpenRestore={() => fileInputRef.current?.click()}
        />

        {/* Lazy-loaded Author & Editor Dialogs with local focus-trapped error recovery */}
        {authorMode ? (
          <ErrorBoundary
            overlay
            resetKey={`world-author:${authorMode}`}
            title={t("error_boundary_title")}
            description={t("unavailable")}
            detailsLabel={t("developer")}
            resetLabel={t("error_boundary_reset")}
            refreshLabel={t("debug_refresh")}
            closeLabel={t("close")}
            onReset={() => setAuthorRetry((n) => n + 1)}
            onAutoReset={() => setAuthorRetry((n) => n + 1)}
            onClose={() => {
              setAuthorRetry((n) => n + 1);
              setAuthorMode(null);
            }}
            onRefresh={reloadPage}
          >
            <Suspense fallback={null}>
              <WorldAuthorDialog
                open
                mode={authorMode}
                world={world}
                onOpenChange={(nextOpen) => {
                  if (!nextOpen) setAuthorMode(null);
                }}
                onDone={handleWorldMutated}
              />
            </Suspense>
          </ErrorBoundary>
        ) : null}

        {editorOpen && world ? (
          <ErrorBoundary
            overlay
            resetKey={`world-editor:${world.id}`}
            title={t("error_boundary_title")}
            description={t("unavailable")}
            detailsLabel={t("developer")}
            resetLabel={t("error_boundary_reset")}
            refreshLabel={t("debug_refresh")}
            closeLabel={t("close")}
            onReset={() => setEditorRetry((n) => n + 1)}
            onAutoReset={() => setEditorRetry((n) => n + 1)}
            onClose={() => {
              setEditorRetry((n) => n + 1);
              setEditorOpen(false);
            }}
            onRefresh={reloadPage}
          >
            <Suspense fallback={null}>
              <WorldEditorDialog
                open
                world={world}
                onOpenChange={setEditorOpen}
                onSaved={handleWorldMutated}
              />
            </Suspense>
          </ErrorBoundary>
        ) : null}
      </div>
    </ScrollArea>
  );
}
