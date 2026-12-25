import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { copyFile, cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";
import { chromium, type Browser, type BrowserContext, type Locator, type Page } from "playwright";
import { mistHarbourFolder } from "../fixtures.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");

export const VIEWPORTS = {
  desktop: { width: 1280, height: 800 },
  phone: { width: 390, height: 844 },
} as const;

export type Viewport = { width: number; height: number };

export type ServerOptions = {
  args?: string[];
  env?: Record<string, string | undefined>;
  gamesDb?: string;
  withMistHarbour?: boolean;
};

export type DemoServer = {
  url: string;
  port: number;
  dir: string;
  gamesPath: string;
  modelsPath: string;
  packsDir: string;
  stop: () => Promise<void>;
};

export type AppOptions = {
  browser?: Browser;
  server?: DemoServer;
  serverOptions?: ServerOptions;
  viewport?: Viewport;
  locale?: string;
  path?: string;
  allowHttpErrors?: boolean;
};

export type AppSession = {
  page: Page;
  context: BrowserContext;
  server: DemoServer;
  errors: string[];
  assertNoErrors: () => void;
};

async function freePort(): Promise<number> {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((done, fail) => probe.close((error) => (error ? fail(error) : done())));
  return port;
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  const killTimer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }, 3000);
  killTimer.unref();
  try {
    await exited;
  } finally {
    clearTimeout(killTimer);
  }
}

/** Spawns web/serve.ts on a free port with an isolated temp DB, packs dir and no real models. */
export async function startServer(t: TestContext, options: ServerOptions = {}): Promise<DemoServer> {
  const dir = await mkdtemp(join(tmpdir(), "covel-browser-"));
  const gamesPath = join(dir, "games.db");
  const modelsPath = join(dir, "models.json");
  const packsDir = join(dir, "packs");
  try {
    await mkdir(packsDir, { recursive: true });
    if (options.gamesDb) {
      await copyFile(options.gamesDb, gamesPath);
      for (const suffix of ["-wal", "-shm"]) {
        await copyFile(`${options.gamesDb}${suffix}`, `${gamesPath}${suffix}`).catch((err: NodeJS.ErrnoException) => {
          if (err.code !== "ENOENT") throw err;
        });
      }
    }
    if (options.withMistHarbour) {
      const packsIdx = options.args?.indexOf("--packs") ?? -1;
      const targetPacks = packsIdx >= 0 && options.args?.[packsIdx + 1] ? options.args[packsIdx + 1]! : packsDir;
      await mkdir(targetPacks, { recursive: true });
      await cp(mistHarbourFolder, join(targetPacks, "mist-harbour"), { recursive: true });
    }
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }

  const env: NodeJS.ProcessEnv = { ...process.env, ...options.env };
  if (!options.env || !("COVEL_PASSWORD" in options.env)) delete env.COVEL_PASSWORD;

  let child: ChildProcess | undefined;
  let port = 0;
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    let proc: ChildProcess | undefined;
    let stderr = "";
    try {
      port = await freePort();
      const expectedUrl = `http://localhost:${port}`;
      const spawned = spawn(
        process.execPath,
        [
          resolve(REPO_ROOT, "web/serve.ts"),
          "--port",
          String(port),
          "--games",
          gamesPath,
          "--models",
          modelsPath,
          "--packs",
          packsDir,
          ...(options.args ?? []),
        ],
        { cwd: REPO_ROOT, env, stdio: ["ignore", "pipe", "pipe"] },
      );
      proc = spawned;
      let stdout = "";
      await new Promise<void>((done, fail) => {
        const timer = setTimeout(() => fail(new Error(`Server did not start on ${expectedUrl}\n${stderr}`)), 15_000);
        timer.unref();
        spawned.stdout.setEncoding("utf8");
        spawned.stderr.setEncoding("utf8");
        spawned.stdout.on("data", (chunk: string) => {
          stdout += chunk;
          if (stdout.split(/\r?\n/).includes(expectedUrl)) {
            clearTimeout(timer);
            done();
          }
        });
        spawned.stderr.on("data", (chunk: string) => {
          stderr += chunk;
        });
        spawned.once("error", (error) => {
          clearTimeout(timer);
          fail(error);
        });
        spawned.once("exit", (code, signal) => {
          clearTimeout(timer);
          fail(new Error(`Server exited early (code=${code}, signal=${signal}): ${stderr}`));
        });
      });
      child = spawned;
      break;
    } catch (error) {
      if (proc) await stopChild(proc);
      lastError = error;
      if (!stderr.includes("EADDRINUSE")) break;
    }
  }

  if (!child) {
    await rm(dir, { recursive: true, force: true });
    throw lastError;
  }

  const running = child;
  let cleaned = false;
  const stop = async () => {
    if (cleaned) return;
    cleaned = true;
    await stopChild(running);
    await rm(dir, { recursive: true, force: true });
  };
  t.after(stop);

  return { url: `http://127.0.0.1:${port}`, port, dir, gamesPath, modelsPath, packsDir, stop };
}

