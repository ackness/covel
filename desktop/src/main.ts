import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { app, BrowserWindow, dialog, nativeTheme, session, shell } from "electron";
import { readUpdateChannelConfig, resolveDesktopPaths, type DesktopPaths } from "./paths.ts";
import { confirmRuntimeHealthy, ensureManagedCompileCache, launchRuntimeWithRollback, rollbackPendingRuntime, type ActiveRuntime } from "./runtime.ts";
import { basicAuthHeader, isAllowedExternalUrl, isAppUrl } from "./security.ts";
import { startCovelServer, type RunningServer } from "./server.ts";
import { isPortableLaunch, pickDesktopLocale, splashBackgroundColor, splashDataUrl } from "./splash.ts";
import texts from "./texts.json" with { type: "json" };
import { createDesktopControlServer, createDesktopUpdater, type DesktopControlServer, type DesktopUpdater } from "./update.ts";

let mainWindow: BrowserWindow | null = null;
let server: RunningServer | null = null;
let activeRuntime: ActiveRuntime | null = null;
let currentPaths: DesktopPaths | null = null;
let currentBundledRoot = "";
let currentPortable = false;
let controlServer: DesktopControlServer | null = null;
let updater: DesktopUpdater | null = null;
let startupAbort: AbortController | null = null;
let serverStartPromise: Promise<void> | null = null;
let initialSplashUrl = "";
let activating = false;
let restarting = false;
let quitting = false;

function resolveBundledServerRoot(): string {
  return app.isPackaged ? join(process.resourcesPath, "app-server") : resolve(import.meta.dirname, "../..");
}

function resolveIconPath(): string | undefined {
  const candidate = app.isPackaged
    ? join(process.resourcesPath, "icon.png")
    : resolve(import.meta.dirname, "../resources/icon.png");
  return existsSync(candidate) ? candidate : undefined;
}

function resolveDesktopLabels() {
  const locale = pickDesktopLocale(app.getLocale());
  return { locale, labels: texts[locale] };
}

function openExternalSafely(url: string): void {
  if (isAllowedExternalUrl(url)) void shell.openExternal(url);
}

function registerServerAuth(running: RunningServer): void {
  const auth = basicAuthHeader(running.token);
  session.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: [`${running.url}/*`] },
    (details, callback) => {
      callback({ requestHeaders: { ...details.requestHeaders, Authorization: auth } });
    },
  );
}

function createMainWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 390,
    minHeight: 600,
    title: "Covel",
    backgroundColor: splashBackgroundColor(nativeTheme.shouldUseDarkColors),
    show: false,
    icon: resolveIconPath(),
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  win.once("ready-to-show", () => {
    if (!win.isDestroyed()) win.show();
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternalSafely(url);
    return { action: "deny" };
  });

  win.webContents.on("will-navigate", (event, url) => {
    if (server && isAppUrl(url, server.url)) return;
    event.preventDefault();
    openExternalSafely(url);
  });

  win.webContents.on("will-redirect", (event, url, _isInPlace, isMainFrame) => {
    if (!isMainFrame) return;
    if (server && isAppUrl(url, server.url)) return;
    event.preventDefault();
    openExternalSafely(url);
  });

  win.webContents.on("will-attach-webview", (event) => {
    event.preventDefault();
  });

  win.on("closed", () => {
    if (mainWindow === win) mainWindow = null;
  });

  return win;
}

async function verifyServerAndAppReady(running: RunningServer): Promise<void> {
  const healthRes = await fetch(`${running.url}/healthz`, { signal: AbortSignal.timeout(5000) });
  if (!healthRes.ok) throw new Error(`Health check returned HTTP ${healthRes.status}`);
  const health = (await healthRes.json()) as { ok?: unknown };
  if (health.ok !== true) throw new Error("Health check reported not ok");

  const authHeaders = { authorization: basicAuthHeader(running.token) };
  const [rootRes, startRes] = await Promise.all([
    fetch(`${running.url}/`, { headers: authHeaders, signal: AbortSignal.timeout(5000) }),
    fetch(`${running.url}/start?language=en`, { headers: authHeaders, signal: AbortSignal.timeout(5000) }),
  ]);
  if (!rootRes.ok) throw new Error(`App shell returned HTTP ${rootRes.status}`);
  if (!startRes.ok) throw new Error(`/start returned HTTP ${startRes.status}`);
  const startBody = (await startRes.json()) as { worlds?: unknown; build?: unknown };
  if (!Array.isArray(startBody.worlds) || !startBody.build) throw new Error("/start returned invalid payload");
}

