import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { copyFile, cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { availableParallelism, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { chromium, type Browser, type BrowserContext, type Locator, type Page } from "playwright";
import { createProgram } from "../../cli/program.ts";
import { createWeb } from "../../web/server.ts";
import type { BrowserSaveRecord } from "../../web/shared/browser-saves.ts";
import { createPublicVisitors, webDemo } from "../../web/visitors.ts";
import { mistHarbourFolder } from "../fixtures.ts";

/** Adaptive intra-file concurrency for browser specs (3 on multi-core dev boxes, 2 on 4-core CI runners). */
export const BROWSER_CONCURRENCY = Math.max(
  2,
  Math.min(Number(process.env.COVEL_BROWSER_CONCURRENCY) || 3, Math.ceil(availableParallelism() / 2)),
);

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
  /** Force spawning a separate web/serve.ts child process instead of the fast in-process HTTP server. */
  spawn?: boolean;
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

export type PageOptions = {
  browser?: Browser;
  url: string;
  viewport?: Viewport;
  hasTouch?: boolean;
  locale?: string;
  path?: string;
  allowHttpErrors?: boolean;
  acceptDownloads?: boolean;
};

export type AppOptions = Omit<PageOptions, "url"> & {
  server?: DemoServer;
  serverOptions?: ServerOptions;
};

export type PageSession = {
  page: Page;
  context: BrowserContext;
  errors: string[];
  getCsp: () => Promise<string[]>;
  assertNoErrors: () => void;
  assertClean: () => Promise<void>;
};

export type AppSession = PageSession & {
  server: DemoServer;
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

type ParsedServeArgs = {
  games?: string;
  models?: string;
  packs?: string;
  worlds?: string;
  themes?: string;
  public: boolean;
  trustProxy: boolean;
  allowedModels: string[];
};

function parseInProcessArgs(args: readonly string[] | undefined): ParsedServeArgs | null {
  const out: ParsedServeArgs = { public: false, trustProxy: false, allowedModels: [] };
  if (!args || args.length === 0) return out;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    if (flag === "--public") { out.public = true; continue; }
    if (flag === "--trust-proxy") { out.trustProxy = true; continue; }
    const next = args[i + 1];
    if (next === undefined) return null;
    if (flag === "--games") { out.games = next; i++; continue; }
    if (flag === "--models") { out.models = next; i++; continue; }
    // Custom --packs may load untrusted/external QuickJS plugins; isolate in a child process so concurrent tests never contend on cli/sandbox.ts's singleton worker.
    if (flag === "--packs") return null;
    if (flag === "--worlds") { out.worlds = next; i++; continue; }
    if (flag === "--themes") { out.themes = next; i++; continue; }
    if (flag === "--allow-model") { out.allowedModels.push(next); i++; continue; }
    return null;
  }
  return out;
}

/** Starts an isolated local server. Suite fixtures without a test context must call stop() in after(). */
export async function startServer(t?: TestContext, options: ServerOptions = {}): Promise<DemoServer> {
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

  const parsed = !options.spawn && !options.env ? parseInProcessArgs(options.args) : null;
  if (parsed) {
    const actualGames = parsed.games ?? gamesPath;
    const actualModels = parsed.models ?? modelsPath;
    const actualPacks = parsed.packs ?? packsDir;
    let closeResources: () => Promise<void> | void = () => {};
    let srv: ReturnType<typeof createWeb> | undefined;
    try {
      if (parsed.public) {
        const visitors = await createPublicVisitors({
          worlds: parsed.worlds,
          themes: parsed.themes,
          trustProxy: parsed.trustProxy,
          allowedModels: parsed.allowedModels,
        });
        closeResources = () => visitors.disposeAll();
        srv = createWeb({ public: visitors }).listen(0, "127.0.0.1");
      } else {
        const prog = await createProgram({
          games: actualGames,
          models: actualModels,
          packs: actualPacks,
          worlds: parsed.worlds,
          themes: parsed.themes,
        }, webDemo);
        closeResources = () => prog.close();
        srv = createWeb({ ...prog, updateEnv: { COVEL_NO_UPDATE_CHECK: "1" } }).listen(0, "127.0.0.1");
      }
      await once(srv, "listening");
    } catch (error) {
      if (srv) {
        srv.closeAllConnections();
        await new Promise<void>((done) => srv!.close(() => done()));
      }
      await closeResources();
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
    const listening = srv;
    const { port } = listening.address() as AddressInfo;
    let cleaned = false;
    const stop = async () => {
      if (cleaned) return;
      cleaned = true;
      listening.closeAllConnections();
      await new Promise<void>((done) => listening.close(() => done()));
      await closeResources();
      await rm(dir, { recursive: true, force: true });
    };
    t?.after(stop);
    return { url: `http://127.0.0.1:${port}`, port, dir, gamesPath: actualGames, modelsPath: actualModels, packsDir: actualPacks, stop };
  }

  const env: NodeJS.ProcessEnv = { COVEL_NO_UPDATE_CHECK: "1", ...process.env, ...options.env };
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
  t?.after(stop);

  return { url: `http://127.0.0.1:${port}`, port, dir, gamesPath, modelsPath, packsDir, stop };
}

export function launchBrowser(): Promise<Browser> {
  return chromium.launch({ headless: process.env.HEADED !== "1" });
}

/** Opens any Covel URL in a fresh BrowserContext, collecting CSP, console, page, and HTTP errors. */
export async function openPage(t: TestContext, options: PageOptions): Promise<PageSession> {
  const ownBrowser = !options.browser;
  const browser = options.browser ?? (await launchBrowser());
  if (ownBrowser) t.after(() => browser.close());

  const context = await browser.newContext({
    viewport: options.viewport ?? VIEWPORTS.desktop,
    hasTouch: options.hasTouch,
    locale: options.locale ?? "en-US",
    acceptDownloads: options.acceptDownloads ?? true,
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

  await page.goto(`${options.url}${options.path ?? ""}`, { waitUntil: "domcontentloaded" });
  await page.locator("#main-content").waitFor({ state: "visible" });
  const getCsp = () => page.evaluate(() => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? []);
  const assertNoErrors = () => assert.deepEqual(errors, [], `unexpected browser errors:\n${errors.join("\n")}`);
  const assertClean = async () => {
    await assertNoCspViolations(page);
    assertNoErrors();
  };
  return { page, context, errors, getCsp, assertNoErrors, assertClean };
}

/** Opens the web page against a managed or supplied DemoServer and waits for Home or Game view. */
export async function openApp(t: TestContext, options: AppOptions = {}): Promise<AppSession> {
  const server = options.server ?? (await startServer(t, options.serverOptions));
  const session = await openPage(t, { ...options, url: server.url, path: options.path ?? "/" });
  await session.page.locator('[data-slot="home-view"], .game').waitFor({ state: "visible" });
  return { ...session, server };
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

/** Specify a title when more than one other branch can be selected. */
export async function switchBranch(page: Page, title?: string) {
  const sheet = await openGameSettings(page);
  const target = title ? sheet.locator('[data-slot="surface-card"]', { hasText: title }) : sheet;
  await target.getByRole("button", { name: "Switch", exact: true }).click();
  await sheet.waitFor({ state: "hidden" });
  await waitForState(page, "idle");
}

/** The interrupted edit must belong only to its original turn, apart from both ordinary drafts. */
export async function assertParkedEdit(page: Page, revision: string, currentDraft: string, originalDraft = "") {
  const input = page.locator("[data-slot=composer-input]");
  assert.equal(await input.inputValue(), currentDraft);
  assert.ok((await page.locator(".composer-dock").innerText()).includes(revision), "interrupted edit is visible");
  await switchBranch(page);
  assert.equal(await input.inputValue(), originalDraft);
  await page.locator(".story .said-edit").last().click();
  assert.equal(await input.inputValue(), revision);
  await input.press("Escape");
  assert.equal(await input.inputValue(), originalDraft);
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

/** Polls an async predicate until true or throws on timeout (unlike `page.waitForFunction`, which treats any returned Promise as truthy). */
export async function waitUntil(check: () => Promise<boolean>, timeoutMs = 15_000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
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

export async function reloadGame(page: Page) {
  await page.reload();
  await waitForState(page, "idle");
}

export async function waitForRestore(page: Page, oldId: string) {
  await page.waitForFunction((id) => location.hash.startsWith("#/") && location.hash.slice(2) !== id &&
    document.documentElement.dataset.state === "idle", oldId);
}

/** Read the browser's persisted state independently of the application's save cache. */
export async function readIdbSaves(page: Page, includeDeleted = false): Promise<BrowserSaveRecord[]> {
  return page.evaluate(async (all) => {
    const result = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const open = indexedDB.open("covel-browser-saves", 1);
    open.onupgradeneeded = () => {
      if (!open.result.objectStoreNames.contains("saves")) open.result.createObjectStore("saves", { keyPath: "id" });
    };
    const db = await result(open);
    try {
      const rows: BrowserSaveRecord[] = await result(db.transaction("saves").objectStore("saves").getAll());
      return all ? rows : rows.filter((row) => !row.deleted);
    } finally { db.close(); }
  }, includeDeleted);
}

export async function openWorld(page: Page, title?: string) {
  if (title) await page.locator('[data-slot="world-selector"] button', { hasText: title }).click();
  await page.locator('[data-slot="home-hero"] button:has(svg.lucide-play)').first().click();
  await page.locator(".game").waitFor({ state: "visible" });
  await finishSetupChoices(page);
}

/** Starts a game from the home page using the demo model and finishes any character setup. */
export async function startDemoGame(page: Page, options: { world?: string; intro?: string } = {}): Promise<void> {
  await openWorld(page, options.world);
  if (options.intro !== undefined || (await page.locator(".story .prose").count()) === 0) {
    await sendAnswer(page, options.intro ?? "I am Ash");
  }
}

export async function callMethod(page: Page, name: string, input: unknown): Promise<void> {
  const ok = await page.evaluate(async ({ name, input }) => {
    const res = await fetch(`/games/${location.hash.slice(2)}/call`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, input, request: crypto.randomUUID() }),
    });
    return res.ok && Boolean(((await res.json()) as { ok?: boolean }).ok);
  }, { name, input });
  assert.equal(ok, true, `call ${name} should succeed`);
}

/** Submits a player response and waits for both the bubble and the narrator's reply to settle. */
export async function sendAnswer(page: Page, text: string): Promise<void> {
  const beforeProse = await page.locator(".story .prose").count();
  const form = page.locator('form[data-slot="composer"]');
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

/** Keep a history edit and a separate ordinary draft open while changing equipment. */
export async function prepareBagEdit(page: Page) {
  await sendAnswer(page, "I am Rowan.");
  await sendAnswer(page, "Inspect the barrow");
  const aside = page.locator("[data-slot=side-panel]");
  await aside.getByRole("tab", { name: "Bag" }).click();
  const input = page.locator("[data-slot=composer-input]");
  await input.fill("Next action");
  await page.locator(".story .said-edit").last().click();
  await input.fill("Edited action");
  return aside;
}

/** Triggers Undo from the topbar menu and waits for the story to revert. */
export async function undo(page: Page, label = "Undo"): Promise<void> {
  const beforeProse = await page.locator(".story .prose").count();
  const beforeSaid = await page.locator(".story .said").count();
  await page.locator('.game header [data-slot="dropdown-menu-trigger"]').last().click();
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

// Locator.click() can scroll an overflow-hidden ancestor that a player cannot scroll.
export async function assertExposed(target: Locator) {
  await waitUntil(() => target.evaluate((el) => {
    const { x, top, bottom, width } = el.getBoundingClientRect();
    return [top + 2, (top + bottom) / 2, bottom - 2].every((y) => el.contains(document.elementFromPoint(x + width / 2, y)));
  }), 3000, `${target} to be unobstructed before interaction`);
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

/** Waits for visible images to finish loading and asserts none are broken. */
export async function assertAllImagesLoaded(page: Page, label: string): Promise<void> {
  await page.waitForFunction(() =>
    [...document.querySelectorAll("img")].filter((img) => img.offsetParent !== null).every((img) => img.complete),
  );
  const broken = await page.evaluate(() =>
    [...document.querySelectorAll("img")]
      .filter((img) => img.offsetParent !== null && (!img.complete || img.naturalWidth === 0))
      .map((img) => img.src),
  );
  assert.deepEqual(broken, [], `${label}: broken images ${broken.join(", ")}`);
}

export const viewsEv = (seen: number, extra: Record<string, unknown> = {}) => ({
  type: "views", seen, undo: true, branches: [], status: [], panel: [], focus: [], ideas: [], scene: [], ...extra,
});

/** Run in the page. A finite HTTP response signals a disconnect, so keep the fixture open until navigation. */
export function mockGameEvents(events: unknown[]) {
  const send = window.fetch;
  window.fetch = async (input, init) => {
    if (!String(input).includes("/events?")) return send(input, init);
    window.fetch = send;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        const push = (event: unknown) => controller.enqueue(encoder.encode("data: " + JSON.stringify(event) + "\n\n"));
        events.forEach(push);
        const signal = init?.signal ?? undefined;
        window.addEventListener("test-sse", (event) => push((event as CustomEvent).detail), { signal });
        signal?.addEventListener("abort", () => controller.close(), { once: true });
      },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
  };
}

/** Creates a game via POST /games, navigates directly to it, and waits for `.game`. */
export async function createAndOpenGame(
  page: Page,
  world: string,
  options: { language?: string; gameplay?: string } = {},
): Promise<string> {
  const id = await page.evaluate(
    async ({ w, language, gameplay }) => {
      const res = await fetch("/games", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ world: w, language, extensions: [], ...(gameplay ? { gameplay } : {}) }),
      });
      if (!res.ok) throw new Error(`POST /games failed: ${res.status}`);
      return ((await res.json()) as { id: string }).id;
    },
    { w: world, language: options.language ?? "en", gameplay: options.gameplay },
  );
  await page.evaluate((gameId: string) => { location.hash = `#/${encodeURIComponent(gameId)}`; }, id);
  await page.locator(".game").waitFor({ state: "visible" });
  return id;
}

/** Pick the opening choices, leaving point allocation to the caller. */
export async function reachAllocator(page: Page, useKeyboardFirst = false) {
  let state = await waitForState(page, ["choice", "idle"]);
  const allocator = page.locator('[data-slot="point-buy"]');
  for (let i = 0; i < 8 && state === "choice"; i++) {
    if (await allocator.count()) {
      await allocator.waitFor();
      return allocator;
    }
    const prevFocus = (await page.locator(".focus").textContent()) ?? "";
    if (useKeyboardFirst && i === 0) {
      await page.keyboard.press("1");
    } else {
      await page.locator(".focus .choices button").first().click();
    }
    const handle = await page.waitForFunction((before: string) => {
      const next = document.documentElement.dataset.state ?? "";
      if (next === "idle") return next;
      if (next === "choice") {
        const text = document.querySelector(".focus")?.textContent ?? "";
        if (text && text !== before) return next;
      }
      return false;
    }, prevFocus);
    state = (await handle.jsonValue()) as string;
  }
  assert.equal(state, "idle", "opening choices did not finish");
}

/** Completes any opening setup choices or point-buy allocator until the game reaches `idle`. */
export async function finishSetupChoices(page: Page, options: { useKeyboardFirst?: boolean } = {}) {
  const allocator = await reachAllocator(page, options.useKeyboardFirst);
  if (!allocator) return;
  await allocator.locator('[data-slot="form-auto-fill"]').click();
  await allocator.locator('[data-slot="form-submit"]').click();
  await waitForState(page, "idle");
}

/** Builds a minimal valid RGB PNG buffer (default 1x1, or larger solid color for media tests). */
export function makeTestPng(width = 1, height = 1): Buffer<ArrayBuffer> {
  const chunk = (type: string, data: Buffer) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, "ascii");
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)) >>> 0, 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  const rows = Buffer.alloc((1 + width * 3) * height);
  for (let y = 0; y < height; y++) {
    const off = y * (1 + width * 3);
    for (let x = 0; x < width; x++) (rows[off + 1 + x * 3] = 56, rows[off + 2 + x * 3] = 92, rows[off + 3 + x * 3] = 148);
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Builds a minimal valid 8kHz 16-bit mono PCM WAV buffer. */
export function makeTestWav(seconds = 0.25): Buffer<ArrayBuffer> {
  const samples = Math.max(800, Math.round(8000 * seconds));
  const dataSize = samples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0); buf.writeUInt32LE(36 + dataSize, 4); buf.write("WAVEfmt ", 8);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(8000, 24); buf.writeUInt32LE(16000, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write("data", 36); buf.writeUInt32LE(dataSize, 40);
  return buf;
}

/** Starts a lightweight OpenAI-compatible mock server (chat JSON/SSE, speech WAV, image PNG) with optional override. */
export async function startMockAiServer(
  t: TestContext,
  options: {
    reply?: string | ((body: Record<string, unknown>) => string);
    onRequest?: (req: IncomingMessage, body: Record<string, unknown>, res: ServerResponse) => boolean | Promise<boolean>;
  } = {},
) {
  let requests = 0;
  let speechCalls = 0;
  let imageCalls = 0;
  const auths: string[] = [];
  const server = createHttpServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    requests++;
    if (typeof req.headers.authorization === "string") auths.push(req.headers.authorization);
    let body: Record<string, unknown> = {};
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>; } catch {}
    if (options.onRequest && (await options.onRequest(req, body, res))) return;
    const url = req.url ?? "";
    if (url.endsWith("/audio/speech")) {
      speechCalls++;
      res.writeHead(200, { "content-type": "audio/wav" }).end(makeTestWav());
      return;
    }
    if (url.endsWith("/images/generations")) {
      imageCalls++;
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({ created: 0, data: [{ b64_json: makeTestPng(16, 16).toString("base64") }] }),
      );
      return;
    }
    const reply = typeof options.reply === "function" ? options.reply(body) : options.reply ?? "OK";
    if (body.stream) {
      const chunk = JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: { content: reply }, finish_reason: "stop" }] });
      res.writeHead(200, { "content-type": "text/event-stream" }).end(`data: ${chunk}\n\ndata: [DONE]\n\n`);
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        id: "chatcmpl-1", object: "chat.completion", created: 0, model: "demo-chat",
        choices: [{ index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop" }],
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); }));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    auths,
    get requests() { return requests; },
    get speechCalls() { return speechCalls; },
    get imageCalls() { return imageCalls; },
  };
}
