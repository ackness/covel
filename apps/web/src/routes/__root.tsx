import {
  createRootRoute,
  Link,
  Outlet,
  useLocation,
  useNavigate,
} from "@tanstack/react-router";
import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
} from "react";
import { useTranslation } from "react-i18next";
import {
  Bug,
  Globe2,
  Menu,
  MessageSquare,
  Settings,
  type LucideIcon,
} from "lucide-react";
import { emitToast } from "@/lib/toast-channel.js";
import { emitSettingsRequest, emitWorldListRequest } from "@/lib/nav-events.js";
import {
  receiveSettingsBackupNotices,
  settingLabels,
} from "@/settings/store.js";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { NoticeHost, useNoticeAnchor } from "@/components/ui/notice-host";
import { NoticeBell } from "@/components/notice-bell";
import { ConfirmHost } from "@/components/ui/confirm-host";
import { AppPageHost } from "@/components/platform/app-page-host.js";
import { CommandPalette } from "@/components/platform/command-palette.js";
import { ConfigFlowDialog } from "@/components/platform/config-flow-dialog.js";
import { FloatingWindowHost } from "@/components/platform/floating-window-host.js";
import { TopbarStatusBadges } from "@/components/platform/topbar-status-badges.js";
import { usePlatformUiSpecs } from "@/components/platform/use-session-platform-specs.js";
import { AppErrorBoundary } from "@/components/error-boundary";
import { ServerStatusOverlay } from "@/components/desktop/server-status-overlay.js";
import { useSharedServerNotice } from "@/components/shared-server-notice";
import { useWindowControlsColors } from "@/hooks/use-window-controls-colors.js";
import { getCovelIpc } from "@/lib/desktop-bridge";
import { useSession } from "@/stores/session-store";
import { useThemeLayout } from "@/theme-system/use-theme-layout.js";
import { useSetting } from "@/settings/use-settings.js";

export const Route = createRootRoute({
  component: RootLayout,
});

const dragStyle: CSSProperties = { WebkitAppRegion: "drag" } as CSSProperties;
const noDragStyle: CSSProperties = {
  WebkitAppRegion: "no-drag",
} as CSSProperties;