export function launchBrowser(): Promise<Browser> {
  return chromium.launch({ headless: process.env.HEADED !== "1" });
}

/** Opens the web page in a fresh BrowserContext, collecting console, page and HTTP errors. */
export async function openApp(t: TestContext, options: AppOptions = {}): Promise<AppSession> {
  const server = options.server ?? (await startServer(t, options.serverOptions));
  const ownBrowser = !options.browser;
  const browser = options.browser ?? (await launchBrowser());
  if (ownBrowser) t.after(() => browser.close());

  const context = await browser.newContext({
    viewport: options.viewport ?? VIEWPORTS.desktop,
    locale: options.locale ?? "en-US",
  });
  t.after(() => context.close());

  const page = await context.newPage();
  const errors: string[] = [];
  await page.addInitScript(() => {
    const win = window as unknown as { __cspViolations: string[] };
    win.__cspViolations = [];
    document.addEventListener("securitypolicyviolation", (event) => {
      const msg = `${event.violatedDirective}: ${event.blockedURI || event.sample || "inline"}`;
      win.__cspViolations.push(msg);
      console.error(`CSP violation: ${msg}`);
    });
  });
  page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") {
      if (options.allowHttpErrors && message.text().startsWith("Failed to load resource: the server responded with a status of")) return;
      errors.push(`console.error: ${message.text()}`);
    }
  });
  if (!options.allowHttpErrors) {
    page.on("response", (response) => {
      if (response.status() >= 400) errors.push(`HTTP ${response.status()} ${response.url()}`);
    });
  }

  await page.goto(`${server.url}${options.path ?? "/"}`, { waitUntil: "domcontentloaded" });
  await page.locator('[data-slot="home-view"], .game').waitFor({ state: "visible" });
  return {
    page,
    context,
    server,
    errors,
    assertNoErrors: () => {
      assert.deepEqual(errors, [], `unexpected browser errors:\n${errors.join("\n")}`);
    },
  };
}

/** Asserts zero Content-Security-Policy violations occurred on the page. */
export async function assertNoCspViolations(page: Page): Promise<void> {
  const violations = await page.evaluate(() => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? []);
  assert.deepEqual(violations, [], `unexpected CSP violations:\n${violations.join("\n")}`);
}

/** Opens the Global Settings dialog (desktop rail or mobile bottom nav) and optionally selects a tab. */
export async function openGlobalSettings(page: Page, tab?: string | RegExp): Promise<Locator> {
  const viewport = page.viewportSize();
  const nav = viewport && viewport.width < 640 ? '[data-slot="mobile-nav"]' : '[data-slot="desktop-rail"]';
  await page.locator(`${nav} button:has(svg.lucide-settings)`).click();
  const dialog = page.locator('[data-slot="dialog-content"]').last();
  await dialog.waitFor({ state: "visible" });
  if (tab !== undefined) {
    await dialog.getByRole("tab", { name: tab }).click();
  }
  return dialog;
}

/** Opens the Game Settings sheet (Adjust/Plugins) from desktop rail or mobile bottom nav. */
export async function openGameSettings(page: Page): Promise<Locator> {
  const viewport = page.viewportSize();
  const nav = viewport && viewport.width < 640 ? '[data-slot="mobile-nav"]' : '[data-slot="desktop-rail"]';
  await page.locator(`${nav} button:has(svg.lucide-sliders-horizontal)`).click();
  const sheet = page.locator('[data-slot="sheet-content"]').last();
  await sheet.waitFor({ state: "visible" });
  return sheet;
}

/** Selects an option from a Radix Select trigger. */
export async function selectRadixOption(page: Page, trigger: Locator, option: string | RegExp): Promise<void> {
  await trigger.click();
  const item = page.getByRole("option", { name: option, exact: typeof option === "string" });
  await item.waitFor({ state: "visible" });
  await item.click();
}

/** Toggles dark/light color mode via the persistent shell nav button. */
export async function toggleColorMode(page: Page): Promise<void> {
  const viewport = page.viewportSize();
  const nav = viewport && viewport.width < 640 ? '[data-slot="mobile-nav"]' : '[data-slot="desktop-rail"]';
  await page.locator(`${nav} button:has(svg.lucide-sun, svg.lucide-moon)`).click();
}