async function activateAndLoadRuntime(options: {
  bundledRoot: string;
  paths: DesktopPaths;
  portable: boolean;
  control: DesktopControlServer;
  splashLoaded?: Promise<void>;
}): Promise<{ active: ActiveRuntime; started: RunningServer; confirmed: boolean } | null> {
  activating = true;
  try {
  const exitByHandle = new WeakMap<RunningServer, { promise: Promise<never>; getError: () => Error | null }>();
  const result = await launchRuntimeWithRollback<RunningServer>({
    bundledRoot: options.bundledRoot,
    runtimeDir: options.paths.runtimeDir,
    dataDir: options.paths.dataDir,
    shellVersion: app.getVersion(),
    channel: readUpdateChannelConfig(options.paths.updateConfigFile),
    compileCacheRoot: options.paths.compileCacheRoot,
    isAborted: () => quitting,
    isAlive: (h) => h.isAlive(),
    start: async (active, cacheKey) => {
      const controller = new AbortController();
      startupAbort = controller;
      const managedCacheDir = !options.portable && !process.env.NODE_COMPILE_CACHE
        ? ensureManagedCompileCache(options.paths.compileCacheRoot, cacheKey)
        : undefined;
      const compileCacheEnv = managedCacheDir ? { NODE_COMPILE_CACHE: managedCacheDir } : {};
      let runningRef: RunningServer | null = null;
      let exitError: Error | null = null;
      let rejectOnExit: ((err: Error) => void) | null = null;
      const exitPromise = new Promise<never>((_, reject) => {
        rejectOnExit = reject;
      });
      exitPromise.catch(() => {});

      const pending = startCovelServer({
        serverRoot: active.serverRoot,
        dataDir: options.paths.dataDir,
        execPath: process.execPath,
        env: {
          ELECTRON_RUN_AS_NODE: "1",
          COVEL_SHELL_VERSION: app.getVersion(),
          COVEL_RUNTIME_SOURCE: active.source,
          COVEL_DATA_DIR: options.paths.dataDir,
          COVEL_DESKTOP_CONTROL_URL: options.control.url,
          COVEL_DESKTOP_CONTROL_TOKEN: options.control.token,
          ...compileCacheEnv,
        },
        signal: controller.signal,
        onExit: ({ code, signal, stderr }) => {
          const reason = signal ? `signal ${signal}` : `code ${code ?? "unknown"}`;
          const detail = stderr.trim();
          exitError = new Error(`Covel server exited (${reason})${detail ? `: ${detail}` : ""}`);
          rejectOnExit?.(exitError);
          if (quitting || restarting || activating || !runningRef || server !== runningRef) return;
          if (activeRuntime?.pending) {
            swapRuntime({ rollbackPending: true });
            return;
          }
          server = null;
          activeRuntime = null;
          const current = resolveDesktopLabels().labels;
          const msg = current.serverExitedMessage.replaceAll("{code}", reason);
          dialog.showErrorBox(current.serverExitedTitle, detail ? `${msg}\n\n${detail}` : msg);
          if (mainWindow && !mainWindow.isDestroyed()) mainWindow.destroy();
          mainWindow = null;
          void shutdownAndQuit();
        },
      });
      serverStartPromise = pending.then(() => {}, () => {});
      try {
        runningRef = await pending;
        exitByHandle.set(runningRef, { promise: exitPromise, getError: () => exitError });
        return runningRef;
      } finally {
        startupAbort = null;
        serverStartPromise = null;
      }
    },
    verifyAndLoad: async (started) => {
      const watch = exitByHandle.get(started);
      const raceExit = <T>(p: Promise<T>): Promise<T> => (watch ? Promise.race([p, watch.promise]) : p);
      await raceExit(verifyServerAndAppReady(started));
      if (options.splashLoaded) await raceExit(options.splashLoaded);
      if (!started.isAlive()) throw watch?.getError() ?? new Error("Candidate server exited before navigation");
      if (quitting) return false;
      server = started;
      registerServerAuth(started);
      if (!mainWindow || mainWindow.isDestroyed()) return false;
      try {
        await raceExit(mainWindow.loadURL(started.url));
      } catch (error) {
        if (!started.isAlive()) {
          if (server === started) server = null;
          throw watch?.getError() ?? error;
        }
        if (quitting) {
          if (server === started) server = null;
          return false;
        }
        if (!mainWindow || mainWindow.isDestroyed()) return false;
        if (server === started) server = null;
        throw error;
      }
      if (!started.isAlive()) {
        if (server === started) server = null;
        throw watch?.getError() ?? new Error("Candidate server exited during navigation");
      }
      return Boolean(mainWindow && !mainWindow.isDestroyed());
    },
    onStopCandidate: (stopped) => {
      if (server === stopped) server = null;
    },
  });

  if (!result) {
    server = null;
    activeRuntime = null;
    return null;
  }
  server = result.handle;
  activeRuntime = result.active;
  return { active: result.active, started: result.handle, confirmed: result.confirmed };
  } finally {
    activating = false;
  }
}