function RootLayout() {
  const { t } = useTranslation();
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const platformSpecs = usePlatformUiSpecs();
  // Runs after the notice host below has subscribed. Most of these notices
  // arise during boot, before anything could show a message.
  useEffect(
    () =>
      receiveSettingsBackupNotices(({ backup, keys }) => {
        emitToast(
          "info",
          t(
            keys
              ? "settings.refusedSettingsReset"
              : "settings.earlierSettingsArchived",
          ),
          keys
            ? t("settings.refusedSettingsResetDetail", {
                keys: settingLabels(keys),
                backup,
              })
            : t("settings.earlierSettingsArchivedDetail", { backup }),
          { durationMs: 30_000 },
        );
      }),
    [t],
  );
  useSharedServerNotice();
  const [developerMode] = useSetting<boolean>("ui.developerView");
  const layoutNav = useThemeLayout().nav;
  const location = useLocation();
  const navigate = useNavigate();
  const isSessionRoute = location.pathname.startsWith("/session");
  const isDebugRoute = location.pathname.startsWith("/debug");
  const railNav = layoutNav === "rail";
  const headerRef = useRef<HTMLElement>(null);
  useNoticeAnchor(headerRef);
  useWindowControlsColors(headerRef, railNav);

  // Carry the active session id between Studio (/session) and Debugger (/debug)
  // so flipping tabs preserves what the user is inspecting. /session has stale-
  // session logic that drops state when it loads without a sid; without this,
  // clicking Studio from /debug would always boot the user back to world-select.
  //
  // /debug doesn't restore the session into SessionProvider, so we must also
  // honour `?sid=` already in the URL. It names the session being inspected,
  // even when Studio still holds a different session from an earlier visit.
  const { state: sessionState, backToWorldSelect } = useSession();
  const urlSid = (() => {
    const search = location.search as unknown;
    if (typeof search === "string") {
      const v = new URLSearchParams(search).get("sid");
      return v && v.length > 0 ? v : null;
    }
    if (search && typeof search === "object") {
      const v = (search as Record<string, unknown>).sid;
      return typeof v === "string" && v.length > 0 ? v : null;
    }
    return null;
  })();
  const activeSid = urlSid ?? sessionState.session?.id;
  const navSearch = activeSid ? { sid: activeSid } : {};
  const hasSession = !!activeSid;
  const sessionSearch = activeSid ? { sid: activeSid } : {};

  // Active state for the primary nav: real routes only. Settings is a dialog.
  type NavId = "world" | "session" | "settings" | "debug";
  const activeNav: NavId | null = (() => {
    if (isDebugRoute) return "debug";
    if (isSessionRoute) {
      // World-select view (no session) implicitly maps to the World nav item
      if (!hasSession) return "world";
      return "session";
    }
    return null;
  })();

  const goWorld = () => {
    if (
      sessionState.session ||
      sessionState.world ||
      sessionState.executionRecovery
    ) {
      backToWorldSelect();
    }
    navigate({ to: "/session", search: {} });
    emitWorldListRequest();
  };
  const handleBrandClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    event.preventDefault();
    goWorld();
  };
  const goSession = () => navigate({ to: "/session", search: sessionSearch });
  const goSettings = () => {
    emitSettingsRequest();
    // The debugger has no dialog; the session screen picks the request up.
    if (isDebugRoute) navigate({ to: "/session", search: sessionSearch });
  };
  const goDebug = () => navigate({ to: "/debug", search: navSearch });

  const navItems: Array<{
    id: NavId;
    label: string;
    icon: LucideIcon;
    onClick: () => void;
  }> = [
    { id: "world", label: t("nav.world"), icon: Globe2, onClick: goWorld },
    // Nothing greyed out: Games exists only while a game is open.
    ...(hasSession
      ? [
          {
            id: "session" as const,
            label: t("nav.session"),
            icon: MessageSquare,
            onClick: goSession,
          },
        ]
      : []),
    {
      id: "settings",
      label: t("nav.settings"),
      icon: Settings,
      onClick: goSettings,
    },
    ...(developerMode
      ? [
          {
            id: "debug" as const,
            label: t("nav.debug"),
            icon: Bug,
            onClick: goDebug,
          },
        ]
      : []),
  ];

  // Electron hides the native title bar so the in-app header can follow the
  // active theme. On macOS we pad-left to clear the inset traffic lights.
  const ipc = getCovelIpc();
  const isElectron = ipc !== null;
  const isMacDesktop = isElectron && ipc?.platform === "darwin";

  const brand = (
    <Link
      to="/session"
      search={{}}
      onClick={handleBrandClick}
      className="ui-brand-title ui-title flex shrink-0 items-center gap-2 tracking-tight text-lg"
      style={isElectron ? noDragStyle : undefined}
    >
      <img
        src="/icon.png"
        alt=""
        aria-hidden="true"
        className="h-6 w-6 rounded-md object-cover"
        draggable={false}
      />
      <span>Covel</span>
    </Link>
  );

  return (
    <>
      <ServerStatusOverlay />
      <NoticeHost />
      <ConfirmHost />
      <ConfigFlowDialog />
      <AppPageHost entries={platformSpecs.appPage} />
      <FloatingWindowHost scope="instance" entries={platformSpecs.window} />
      <CommandPalette
        appCommands={platformSpecs.appCommands}
        onNavigateWorlds={goWorld}
        onOpenSettings={goSettings}
      />
      <div className="ui-app-shell h-dvh w-full bg-transparent text-foreground font-sans selection:bg-primary selection:text-primary-foreground flex overflow-hidden">
        {/* Icon rail — the `nav: "rail"` layout. Desktop widths only; phones
            keep the top bar and its menu dialog. */}
        {railNav && (
          <aside
            className={`ui-nav-rail hidden lg:flex w-18 shrink-0 flex-col items-center gap-1 border-r border-(--rule-color) pb-3 ${isMacDesktop ? "pt-10" : "pt-3"}`}
            style={isElectron ? dragStyle : undefined}
          >
            <Link
              to="/session"
              search={{}}
              onClick={handleBrandClick}
              aria-label="Covel"
              className="mb-3 block"
              style={isElectron ? noDragStyle : undefined}
            >
              <img
                src="/icon.png"
                alt=""
                aria-hidden="true"
                className="h-9 w-9 rounded-(--radius-control) object-cover"
                draggable={false}
              />
            </Link>
            <nav
              className="flex flex-1 flex-col items-center gap-1"
              style={isElectron ? noDragStyle : undefined}
              aria-label={t("nav.primary", "Primary")}
            >
              {navItems.map((item) => {
                const isActive = activeNav === item.id;
                const Icon = item.icon;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={item.onClick}
                    data-settings-trigger={
                      item.id === "settings" ? "" : undefined
                    }
                    aria-current={isActive ? "page" : undefined}
                    className="ui-nav-item ui-rail-item flex h-13 w-14 flex-col items-center justify-center gap-1 text-[11px] leading-none transition-colors aria-[current=page]:font-medium"
                  >
                    <Icon
                      className={`h-4.5 w-4.5 ${isActive ? "text-(--accent-primary)" : ""}`}
                    />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </nav>
            <div
              className="flex flex-col items-center gap-1.5"
              style={isElectron ? noDragStyle : undefined}
            >
              <TopbarStatusBadges
                entries={platformSpecs.topbarStatus}
                compact
              />
              <NoticeBell {...(activeSid ? { sessionId: activeSid } : {})} />
            </div>
          </aside>
        )}

        <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
          {railNav && (
            <div
              aria-hidden="true"
              className="ui-window-controls-strip hidden shrink-0 lg:block"
              style={isElectron ? dragStyle : undefined}
            />
          )}
          <header
            ref={headerRef}
            className={`ui-app-header ui-panel-header relative shrink-0 z-50 border-b border-border/80 backdrop-blur-md transition-all ${railNav ? "lg:hidden" : ""}`}
            style={isElectron ? dragStyle : undefined}
          >
            <div
              className={`w-full flex h-full items-center gap-4 lg:gap-7 ${isMacDesktop ? "pl-22 pr-4 md:pr-6" : "px-4 md:px-6"}`}
            >
              {brand}
              <nav
                className="hidden lg:flex items-center gap-1 text-xs font-medium"
                style={isElectron ? noDragStyle : undefined}
                aria-label={t("nav.primary", "Primary")}
              >
                {navItems.map((item) => {
                  const isActive = activeNav === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={item.onClick}
                      data-settings-trigger={
                        item.id === "settings" ? "" : undefined
                      }
                      aria-current={isActive ? "page" : undefined}
                      className="ui-nav-item ui-tab-item px-3 transition-colors"
                    >
                      <span>{item.label}</span>
                    </button>
                  );
                })}
              </nav>
              <div
                className="ui-window-controls-clear flex items-center gap-1 md:gap-1.5 ml-auto"
                style={isElectron ? noDragStyle : undefined}
              >
                <TopbarStatusBadges entries={platformSpecs.topbarStatus} />
                <NoticeBell {...(activeSid ? { sessionId: activeSid } : {})} />
                {/* The desktop nav is `lg:` only, so on a phone this dialog
                    is the ONLY way to reach worlds / games / settings. */}
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={t("nav.primary", "Primary")}
                  data-settings-trigger=""
                  aria-haspopup="dialog"
                  className="h-10 w-10 text-muted-foreground hover:text-primary hover:bg-muted/40 rounded-(--radius-control) lg:hidden"
                  onClick={() => setMobileNavOpen(true)}
                >
                  <Menu className="h-4 w-4" />
                </Button>
              </div>
            </div>
          </header>

          <main className="flex-1 flex flex-col w-full min-h-0 overflow-hidden relative">
            <AppErrorBoundary>
              <Outlet />
            </AppErrorBoundary>
          </main>
        </div>
      </div>

      {/* Radix Dialog brings the focus trap, Escape handling and aria-modal
          that a hand-rolled dropdown would have to reimplement. */}
      <Dialog open={mobileNavOpen} onOpenChange={setMobileNavOpen}>
        <DialogContent className="sm:max-w-xs">
          <DialogHeader>
            <DialogTitle>{t("nav.primary", "Primary")}</DialogTitle>
          </DialogHeader>
          <nav className="flex flex-col gap-1">
            {navItems.map((item) => {
              const isActive = activeNav === item.id;
              const Icon = item.icon;
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-current={isActive ? "page" : undefined}
                  onClick={() => {
                    setMobileNavOpen(false);
                    item.onClick();
                  }}
                  className="ui-nav-item ui-rail-item relative flex h-11 w-full items-center gap-3 overflow-hidden rounded-(--radius-control) px-3 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-[current=page]:font-medium"
                >
                  <Icon
                    aria-hidden="true"
                    className={`h-4 w-4 shrink-0 ${isActive ? "text-(--accent-primary)" : ""}`}
                  />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>
        </DialogContent>
      </Dialog>
    </>
  );
}