export async function waitForState(page: Page, states: string | readonly string[]): Promise<string> {
  const allowed = Array.isArray(states) ? states : [states];
  const handle = await page.waitForFunction(
    (expected: readonly string[]) => {
      const state = document.documentElement.dataset.state ?? "";
      return expected.includes(state) ? state : false;
    },
    allowed,
  );
  return (await handle.jsonValue()) as string;
}

/** Starts a game from the home page using the demo model and finishes any character setup. */
export async function startDemoGame(page: Page, options: { world?: string; intro?: string } = {}): Promise<void> {
  if (options.world) {
    await page.locator('[data-slot="world-selector"] button', { hasText: options.world }).click();
  }
  await page.locator('[data-slot="home-hero"] button:has(svg.lucide-play)').first().click();
  await page.locator(".game").waitFor({ state: "visible" });

  let state = await waitForState(page, ["choice", "idle"]);
  while (state === "choice") {
    const prevTitle = (await page.locator(".focus .card h2").textContent()) ?? "";
    await page.locator(".focus .choices button").first().click();
    const handle = await page.waitForFunction((before: string) => {
      const next = document.documentElement.dataset.state ?? "";
      if (next === "idle") return next;
      if (next === "choice") {
        const title = document.querySelector(".focus .card h2")?.textContent ?? "";
        if (title && title !== before) return next;
      }
      return false;
    }, prevTitle);
    state = (await handle.jsonValue()) as string;
  }

  if (options.intro !== undefined || (await page.locator(".story .prose").count()) === 0) {
    await sendAnswer(page, options.intro ?? "I am Ash");
  }
}

/** Submits a player response and waits for both the bubble and the narrator's reply to settle. */
export async function sendAnswer(page: Page, text: string): Promise<void> {
  const beforeProse = await page.locator(".story .prose").count();
  const form = page.locator(".game form");
  await form.getByRole("textbox").fill(text);
  await form.locator('button[type="submit"]').click();
  await page.waitForFunction(
    ({ expectedProse, expectedText }: { expectedProse: number; expectedText: string }) => {
      if (document.documentElement.dataset.state !== "idle") return false;
      const proseCount = document.querySelectorAll(".story .prose").length;
      if (proseCount <= expectedProse) return false;
      const said = [...document.querySelectorAll(".story .said-text")].map((node) => node.textContent ?? "");
      return said.at(-1) === expectedText;
    },
    { expectedProse: beforeProse, expectedText: text },
  );
}

/** Triggers Undo from the topbar menu and waits for the story to revert. */
export async function undo(page: Page, label = "Undo"): Promise<void> {
  const beforeProse = await page.locator(".story .prose").count();
  const beforeSaid = await page.locator(".story .said").count();
  await page.locator('.game header [data-slot="dropdown-menu-trigger"]').click();
  await page.getByRole("menuitem", { name: label }).click();
  await page.locator('[data-slot="dropdown-menu-content"]').waitFor({ state: "detached" });
  await page.waitForFunction(
    ({ prose, said }: { prose: number; said: number }) => {
      if (document.documentElement.dataset.state !== "idle") return false;
      return (
        document.querySelectorAll(".story .prose").length < prose ||
        document.querySelectorAll(".story .said").length < said
      );
    },
    { prose: beforeProse, said: beforeSaid },
  );
}

/** Asserts the document has no horizontal overflow beyond the viewport width. */
export async function assertNoOverflow(page: Page, context = "page"): Promise<void> {
  const metrics = await page.evaluate(() => ({
    clientWidth: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth,
    bodyScrollWidth: document.body.scrollWidth,
  }));
  assert.ok(
    metrics.scrollWidth <= metrics.clientWidth + 1 && metrics.bodyScrollWidth <= metrics.clientWidth + 1,
    `${context}: horizontal overflow (doc=${metrics.scrollWidth}, body=${metrics.bodyScrollWidth}, viewport=${metrics.clientWidth})`,
  );
}

/** Asserts an element is visible with non-zero size and stays inside the horizontal viewport. */
export async function assertInViewport(page: Page, locator: Locator, label: string): Promise<void> {
  const viewport = page.viewportSize();
  assert.ok(viewport, `${label}: viewport must be set`);
  const box = await locator.boundingBox();
  assert.ok(box && box.width > 0 && box.height > 0, `${label}: expected visible bounding box`);
  assert.ok(
    box.x >= -1 && box.x + box.width <= viewport.width + 1,
    `${label}: clipped horizontally (x=${box.x}, width=${box.width}, viewport=${viewport.width})`,
  );
}
