import { BookOpen, Compass, Moon, Settings, SlidersHorizontal, Sun } from "lucide-react";
import type { MouseEvent, ReactNode } from "react";
import { ExternalProjectLinks } from "@/components/ExternalLinks.tsx";
import { PublicNoticeBanner } from "@/components/PublicNoticeBanner.tsx";
import { IconButton } from "@/components/ui/button.tsx";
import { cn } from "@/lib/utils";
import { useApp } from "@/state/app.tsx";

export const isPlainClick = (e: MouseEvent<HTMLAnchorElement>) =>
  !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && e.button === 0;

/**
 * Persistent application chrome:
 * - Skip-to-main-content link for keyboard & screen-reader users
 * - World cover backdrop (smoothly faded, controlled by Theme Pack CSS)
 * - Quiet left navigation rail on desktop (`sm:flex`) and safe-area bottom bar on mobile (`sm:hidden`)
 * - Semantic `<main id="main-content">` landmark hosting the active feature view
 */
export function Shell({ children }: { children: ReactNode }) {
  const {
    info, activeWorld, encodedGameId, gameId, isStudio, notFound, activeGame, activeMode, dualMode, openOverlays, updateStatus,
    toggleMode, openSettings, setGameSettingsOpen, navigateHome, navigateGame, navigateStudio, t,
  } = useApp();
  const hasUpdate = updateStatus?.state === "available" || updateStatus?.state === "ready";
  const settingsLabel = hasUpdate && updateStatus.latestVersion
    ? `${t("settings")} - ${t(updateStatus.state === "ready" ? "update_ready" : "update_available", { names: updateStatus.latestVersion })}`
    : t("settings");
  const routeBlocked = Boolean(activeGame?.removed || (isStudio && info && !info.canAuthorWorlds));
  const inGame = encodedGameId !== null && !routeBlocked;
  const sessionId = (inGame ? gameId : null) ?? info?.games[0]?.id;
  const sessionHref = inGame && isStudio && encodedGameId ? `/#/studio/${encodedGameId}` : sessionId ? `/#/${encodeURIComponent(sessionId)}` : undefined;
  const openSession = () => {
    if (inGame && isStudio && gameId) navigateStudio(gameId);
    else if (sessionId) navigateGame(sessionId);
  };
  const isDark = activeMode === "dark";
  const modeLabel = isDark ? t("light_mode") : t("dark_mode");

  return (
    <div data-slot="shell" data-open-overlays={openOverlays} className="covel-shell relative flex h-dvh w-full overflow-hidden text-foreground">
      <a
        href="#main-content"
        onClick={(e) => {
          e.preventDefault();
          document.getElementById("main-content")?.focus();
        }}
        className="sr-only focus:not-sr-only focus:fixed focus:start-3 focus:top-3 focus:z-[var(--z-toast)] focus:rounded-md focus:border focus:border-primary focus:bg-popover focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-foreground focus:shadow-[var(--shadow-md)]"
      >
        {t("skip_to_content")}
      </a>

      {activeWorld?.cover ? (
        <div
          aria-hidden="true"
          data-slot="backdrop"
          className="backdrop covel-viewport-backdrop pointer-events-none fixed inset-0 z-[var(--z-base)] overflow-hidden"
        >
          <img
            key={activeWorld.cover}
            src={`/worlds/${activeWorld.cover}`}
            alt=""
            className="covel-backdrop-img anim-backdrop size-full object-cover"
          />
          <div className="covel-backdrop-scrim absolute inset-0" />
        </div>
      ) : null}

      {/* Desktop Left Navigation Rail */}
      <nav
        aria-label="Covel"
        data-slot="desktop-rail"
        className="relative z-[var(--z-topbar)] hidden w-16 shrink-0 flex-col items-center justify-between border-e border-border bg-[var(--rail-bg)] py-3 sm:flex"
      >
        <div className="flex flex-col items-center gap-2">
          <a
            href="/"
            aria-label="Covel"
            onClick={(e) => {
              if (isPlainClick(e)) {
                e.preventDefault();
                navigateHome();
              }
            }}
            className="mb-2 flex size-10 items-center justify-center rounded-md transition-transform duration-[var(--dur-fast)] ease-[var(--ease-out)] hover:scale-105 active:scale-95"
          >
            <img src="/icon.png" alt="" className="size-8 rounded-md object-contain" />
          </a>

          <RailLink href="/" active={!inGame && !notFound && !routeBlocked} onSelect={navigateHome} label={t("worlds")}>
            <Compass className="size-4.5" aria-hidden="true" />
          </RailLink>

          {sessionHref ? (
            <RailLink href={sessionHref} active={inGame} onSelect={openSession} label={t(isStudio ? "studio_title" : "session")}>
              <BookOpen className="size-4.5" aria-hidden="true" />
            </RailLink>
          ) : null}

          {inGame && !isStudio ? (
            <button
              type="button"
              onClick={() => setGameSettingsOpen(true)}
              aria-label={t("plugins")}
              title={t("plugins")}
              className="flex w-12 cursor-pointer flex-col items-center gap-1 rounded-md py-1.5 text-[11px] font-medium text-muted-foreground transition-[background-color,color,transform] duration-[var(--dur-fast)] hover:bg-accent hover:text-foreground active:scale-[0.98]"
            >
              <SlidersHorizontal className="size-4.5" aria-hidden="true" />
              <span className="max-w-full truncate px-0.5">{t("plugins")}</span>
            </button>
          ) : null}
        </div>

        <div className="flex flex-col items-center gap-1.5">
          <ExternalProjectLinks />
          {dualMode ? (
            <IconButton variant="ghost" aria-label={modeLabel} onClick={toggleMode}>
              {isDark ? <Sun aria-hidden="true" /> : <Moon aria-hidden="true" />}
            </IconButton>
          ) : null}
          <IconButton variant="ghost" data-slot="settings-trigger" aria-label={settingsLabel} title={settingsLabel} className="relative" onClick={() => openSettings(false)}>
            <Settings aria-hidden="true" />
            {hasUpdate ? <span aria-hidden="true" className="absolute end-1.5 top-1.5 size-2 rounded-full bg-primary ring-2 ring-[var(--rail-bg)]" /> : null}
          </IconButton>
        </div>
      </nav>

      {/* Main Content Workspace */}
      <main
        id="main-content"
        tabIndex={-1}
        className="relative z-10 flex min-w-0 flex-1 flex-col overflow-hidden pb-[calc(3.75rem+env(safe-area-inset-bottom))] outline-none sm:pb-0"
      >
        <PublicNoticeBanner />
        {children}
      </main>

      {/* Mobile Bottom Navigation Bar */}
      <nav
        aria-label="Covel"
        data-slot="mobile-nav"
        className="fixed inset-x-0 bottom-0 z-[var(--z-topbar)] flex items-center justify-around gap-0.5 border-t border-border bg-[var(--rail-bg)]/95 px-1.5 pt-1.5 pb-[calc(0.4rem+env(safe-area-inset-bottom))] backdrop-blur-md sm:hidden"
      >
        <MobileLink href="/" active={!inGame && !notFound} onSelect={navigateHome} label={t("worlds")}>
          <Compass className="size-4.5 shrink-0" aria-hidden="true" />
        </MobileLink>

        {sessionHref ? (
          <MobileLink href={sessionHref} active={inGame} onSelect={openSession} label={t(isStudio ? "studio_title" : "session")}>
            <BookOpen className="size-4.5 shrink-0" aria-hidden="true" />
          </MobileLink>
        ) : null}

        {inGame && !isStudio ? (
          <button
            type="button"
            onClick={() => setGameSettingsOpen(true)}
            className="flex min-w-0 flex-1 cursor-pointer flex-col items-center gap-0.5 rounded-md px-1 py-1 text-[11px] font-medium text-muted-foreground transition-[color,transform] duration-[var(--dur-fast)] hover:text-foreground active:scale-[0.98]"
          >
            <SlidersHorizontal className="size-4.5 shrink-0" aria-hidden="true" />
            <span className="max-w-full truncate">{t("plugins")}</span>
          </button>
        ) : null}

        {dualMode ? (
          <button
            type="button"
            onClick={toggleMode}
            aria-label={modeLabel}
            className="flex min-w-0 flex-1 cursor-pointer flex-col items-center gap-0.5 rounded-md px-1 py-1 text-[11px] font-medium text-muted-foreground transition-[color,transform] duration-[var(--dur-fast)] hover:text-foreground active:scale-[0.98]"
          >
            {isDark ? <Sun className="size-4.5 shrink-0" aria-hidden="true" /> : <Moon className="size-4.5 shrink-0" aria-hidden="true" />}
            <span className="max-w-full truncate">{modeLabel}</span>
          </button>
        ) : null}

        <button
          type="button"
          data-slot="settings-trigger"
          aria-label={settingsLabel}
          onClick={() => openSettings(false)}
          className="relative flex min-w-0 flex-1 cursor-pointer flex-col items-center gap-0.5 rounded-md px-1 py-1 text-[11px] font-medium text-muted-foreground transition-[color,transform] duration-[var(--dur-fast)] hover:text-foreground active:scale-[0.98]"
        >
          <span className="relative">
            <Settings className="size-4.5 shrink-0" aria-hidden="true" />
            {hasUpdate ? <span aria-hidden="true" className="absolute -end-0.5 -top-0.5 size-2 rounded-full bg-primary ring-2 ring-[var(--rail-bg)]" /> : null}
          </span>
          <span className="max-w-full truncate">{t("settings")}</span>
        </button>
      </nav>
    </div>
  );
}