function swapRuntime(opts?: { rollbackPending?: boolean }): void {
  if (restarting || quitting || !controlServer || !currentPaths || !currentBundledRoot) return;
  const ctrl = controlServer;
  const paths = currentPaths;
  restarting = true;
  updater?.beginTransition();
  void (async () => {
    try {
      const { locale: curLocale, labels: curLabels } = resolveDesktopLabels();
      if (mainWindow && !mainWindow.isDestroyed()) {
        await mainWindow
          .loadURL(splashDataUrl({ locale: curLocale, title: curLabels.startupTitle, hint: curLabels.startupHint }))
          .catch(() => {});
      }
      const prev = server;
      server = null;
      activeRuntime = null;
      if (prev) await prev.stop().catch(() => {});
      if (quitting || !controlServer) return;
      if (opts?.rollbackPending) rollbackPendingRuntime(paths.runtimeDir);

      const booted = await activateAndLoadRuntime({
        bundledRoot: currentBundledRoot,
        paths,
        portable: currentPortable,
        control: ctrl,
      });
      if (!booted || quitting) return;
      updater?.setActiveRuntime(booted.active);
      void updater?.check(false);
      if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) mainWindow.show();
    } catch (error) {
      if (!quitting) {
        const cur = resolveDesktopLabels().labels;
        dialog.showErrorBox(cur.startupFailedTitle, error instanceof Error ? error.message : String(error));
        void shutdownAndQuit();
      }
    } finally {
      restarting = false;
    }
  })();
}

