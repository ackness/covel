import { ArrowRight, ChevronDown, ChevronLeft, ChevronRight, Compass, Copy, Languages, Palette, Pause, Pencil, Play, Puzzle, Sparkles, Trash2, Upload, Wand2 } from "lucide-react";
import { Suspense, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { playerDefaultsPayload, postApi, withLanguage } from "@/api/client.ts";
import { ErrorBoundary } from "@/components/ErrorBoundary.tsx";
import { ExternalProjectLinks } from "@/components/ExternalLinks.tsx";
import { Alert } from "@/components/ui/alert.tsx";
import { Button } from "@/components/ui/button.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu.tsx";
import { ScrollArea } from "@/components/ui/scroll-area.tsx";
import { useRetryableLazy } from "@/hooks/use-retryable-lazy.ts";
import { worldHasLanguage } from "@/lib/headless.ts";
import { clearPublicModelFeedback, hasRawStoredPublicModel, rehydratePublicModel } from "@/lib/public-model-store.ts";
import type { AuthorMode } from "@/features/world-author/index.tsx";
import { useApp } from "@/state/app.tsx";
import { useConfirm } from "@/components/ConfirmDialog.tsx";
import { useOverlayCount } from "@/state/overlays.tsx";
import { useToast } from "@/state/toast.tsx";
import { defaultReady, GettingReady, readyPayload, type ReadyDraft } from "./GettingReady.tsx";
import { SavesSection } from "./SavesSection.tsx";
import { WorldSelector } from "./WorldSelector.tsx";

const SLIDE_INTERVAL_MS = 7000;
const loadWorldAuthor = () => import("@/features/world-author/index.tsx");
const loadWorldEditor = () => import("@/features/world-editor/index.tsx");

function readGuideDismissed(): boolean {
  try { return localStorage.getItem("modelGuideDismissed") === "1"; } catch { return false; }
}

const openOnboarding = () => { window.dispatchEvent(new Event("covel:open-onboarding")); };

export default function HomeView() {
  const { info, language, activeWorld, activeTheme, modelLost, setLookingAt, openSettings, clearModelLost, navigateGame, navigateStudio, refreshStart, t } = useApp();
  const { confirm } = useConfirm();
  const { toast } = useToast();
  const openOverlays = useOverlayCount();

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
  const [slidePos, setSlidePos] = useState<{ forWorld: string; index: number }>({ forWorld: "", index: 0 });
  const [slideChosen, setSlideChosen] = useState<boolean | null>(null);
  const [reducedMotion] = useState(() => typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches));
  const galleryControlsRef = useRef<HTMLDivElement | null>(null);
  const incomingImgRef = useRef<HTMLImageElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const startingRef = useRef(false);
  const restoringRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const world = activeWorld ?? info?.worlds[0];
  const worldId = world?.id;
  const slides = useMemo(() => {
    const out: string[] = [];
    if (world?.cover) out.push(world.cover);
    for (const img of world?.gallery ?? []) if (!out.includes(img)) out.push(img);
    return out;
  }, [world?.cover, world?.gallery]);
  const slideIndex = worldId && slidePos.forWorld === worldId && slidePos.index < slides.length ? slidePos.index : 0;
  const currentSlide = slides[slideIndex] ?? world?.cover;
  const slidePlaying = slideChosen ?? !reducedMotion;
  const slideAutoActive = Boolean(worldId && slides.length > 1 && slidePlaying && !reducedMotion && openOverlays === 0 && !starting && !restoring);

  const [shownSlide, setShownSlide] = useState<string | undefined>(() => currentSlide);
  const [readySlide, setReadySlide] = useState<string | null>(null);
  const prevSlideRef = useRef<string | undefined>(currentSlide);
  const isSlideTransitioning = Boolean(shownSlide && currentSlide && shownSlide !== currentSlide);

  useEffect(() => {
    if (!currentSlide) return;
    if (!shownSlide) {
      setShownSlide(currentSlide);
      prevSlideRef.current = currentSlide;
      return;
    }
    if (prevSlideRef.current && prevSlideRef.current !== currentSlide) {
      if (readySlide === prevSlideRef.current) setShownSlide(prevSlideRef.current);
      setReadySlide(null);
    }
    prevSlideRef.current = currentSlide;
  }, [currentSlide, shownSlide, readySlide]);

  useEffect(() => {
    if (!currentSlide || !shownSlide || currentSlide === shownSlide) return;
    if (reducedMotion) {
      setShownSlide(currentSlide);
      setReadySlide(null);
      return;
    }
    const img = incomingImgRef.current;
    if (img?.complete && img.naturalWidth > 0) {
      const raf = window.requestAnimationFrame(() => setReadySlide(currentSlide));
      return () => window.cancelAnimationFrame(raf);
    }
  }, [currentSlide, shownSlide, reducedMotion]);

  useEffect(() => {
    if (!currentSlide || slides.length < 2) return;
    const el = galleryControlsRef.current;
    if (!el || getComputedStyle(el).display === "none") return;
    for (const delta of [1, -1]) {
      const neighbor = slides[(slideIndex + delta + slides.length) % slides.length];
      if (neighbor && neighbor !== currentSlide) {
        const img = new Image();
        img.src = `/worlds/${neighbor}`;
      }
    }
  }, [currentSlide, slideIndex, slides, activeTheme]);

  useEffect(() => {
    if (!slideAutoActive || !worldId) return;
    const id = window.setTimeout(() => {
      const el = galleryControlsRef.current;
      if (document.hidden || !el || getComputedStyle(el).display === "none") return;
      setSlidePos({ forWorld: worldId, index: (slideIndex + 1) % slides.length });
    }, SLIDE_INTERVAL_MS);
    return () => window.clearTimeout(id);
  }, [slideAutoActive, worldId, slideIndex, slides.length, activeTheme]);

  const jumpSlide = (nextIndex: number) => {
    if (!worldId || slides.length < 2) return;
    setSlideChosen(false);
    setSlidePos({ forWorld: worldId, index: (nextIndex + slides.length) % slides.length });
  };
  const stepSlide = (delta: number) => jumpSlide(slideIndex + delta);
  const currentReady = world
    ? readyState && readyState.forWorld === world.id
      ? readyState.draft
      : defaultReady(world)
    : null;

  useEffect(() => { delete document.documentElement.dataset.state; }, []);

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
  const hasStoredKey = Boolean(info.publicMode && hasRawStoredPublicModel());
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
    try { localStorage.setItem("modelGuideDismissed", "1"); } catch {}
    setGuideDismissed(true);
  };

  const handleStartNew = async () => {
    if (!world || !currentReady || world.problem || startingRef.current || restoringRef.current) return;
    startingRef.current = true;
    setStarting(true);
    setStartError(null);
    try {
      if (info.publicMode) {
        const status = await rehydratePublicModel(language);
        if (!mountedRef.current) return;
        if (status === "failed" && !modelLost) {
          await refreshStart();
          if (!mountedRef.current) return;
          toast({ title: t("session_model_lost"), variant: "warning" });
          return;
        }
      }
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
      if (info.publicMode) {
        await rehydratePublicModel(language);
        if (!mountedRef.current) return;
      }
      const result = await postApi<{ id: string; missingAssets?: number }>("/restore", file);
      if (!mountedRef.current) return;
      if ("id" in result) {
        if (result.missingAssets) toast({ title: t("open_save"), description: t("missing_assets", { count: result.missingAssets }), variant: "warning" });
        else toast({ title: t("open_save"), variant: "success" });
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

  const openStudio = async (payload: { kind?: "world" | "theme" | "plugin"; mode: "blank" | "edit" | "clone"; sourceSlug?: string }) => {
    if (starting) return;
    setStarting(true);
    setStartError(null);
    try {
      const res = await postApi<{ id: string }>("/studio", { kind: payload.kind ?? "world", ...payload, language });
      if (!mountedRef.current) return;
      if ("id" in res) { await refreshStart(); navigateStudio(res.id); }
      else setStartError(res.error.message || t(res.error.code));
    } finally { if (mountedRef.current) setStarting(false); }
  };

  const removeStudio = async (sid: string) => {
    await postApi(`/studio/${encodeURIComponent(sid)}/remove`, null);
    if (mountedRef.current) await refreshStart();
  };

  const removeWorld = async (target: { id: string; title: string }) => {
    const ok = await confirm({
      title: `${t("delete")}: ${target.title}`,
      description: t("delete_world_confirm"),
      confirmLabel: t("delete"),
      cancelLabel: t("cancel"),
      variant: "destructive",
    });
    if (!ok) return;
    setStartError(null);
    const res = await postApi<{ ok: true; id: string; reloadFailed?: boolean; reloadError?: string }>(withLanguage(`/worlds/${encodeURIComponent(target.id)}/remove`, language), null);
    if (!mountedRef.current) return;
    if ("ok" in res && res.ok) {
      setReadyState(null);
      await refreshStart();
      toast(
        res.reloadFailed
          ? { title: t("studio_saved_reload_failed"), description: res.reloadError || target.title, variant: "warning", durationMs: 7000 }
          : { title: t("world_deleted", { names: target.title }), variant: "success" },
      );
    } else if ("error" in res) {
      setStartError(res.error.message || t(res.error.code));
    }
  };

  return (
    <ScrollArea data-slot="home" className="anim-view-swap flex-1">
      {/* L0: Full-bleed atmospheric selected-world backdrop with load-gated 650ms crossfade */}
      {currentSlide ? (
        <div aria-hidden="true" data-slot="home-backdrop" className="covel-home-backdrop pointer-events-none">
          <img
            key={`base-${shownSlide ?? currentSlide}`}
            src={`/worlds/${shownSlide ?? currentSlide}`}
            alt=""
            className="absolute inset-0 size-full object-cover"
          />
          {isSlideTransitioning ? (
            <img
              ref={incomingImgRef}
              key={`in-${currentSlide}`}
              src={`/worlds/${currentSlide}`}
              alt=""
              data-state={reducedMotion ? "ready" : readySlide === currentSlide ? "entering" : "loading"}
              onLoad={() => {
                if (reducedMotion) {
                  setShownSlide(currentSlide);
                  setReadySlide(null);
                } else {
                  window.requestAnimationFrame(() => setReadySlide(currentSlide));
                }
              }}
              onError={() => {
                setShownSlide(currentSlide);
                setReadySlide(null);
              }}
              onAnimationEnd={() => {
                setShownSlide(currentSlide);
                setReadySlide(null);
              }}
              className="covel-home-slide absolute inset-0 size-full object-cover"
            />
          ) : null}
          <div className="covel-home-backdrop-scrim" />
        </div>
      ) : null}

      <div data-slot="home-view" data-ui="react" className="home covel-home-view">
        <input
          ref={fileInputRef}
          type="file"
          accept=".json,application/json"
          className="sr-only"
          aria-label={t("open_save")}
          onChange={(e) => void handleFileSelected(e)}
        />

        {/* L1: Whisper status pill & quiet top utility actions */}
        <header data-slot="home-status" className="covel-home-status">
          <div className="flex min-w-[min(100%,18rem)] flex-1 flex-wrap items-center gap-2">
            {info.modelConfigError ? (
              <Alert
                variant="destructive"
                data-slot="model-config-error"
                className="w-full flex-col bg-card/92 backdrop-blur-md sm:flex-row sm:items-center"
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
              <div data-slot="model-guide" role="status" title={t("model_guide_body")} className="covel-home-pill">
                <span className="min-w-0 text-xs font-medium text-foreground">{t("model_guide_title")}</span>
                <div className="flex shrink-0 flex-wrap items-center gap-1">
                  <Button variant="primary" size="xs" onClick={() => openSettings(true)}>
                    {t("setup_models")}
                  </Button>
                  <Button variant="secondary" size="xs" data-slot="onboarding-trigger" onClick={openOnboarding}>
                    <Compass aria-hidden="true" />
                    {t("onboarding_open")}
                  </Button>
                  <Button variant="ghost" size="xs" onClick={handleDismissGuide}>
                    {t("model_guide_dismiss")}
                  </Button>
                </div>
              </div>
            ) : showNoModelBar ? (
              <div data-slot="no-model-banner" role="status" className="covel-home-pill">
                <span className="min-w-0 text-xs text-muted-foreground">
                  {t(modelLost ? "session_model_lost" : canSetupModels ? "no_model_ui" : "no_model_demo")}
                </span>
                <div className="flex shrink-0 flex-wrap items-center gap-1">
                  {canSetupModels ? (
                    <Button variant="secondary" size="xs" onClick={() => openSettings(true)}>
                      {t("setup_models")}
                    </Button>
                  ) : null}
                  {hasStoredKey && (modelLost || !canSetupModels) ? (
                    <Button
                      variant="ghost"
                      size="xs"
                      onClick={() => void clearPublicModelFeedback({ clearModelLost, refreshStart, toast, t, isMounted: () => mountedRef.current })}
                    >
                      {t("public_model_clear")}
                    </Button>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-1">
            <ExternalProjectLinks size="icon-sm" className="sm:hidden" />
            <Button variant="ghost" size="xs" disabled={starting} loading={restoring} onClick={() => fileInputRef.current?.click()}>
              <Upload aria-hidden="true" />
              {t("open_save")}
            </Button>
            {canAuthor ? (
              <>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="ghost" size="xs" disabled={starting}>
                      <Wand2 aria-hidden="true" />
                      {t("studio_new")}
                      <ChevronDown className="size-3 opacity-70" aria-hidden="true" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem onSelect={() => void openStudio({ kind: "world", mode: "blank" })}>
                      <Wand2 aria-hidden="true" />
                      {t("studio_new_world")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => void openStudio({ kind: "theme", mode: "blank" })}>
                      <Palette aria-hidden="true" />
                      {t("studio_new_theme")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => void openStudio({ kind: "plugin", mode: "blank" })}>
                      <Puzzle aria-hidden="true" />
                      {t("studio_new_plugin")}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
                <Button variant="ghost" size="xs" onClick={() => setAuthorMode("create")}>
                  <Sparkles aria-hidden="true" />
                  {t("author_create")}
                </Button>
              </>
            ) : null}
            {!showModelGuide ? (
              <Button variant="ghost" size="xs" data-slot="onboarding-trigger" onClick={openOnboarding}>
                <Compass aria-hidden="true" />
                {t("onboarding_open")}
              </Button>
            ) : null}
          </div>
        </header>

        {/* L2: Borderless Art-Directed Focal Hero Stage */}
        {world ? (
          <section aria-labelledby="home-world-heading" data-slot="home-hero" className="hero covel-home-hero">
            {world.cover ? (
              <div data-slot="home-hero-media" className="covel-home-hero-media">
                <img key={`card-${world.cover}`} src={`/worlds/${world.cover}`} alt="" className="anim-backdrop size-full object-cover" />
              </div>
            ) : null}

            <div data-slot="home-hero-body" className="covel-home-hero-body">
              <div key={`hero-${world.id}`} className="covel-home-hero-enter space-y-3">
                <h1
                  id="home-world-heading"
                  className="font-display text-4xl font-semibold tracking-tight text-foreground sm:text-5xl lg:text-[3.5rem] lg:leading-[1.12]"
                >
                  {world.title}
                </h1>
                {world.summary ? (
                  <p className="line-clamp-3 max-w-xl text-sm leading-relaxed text-foreground/80 sm:text-[0.98rem]">
                    {world.summary}
                  </p>
                ) : null}
                {world.cast && world.cast.length > 0 ? (
                  <div data-slot="home-cast" className="flex flex-wrap items-center gap-2 pt-1">
                    {world.cast.slice(0, 5).map((member) => (
                      <div
                        key={member.image}
                        data-slot="home-cast-item"
                        title={member.name}
                        className="group/cast relative h-14 w-12 overflow-hidden rounded-[var(--radius-sm)] border border-border/80 bg-secondary shadow-[var(--shadow-sm)]"
                      >
                        <img
                          src={`/worlds/${member.image}`}
                          alt={member.name}
                          loading="lazy"
                          className="size-full object-cover object-[50%_15%] transition-transform duration-[var(--dur-base)] ease-[var(--ease-out)] group-hover/cast:scale-105"
                        />
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>

              {world.problem ? (
                <Alert
                  variant="destructive"
                  data-slot="world-problem"
                  action={
                    info.canEditPermissions && world.plugins?.some((pid) => info.permissions.some((p) => p.id === pid && p.status !== "trusted")) ? (
                      <Button variant="secondary" size="xs" onClick={() => openSettings("permissions")}>
                        {t("permissions")}
                      </Button>
                    ) : undefined
                  }
                >
                  {world.problem}
                </Alert>
              ) : null}
              {startError ? <Alert variant="destructive" data-slot="start-error">{startError}</Alert> : null}
              {!worldHasLanguage(world.languages, language) ? (
                <Alert
                  variant="info"
                  className="items-center"
                  action={canEditWorld &&
                    <Button variant="secondary" size="xs" onClick={() => setAuthorMode("translate")}>
                      <Languages aria-hidden="true" />
                      {t("author_translate")}
                    </Button>
                  }
                >
                  {t("world_lang_mismatch", { names: world.languages?.join(", ") ?? "" })}
                </Alert>
              ) : null}

              <div className="flex flex-col gap-2 pt-1">
                <div className="flex flex-wrap items-center gap-2.5">
                  {latestForWorld ? (
                    <>
                      <Button variant="primary" size="lg" disabled={starting || restoring} onClick={() => navigateGame(latestForWorld.id)}>
                        <ArrowRight aria-hidden="true" />
                        {t("continue_latest")}
                      </Button>
                      <Button variant="secondary" size="lg" disabled={Boolean(world.problem) || restoring} loading={starting} onClick={() => void handleStartNew()}>
                        <Play aria-hidden="true" />
                        {t("new_game")}
                      </Button>
                    </>
                  ) : (
                    <Button variant="primary" size="lg" disabled={Boolean(world.problem) || restoring} loading={starting} onClick={() => void handleStartNew()}>
                      <Play aria-hidden="true" />
                      {t("enter")}
                    </Button>
                  )}
                  {!canEditWorld && canAuthor ? (
                    <Button variant="ghost" size="sm" disabled={starting} onClick={() => void openStudio({ mode: "clone", sourceSlug: world.id })}>
                      <Copy aria-hidden="true" />
                      {t("studio_clone")}
                    </Button>
                  ) : null}
                </div>

                {canEditWorld ? (
                  <div className="flex flex-wrap items-center gap-1 text-muted-foreground">
                    <Button variant="ghost" size="xs" disabled={starting} onClick={() => void openStudio({ mode: "edit", sourceSlug: world.id })}>
                      <Wand2 aria-hidden="true" />
                      {t("studio_edit")}
                    </Button>
                    <Button variant="ghost" size="xs" onClick={() => setEditorOpen(true)}>
                      <Pencil aria-hidden="true" />
                      {t("editor_open")}
                    </Button>
                    <Button variant="ghost" size="xs" onClick={() => setAuthorMode("translate")}>
                      <Languages aria-hidden="true" />
                      {t("author_translate")}
                    </Button>
                    <Button variant="ghost" size="xs" disabled={starting} onClick={() => void removeWorld(world)} className="text-destructive hover:bg-destructive/10 hover:text-destructive">
                      <Trash2 aria-hidden="true" />
                      {t("delete")}
                    </Button>
                  </div>
                ) : null}
              </div>

              {currentReady ? (
                <GettingReady
                  key={`ready-${worldId}`}
                  world={world}
                  info={info}
                  value={currentReady}
                  onChange={(draft) => setReadyState({ forWorld: world.id, draft })}
                />
              ) : null}
            </div>
          </section>
        ) : null}

        {/* L3: Clean Cinematic Poster Strip */}
        <WorldSelector
          worlds={info.worlds}
          selectedId={worldId}
          onSelect={handleSelectWorld}
          controls={
            slides.length > 1 ? (
              <div ref={galleryControlsRef} data-slot="home-gallery-controls" className="covel-home-gallery-controls">
                <button
                  type="button"
                  aria-label={t(slidePlaying ? "gallery_pause" : "gallery_play")}
                  title={t(slidePlaying ? "gallery_pause" : "gallery_play")}
                  aria-pressed={!slidePlaying}
                  onClick={() => setSlideChosen(!slidePlaying)}
                  className="covel-gallery-ctrl-btn"
                >
                  {slidePlaying ? <Pause className="size-3.5" aria-hidden="true" /> : <Play className="size-3.5" aria-hidden="true" />}
                </button>
                {slides.length <= 12 ? (
                  <div className="covel-gallery-dots">
                    {slides.map((slide, idx) => {
                      const active = idx === slideIndex;
                      return (
                        <button
                          key={slide}
                          type="button"
                          aria-label={t("gallery_slide", { count: idx + 1 })}
                          aria-current={active ? "true" : undefined}
                          onClick={() => jumpSlide(idx)}
                          className="covel-gallery-dot"
                        >
                          <span className="covel-gallery-dot-track">
                            {active ? (
                              <span
                                key={`${worldId}-${slideIndex}-${slideAutoActive ? "run" : "hold"}`}
                                data-running={slideAutoActive ? "true" : "false"}
                                className="covel-gallery-dot-fill"
                              />
                            ) : null}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                ) : null}
                <button
                  type="button"
                  aria-label={t("gallery_prev")}
                  title={t("gallery_prev")}
                  onClick={() => stepSlide(-1)}
                  className="covel-gallery-ctrl-btn"
                >
                  <ChevronLeft className="size-3.5" aria-hidden="true" />
                </button>
                <span className="covel-tabular px-1 text-xs" aria-live="off">
                  {slideIndex + 1} / {slides.length}
                </span>
                <button
                  type="button"
                  aria-label={t("gallery_next")}
                  title={t("gallery_next")}
                  onClick={() => stepSlide(1)}
                  className="covel-gallery-ctrl-btn"
                >
                  <ChevronRight className="size-3.5" aria-hidden="true" />
                </button>
              </div>
            ) : null
          }
        />

        {canAuthor && (info.studioSessions?.length ?? 0) > 0 ? (
          <section className="mx-auto flex w-full max-w-[var(--measure)] flex-wrap items-center gap-2 px-1">
            <span className="text-xs font-medium text-muted-foreground">{t("studio_drafts")}</span>
            {info.studioSessions!.map((s) => (
              <div key={s.id} className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card/80 px-2 py-1 text-xs">
                <span className="text-[11px] text-muted-foreground">{t(`studio_kind_${s.kind}`)}</span>
                <button type="button" onClick={() => navigateStudio(s.id)} className="cursor-pointer font-medium text-foreground hover:text-primary">{s.title}</button>
                <button type="button" aria-label={t("remove")} onClick={() => void removeStudio(s.id)} className="cursor-pointer text-muted-foreground hover:text-destructive"><Trash2 className="size-3" aria-hidden="true" /></button>
              </div>
            ))}
          </section>
        ) : null}

        {/* L4: Borderless Hairline Saves (omitted when 0 saves & no restore error) */}
        <SavesSection
          games={visibleGames}
          allGames={info.games}
          knownWorlds={knownWorlds}
          busy={starting}
          restoreError={restoreError}
        />

        {/* Lazy-loaded Author & Editor Dialogs */}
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
            onClose={() => { setAuthorRetry((n) => n + 1); setAuthorMode(null); }}
            onRefresh={reloadPage}
          >
            <Suspense fallback={null}>
              <WorldAuthorDialog
                open
                mode={authorMode}
                world={world}
                onOpenChange={(nextOpen) => { if (!nextOpen) setAuthorMode(null); }}
                onDone={handleWorldMutated}
                onOpenStudio={async (sid) => { await refreshStart(); navigateStudio(sid); }}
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
            onClose={() => { setEditorRetry((n) => n + 1); setEditorOpen(false); }}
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
