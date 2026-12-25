import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { app, BrowserWindow, dialog, shell } from "electron";
import { basicAuthHeader, isAllowedExternalUrl, isAppUrl } from "./security.js";
import { startCovelServer, type RunningServer } from "./server.js";
import texts from "./texts.json" with { type: "json" };
import { checkForUpdate, writeIgnoredVersion } from "./update.js";

let mainWindow: BrowserWindow | null = null;
let server: RunningServer | null = null;
let quitting = false;

function resolveServerRoot(): string {
  return app.isPackaged ? join(process.resourcesPath, "app-server") : resolve(import.meta.dirname, "../..");
}

function resolveIconPath(): string | undefined {
  const candidate = app.isPackaged
    ? join(process.resourcesPath, "icon.png")
    : resolve(import.meta.dirname, "../resources/icon.png");
  return existsSync(candidate) ? candidate : undefined;
}

function openExternalSafely(url: string): void {
  if (isAllowedExternalUrl(url)) void shell.openExternal(url);
}

async function promptForUpdate(win: BrowserWindow, stateFile: string): Promise<void> {
  const notice = await checkForUpdate({ currentVersion: app.getVersion(), stateFile });
  if (!notice || win.isDestroyed()) return;

  const base = app.getLocale().toLowerCase().split("-")[0] as keyof typeof texts;
  const labels = texts[base] ?? texts.en;
  const format = (template: string) =>
    template.replaceAll("{version}", notice.version).replaceAll("{current}", app.getVersion());

  const result = await dialog.showMessageBox(win, {
    type: "info",
    title: labels.updateTitle,
    message: format(labels.updateMessage),
    detail: format(labels.updateDetail),
    buttons: [labels.openRelease, labels.skipVersion, labels.later],
    defaultId: 0,
    cancelId: 2,
    noLink: true,
  });

  if (result.response === 0) {
    openExternalSafely(notice.url);
  } else if (result.response === 1) {
    try {
      writeIgnoredVersion(stateFile, notice.version);
    } catch {
      // Best-effort persistence only.
    }
  }
}

async function createMainWindow(running: RunningServer): Promise<BrowserWindow> {
  const win = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 390,
    minHeight: 600,
    title: "Covel",
    icon: resolveIconPath(),
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  const auth = basicAuthHeader(running.token);
  win.webContents.session.webRequest.onBeforeSendHeaders(
    { urls: [`${running.url}/*`] },
    (details, callback) => {
      callback({ requestHeaders: { ...details.requestHeaders, Authorization: auth } });
    },
  );

  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternalSafely(url);
    return { action: "deny" };
  });

  win.webContents.on("will-navigate", (event, url) => {
    if (isAppUrl(url, running.url)) return;
    event.preventDefault();
    openExternalSafely(url);
  });

  win.webContents.on("will-attach-webview", (event) => {
    event.preventDefault();
  });

  win.on("closed", () => {
    if (mainWindow === win) mainWindow = null;
  });

  await win.loadURL(running.url);
  return win;
}

async function shutdownAndQuit(): Promise<void> {
  if (quitting) return;
  quitting = true;
  const active = server;
  server = null;
  if (active) {
    try {
      await active.stop();
    } catch {
      // Best-effort server stop during exit.
    }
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
    if (server && !quitting) {
      event.preventDefault();
      void shutdownAndQuit();
    }
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") void shutdownAndQuit();
  });

  app.on("activate", () => {
    if (!mainWindow && server) {
      void createMainWindow(server).then((win) => {
        mainWindow = win;
      });
    }
  });

  app
    .whenReady()
    .then(async () => {
      const dataDir = join(app.getPath("userData"), "data");
      const updateStateFile = join(app.getPath("userData"), "update-state.json");
      server = await startCovelServer({
        serverRoot: resolveServerRoot(),
        dataDir,
        execPath: process.execPath,
        env: { ELECTRON_RUN_AS_NODE: "1" },
        onExit: ({ code, signal, stderr }) => {
          if (quitting) return;
          server = null;
          const base = app.getLocale().toLowerCase().split("-")[0] as keyof typeof texts;
          const labels = texts[base] ?? texts.en;
          const reason = signal ? `signal ${signal}` : `code ${code ?? "unknown"}`;
          const msg = labels.serverExitedMessage.replaceAll("{code}", reason);
          const detail = stderr.trim();
          dialog.showErrorBox(labels.serverExitedTitle, detail ? `${msg}\n\n${detail}` : msg);
          if (mainWindow && !mainWindow.isDestroyed()) mainWindow.destroy();
          mainWindow = null;
          void shutdownAndQuit();
        },
      });
      mainWindow = await createMainWindow(server);
      void promptForUpdate(mainWindow, updateStateFile);
    })
    .catch(async (error) => {
      dialog.showErrorBox("Covel", `Failed to start Covel:\n${error instanceof Error ? error.message : String(error)}`);
      await shutdownAndQuit();
    });
}