function RailLink({ href, active, onSelect, label, children }: { href: string; active: boolean; onSelect?: () => void; label: string; children: ReactNode }) {
  return (
    <a
      href={href}
      aria-current={active ? "page" : undefined}
      title={label}
      onClick={(e) => {
        if (onSelect && isPlainClick(e)) {
          e.preventDefault();
          onSelect();
        }
      }}
      className={cn(
        "flex w-12 flex-col items-center gap-1 rounded-md py-1.5 text-[11px] font-medium transition-[background-color,color,transform] duration-[var(--dur-fast)] active:scale-[0.98]",
        active
          ? "bg-card text-foreground shadow-[var(--shadow-sm)]"
          : "text-muted-foreground hover:bg-accent hover:text-foreground",
      )}
    >
      {children}
      <span className="max-w-full truncate px-0.5">{label}</span>
    </a>
  );
}

function MobileLink({ href, active, onSelect, label, children }: { href: string; active: boolean; onSelect?: () => void; label: string; children: ReactNode }) {
  return (
    <a
      href={href}
      aria-current={active ? "page" : undefined}
      onClick={(e) => {
        if (onSelect && isPlainClick(e)) {
          e.preventDefault();
          onSelect();
        }
      }}
      className={cn(
        "flex min-w-0 flex-1 flex-col items-center gap-0.5 rounded-md px-1 py-1 text-[11px] font-medium transition-[color,transform] duration-[var(--dur-fast)] active:scale-[0.98]",
        active ? "text-primary" : "text-muted-foreground hover:text-foreground",
      )}
    >
      {children}
      <span className="max-w-full truncate">{label}</span>
    </a>
  );
}