async function shutdownAndQuit(): Promise<void> {
  if (quitting) return;
  quitting = true;
  startupAbort?.abort();
  startupAbort = null;
  if (serverStartPromise) {
    await serverStartPromise;
    serverStartPromise = null;
  }
  const active = server;
  server = null;
  if (active) {
    try {
      await active.stop();
    } catch {}
  }
  const ctrl = controlServer;
  controlServer = null;
  if (ctrl) {
    try {
      await ctrl.close();
    } catch {}
  }
  app.quit();
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.on("before-quit", (event) => {
    if ((server || serverStartPromise || controlServer) && !quitting) {
      event.preventDefault();
      void shutdownAndQuit();
    }
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") void shutdownAndQuit();
  });

  app.on("activate", () => {
    if (quitting || mainWindow) return;
    if ((activating || restarting || serverStartPromise) && initialSplashUrl) {
      const win = createMainWindow();
      mainWindow = win;
      void win.loadURL(initialSplashUrl).catch(() => {});
      return;
    }
    if (server) {
      const running = server;
      const runtimeSnapshot = activeRuntime;
      const win = createMainWindow();
      mainWindow = win;
      void win.loadURL(running.url).then(() => {
        if (
          quitting || restarting || activating ||
          server !== running || !running.isAlive() ||
          !runtimeSnapshot?.pending || activeRuntime !== runtimeSnapshot ||
          !currentPaths || win.isDestroyed()
        ) return;
        const cacheKey = `${app.getVersion()}-${runtimeSnapshot.slotDir ?? runtimeSnapshot.version}`;
        confirmRuntimeHealthy(currentPaths.runtimeDir, {
          dataDir: currentPaths.dataDir,
          compileCacheRoot: currentPaths.compileCacheRoot,
          activeCacheKey: cacheKey,
          expectedActiveDir: runtimeSnapshot.slotDir,
        });
        activeRuntime = { ...runtimeSnapshot, pending: false };
      }).catch(() => {
        if (
          quitting || restarting || activating ||
          server !== running || !runtimeSnapshot?.pending ||
          activeRuntime !== runtimeSnapshot || !currentPaths || win.isDestroyed()
        ) return;
        // Stop the failed candidate server, roll back pending on disk, and boot the healthy fallback runtime in place.
        swapRuntime({ rollbackPending: true });
      });
    }
  });

  app
    .whenReady()
    .then(async () => {
      const paths = resolveDesktopPaths({ userData: app.getPath("userData") });
      currentPaths = paths;
      if (paths.legacyDataDir) {
        console.warn(`Detected legacy desktop data at ${paths.legacyDataDir}; unified V3 data dir is ${paths.dataDir}`);
      }
      const bundledRoot = resolveBundledServerRoot();
      currentBundledRoot = bundledRoot;
      const { locale, labels } = resolveDesktopLabels();
      const portable = isPortableLaunch();
      currentPortable = portable;
      const firstRun = !existsSync(join(paths.dataDir, "games.db"));

      initialSplashUrl = splashDataUrl({
        locale,
        title: labels.startupTitle,
        hint: labels.startupHint,
        subtitle: portable ? labels.startupPortable : firstRun ? labels.startupFirstRun : undefined,
        badge: portable ? labels.startupPortableBadge : undefined,
      });

      const win = createMainWindow();
      mainWindow = win;
      const splashLoaded = win.loadURL(initialSplashUrl).catch(() => {});

      const initialRuntime: ActiveRuntime = {
        serverRoot: bundledRoot,
        source: "bundled",
        version: app.getVersion(),
        pending: false,
      };
      updater = createDesktopUpdater({
        active: initialRuntime,
        bundledRoot,
        runtimeDir: paths.runtimeDir,
        dataDir: paths.dataDir,
        updateConfigFile: paths.updateConfigFile,
        shellVersion: app.getVersion(),
      });
      updater.beginTransition();

      const openDataDir = () => {
        try {
          mkdirSync(paths.dataDir, { recursive: true });
          void shell.openPath(paths.dataDir);
        } catch {}
      };

      controlServer = await createDesktopControlServer(updater, {
        onRestart: () => swapRuntime(),
        onOpenDataDir: openDataDir,
      });
      const booted = await activateAndLoadRuntime({ bundledRoot, paths, portable, control: controlServer, splashLoaded });
      if (!booted || quitting) return;

      updater.setActiveRuntime(booted.active);
      void updater.check(false);
      if (!mainWindow || mainWindow.isDestroyed()) {
        if (process.platform !== "darwin") await shutdownAndQuit();
        return;
      }
      if (!mainWindow.isVisible()) mainWindow.show();
    })
    .catch(async (error) => {
      startupAbort = null;
      serverStartPromise = null;
      if (quitting) return;
      const { locale, labels } = resolveDesktopLabels();
      const detail = error instanceof Error ? error.message : String(error);
      if (mainWindow && !mainWindow.isDestroyed()) {
        await mainWindow
          .loadURL(
            splashDataUrl({
              locale,
              title: labels.startupFailedTitle,
              error: { heading: labels.startupFailedTitle, detail },
            }),
          )
          .catch(() => {});
        if (!mainWindow.isDestroyed() && !mainWindow.isVisible()) mainWindow.show();
      }
      dialog.showErrorBox(labels.startupFailedTitle, detail);
      await shutdownAndQuit();
    });
}
