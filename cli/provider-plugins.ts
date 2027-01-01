import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { fail, pick, translate, type Texts } from "#kernel";
import type {
  ProviderAccountView,
  ProviderAuthMethodView,
  ProviderCapability,
  ProviderPluginProtocol,
  ProviderPluginView,
  ProviderUsageView,
} from "./shared.ts";
import { commitFilePair, readBodyBuffer, readRegularJson, readRequestBodyBuffer } from "./host-io.ts";
import { keyNeedles, protocolToWireType, type PluginProviderTransport } from "./model-shared.ts";
import { parseJson, pluginManifest, type Packs, type PluginEntry } from "./packs.ts";
import { consent, snapshot, trustFile } from "./plugins.ts";
import { resolveProxyFetch } from "./proxy.ts";
import { readTexts } from "./texts.ts";

export type ProviderRequestShape = {
  endpointPath?: string;
  systemAs?: "instructions";
  defaultInstructions?: string;
  omit?: readonly string[];
  force?: Readonly<Record<string, unknown>>;
};

export type ResolvedProviderRequest = {
  accountId: string;
  generation: number;
  headers: Record<string, string>;
  secretTokens?: readonly string[];
  requestShape?: ProviderRequestShape;
};

export type ProviderAuthMethodSpec = {
  id: string;
  kind: "oauth" | "device" | "import";
  labelKey: string;
  descriptionKey?: string;
  inputPlaceholderKey?: string;
};

export type ProviderAuthStartResult =
  | {
      kind: "oauth";
      runId: string;
      authorizeUrl: string;
      loopbackActive: boolean;
      redirectUri: string;
      noteKey?: string;
      noteValues?: Record<string, string | number>;
    }
  | {
      kind: "device";
      runId: string;
      verifyUrl: string;
      userCode: string;
      intervalSec: number;
      expiresInSec: number;
    }
  | { kind: "import"; promptKey?: string };

export type ProviderAuthCompleteResult = {
  ok: true;
  account: ProviderAccountView;
};

export type ProviderAuthPollResult =
  | { status: "pending"; slowDown?: boolean }
  | { status: "authorized"; account: ProviderAccountView }
  | { status: "failed"; message: string };

export type LoopbackCallbackHandle =
  | {
      active: true;
      port: number;
      redirectUri: string;
      state: string;
      wait: () => Promise<{ code?: string; state?: string; error?: string }>;
      close: () => Promise<void>;
    }
  | { active: false; reason: string };

export type HostProviderSecrets = {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
};

export type HostProviderContext = {
  pluginId: string;
  fetch: typeof fetch;
  secrets: HostProviderSecrets;
  startLoopbackCallback?: (opts?: { state?: string; timeoutMs?: number }) => Promise<LoopbackCallbackHandle>;
};

export type HostProviderPluginModule = {
  id: string;
  provider: {
    id: string;
    authMethods: readonly ProviderAuthMethodSpec[];
    startAuth(methodId: string, input: Record<string, unknown>, ctx: HostProviderContext): Promise<ProviderAuthStartResult>;
    completeAuth(methodId: string, input: Record<string, unknown>, ctx: HostProviderContext): Promise<ProviderAuthCompleteResult>;
    pollAuth?(methodId: string, input: Record<string, unknown>, ctx: HostProviderContext): Promise<ProviderAuthPollResult>;
    listAccounts(ctx: HostProviderContext): Promise<ProviderAccountView[]>;
    setDefaultAccount?(accountId: string, ctx: HostProviderContext): Promise<void>;
    refreshAccount?(accountId: string, ctx: HostProviderContext): Promise<ProviderAccountView | null>;
    removeAccount?(accountId: string, ctx: HostProviderContext): Promise<void>;
    getUsage?(accountId: string, ctx: HostProviderContext): Promise<ProviderUsageView | null>;
    listModels(ctx: HostProviderContext, accountId?: string): Promise<string[]>;
    resolveRequest(
      ctx: HostProviderContext,
      opts: { accountId?: string; excludeAccountIds?: readonly string[]; forceRefresh?: boolean },
    ): Promise<ResolvedProviderRequest>;
    classifyError?(status: number, bodyText: string): "auth" | "rate_limit" | "retryable" | "fatal";
    onAccountError?(accountId: string, kind: "auth" | "rate_limit" | "retryable" | "fatal"): void;
    dispose?(): Promise<void> | void;
  };
};

type LoadedHostProvider = {
  entry: PluginEntry;
  sourceId: string;
  protocol: ProviderPluginProtocol;
  baseUrl: string;
  capabilities: readonly ProviderCapability[];
  allowedHttp: readonly { origin: string; methods: readonly string[] }[];
  texts: Texts;
  mod: HostProviderPluginModule;
  ctx: HostProviderContext;
  snapshotDir: string;
  isClosing: () => boolean;
  markClosing: () => void;
  markDisposed: () => void;
  closeLoopbacks: () => Promise<void>;
};

const MAX_PLUGIN_HTTP_BYTES = 16 * 1024 * 1024;
const DEFAULT_LOOPBACK_TIMEOUT_MS = 10 * 60_000;
const CALLBACK_OK_HTML =
  "<!doctype html><meta charset='utf-8'><title>Covel</title><body style='font-family:system-ui;padding:2rem;text-align:center'><h2>Sign-in received</h2><p>You may close this tab and return to Covel.</p></body>";

const vaultSchema = z.record(z.string(), z.unknown());

export const providerAuthStartSchema = z.strictObject({
  method: z.string().trim().min(1).max(64),
  input: z.record(z.string(), z.unknown()).optional(),
});
export const providerAuthCompleteSchema = z.strictObject({
  method: z.string().trim().min(1).max(64),
  runId: z.string().trim().min(1).max(128).optional(),
  input: z.record(z.string(), z.unknown()).default({}),
});
export const providerAuthPollSchema = z.strictObject({
  method: z.string().trim().min(1).max(64),
  runId: z.string().trim().min(1).max(128),
});
export const providerAccountActionSchema = z.strictObject({
  action: z.enum(["set_default", "refresh", "remove", "usage"]),
  accountId: z.string().trim().min(1).max(128),
});

const SECRET_KEY_RE = /token|secret|apikey|api_key|password/i;

function collectVaultSecrets(value: unknown, out: string[]): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) collectVaultSecrets(item, out);
    return;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === "string" && v.length >= 12 && SECRET_KEY_RE.test(k)) out.push(v);
    else if (v && typeof v === "object") collectVaultSecrets(v, out);
  }
}

function createPluginVault(
  secretsDir: string | undefined,
  pluginId: string,
  allowed: boolean,
  onSecrets?: (tokens: readonly string[]) => void,
  isActive: () => boolean = () => true,
): HostProviderSecrets {
  const deny = (): never => { throw fail("not_allowed", `Plugin ${pluginId} does not have secret storage permission`); };
  if (!allowed || !secretsDir) {
    return { get: async () => deny(), set: async () => deny(), delete: async () => deny() };
  }
  const safeName = pluginId.replace(/[^a-z0-9.-]/gi, "_");
  const path = join(secretsDir, `${safeName}.json`);
  const assertActive = () => {
    if (!isActive()) throw fail("unavailable", `Provider plugin "${pluginId}" was unloaded`);
  };
  const report = (data: Record<string, unknown>) => {
    if (!onSecrets) return;
    const found: string[] = [];
    collectVaultSecrets(data, found);
    if (found.length > 0) onSecrets(found);
  };
  const readAll = () => {
    const data = readRegularJson(path, (v) => vaultSchema.parse(v), "Plugin secrets file") ?? {};
    report(data);
    return data;
  };
  const writeAll = (data: Record<string, unknown>) => {
    assertActive();
    report(data);
    mkdirSync(secretsDir, { recursive: true });
    const hasKeys = Object.keys(data).length > 0;
    commitFilePair([{ path, content: hasKeys ? `${JSON.stringify(data, null, 2)}\n` : undefined, mode: 0o600, label: "Plugin secrets" }]);
  };
  try { readAll(); } catch {}
  return {
    async get<T = unknown>(key: string): Promise<T | undefined> {
      assertActive();
      const data = readAll();
      return Object.hasOwn(data, key) ? (data[key] as T) : undefined;
    },
    async set(key: string, value: unknown): Promise<void> {
      assertActive();
      const data = readAll();
      data[key] = value;
      writeAll(data);
    },
    async delete(key: string): Promise<void> {
      assertActive();
      const data = readAll();
      if (!Object.hasOwn(data, key)) return;
      delete data[key];
      writeAll(data);
    },
  };
}

function fetchTarget(input: Parameters<typeof fetch>[0], init: Parameters<typeof fetch>[1], defaultMethod: string) {
  const isReq = input instanceof Request;
  let rawUrl: string;
  if (typeof input === "string") rawUrl = input;
  else if (input instanceof URL) rawUrl = input.href;
  else rawUrl = input.url;
  const method = (init?.method ?? (isReq ? input.method : defaultMethod)).toUpperCase();
  let rawBody: BodyInit | null | undefined;
  if (method !== "GET" && method !== "HEAD") {
    if (init?.body !== undefined) rawBody = init.body;
    else if (isReq) rawBody = input.body;
  }
  return { rawUrl, method, rawBody, reqSignal: init?.signal ?? (isReq ? input.signal : undefined) };
}

function mergeFetchHeaders(input: Parameters<typeof fetch>[0], init: Parameters<typeof fetch>[1]): Headers {
  const headers = new Headers(input instanceof Request ? input.headers : undefined);
  if (init?.headers) new Headers(init.headers).forEach((v, k) => headers.set(k, v));
  return headers;
}

function closeHttpServer(srv: Server): Promise<void> {
  return new Promise((done) => {
    if (!srv.listening) return done();
    srv.closeAllConnections();
    srv.close(() => done());
  });
}

function readSnapshotTexts(folder: string, files: Map<string, Buffer>): Texts {
  for (const key of files.keys()) {
    if (key.startsWith("texts/")) return readTexts(join(folder, "texts"), files);
  }
  return {};
}

const pickText = (map: Readonly<Record<string, string>>, language: string, fallback: string, anyLocale = true): string =>
  pick(map, language) ?? (anyLocale ? Object.values(map)[0] : undefined) ?? fallback;

function createScopedFetch(
  pluginId: string,
  allowedHttp: readonly { origin: string; methods: readonly string[] }[],
  getBaseFetch: () => typeof fetch,
  isActive: () => boolean = () => true,
  extraSignal?: AbortSignal,
): typeof fetch {
  return async (input, init) => {
    if (!isActive()) throw fail("unavailable", `Provider plugin "${pluginId}" was unloaded`);
    const { rawUrl, method, rawBody, reqSignal } = fetchTarget(input, init, "GET");
    const url = URL.parse(rawUrl);
    if (!url || (url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) {
      throw fail("not_allowed", `Plugin ${pluginId} attempted an invalid URL`);
    }
    const permitted = allowedHttp.some((rule) => rule.origin === url.origin && rule.methods.includes(method));
    if (!permitted) throw fail("not_allowed", `Plugin ${pluginId} is not permitted to send ${method} to ${url.origin}`);
    const baseFetch = getBaseFetch();
    const timeout = AbortSignal.timeout(30_000);
    const signals = [timeout, ...(reqSignal ? [reqSignal] : []), ...(extraSignal ? [extraSignal] : [])];
    const signal = signals.length === 1 ? timeout : AbortSignal.any(signals);
    const headers = mergeFetchHeaders(input, init);
    const bodyBuf = rawBody !== undefined && rawBody !== null
      ? await readRequestBodyBuffer(rawBody, headers, MAX_PLUGIN_HTTP_BYTES, { onLimit: () => fail("save_too_large", "Request body too large"), signal })
      : undefined;
    if (bodyBuf !== undefined || rawBody === null) headers.delete("content-length");
    if (!isActive()) throw fail("unavailable", `Provider plugin "${pluginId}" was unloaded`);
    return baseFetch(url.href, { ...init, method, headers, body: bodyBuf ? new Uint8Array(bodyBuf) : undefined, redirect: "error", signal });
  };
}

function assertSafeExternalUrl(raw: string, label: string): void {
  const parsed = URL.parse(raw);
  if (!parsed || parsed.username || parsed.password) throw fail("not_allowed", `Invalid ${label}`);
  const isLoopback = parsed.protocol === "http:" && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]");
  if (parsed.protocol !== "https:" && !isLoopback) {
    throw fail("not_allowed", `${label} must use https://`);
  }
}

function materializeSnapshotDir(files: ReadonlyMap<string, Buffer>): string {
  const dir = mkdtempSync(join(tmpdir(), "covel-host-"));
  try {
    for (const [rel, buf] of files) {
      const dest = resolve(dir, rel);
      if (!dest.startsWith(`${dir}/`) && !dest.startsWith(`${dir}\\`)) throw fail("not_allowed", "Invalid snapshot path");
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      writeFileSync(dest, buf, { mode: 0o600 });
    }
    return dir;
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

function createLoopbackFactory(
  spec: { path: string; ports: readonly number[] },
  activeServers: Set<Server>,
): NonNullable<HostProviderContext["startLoopbackCallback"]> {
  return async (opts) => {
    const expectedState = opts?.state?.trim() || randomBytes(24).toString("base64url");
    const timeoutMs = Math.min(opts?.timeoutMs ?? DEFAULT_LOOPBACK_TIMEOUT_MS, DEFAULT_LOOPBACK_TIMEOUT_MS);
    for (const port of spec.ports) {
      let settled = false;
      let resolveWait!: (value: { code?: string; state?: string; error?: string }) => void;
      let rejectWait!: (err: Error) => void;
      const waitPromise = new Promise<{ code?: string; state?: string; error?: string }>((res, rej) => {
        resolveWait = res;
        rejectWait = rej;
      });
      // Prevent ERR_UNHANDLED_REJECTION if a plugin closes the handle before awaiting wait().
      waitPromise.catch(() => {});
      const srv = createServer((req, res) => {
        const parsed = URL.parse(req.url ?? "/", `http://localhost:${port}`);
        if (req.method !== "GET" || !parsed || parsed.pathname !== spec.path) {
          res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("Not found");
          return;
        }
        const code = parsed.searchParams.get("code") ?? undefined;
        const state = parsed.searchParams.get("state") ?? undefined;
        const error = parsed.searchParams.get("error") ?? undefined;
        // Require matching state and a code/error before accepting; stray requests must not abort or hijack login.
        if (!state || state !== expectedState || (!code && !error)) {
          res.writeHead(400, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" }).end("Invalid OAuth callback");
          return;
        }
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
        }).end(CALLBACK_OK_HTML);
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolveWait({ ...(code ? { code } : {}), state, ...(error ? { error } : {}) });
          void close();
        }
      });
      const close = () => {
        clearTimeout(timer);
        activeServers.delete(srv);
        if (!settled) {
          settled = true;
          rejectWait(new Error("Loopback callback closed"));
        }
        return closeHttpServer(srv);
      };
      const timer = setTimeout(() => { void close(); }, timeoutMs).unref();
      const bound = await new Promise<boolean>((done) => {
        srv.once("error", () => done(false));
        srv.listen(port, "127.0.0.1", () => done(true));
      });
      if (!bound) {
        clearTimeout(timer);
        continue;
      }
      activeServers.add(srv);
      return {
        active: true,
        port,
        redirectUri: `http://localhost:${port}${spec.path}`,
        state: expectedState,
        wait: () => waitPromise,
        close,
      };
    }
    return { active: false, reason: "port_in_use" };
  };
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : ""))
    .filter(Boolean)
    .join("\n");
}

/** Shapes an outgoing JSON request body according to a plugin's declarative requestShape. */
export function applyRequestShape(body: Record<string, unknown>, shape?: ProviderRequestShape): Record<string, unknown> {
  if (!shape) return body;
  const next: Record<string, unknown> = { ...body };
  if (shape.systemAs === "instructions" && Array.isArray(next.input)) {
    const lifted: string[] = [];
    if (typeof next.instructions === "string" && next.instructions.trim()) lifted.push(next.instructions.trim());
    const kept: unknown[] = [];
    for (const item of next.input) {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const rec = item as { role?: unknown; content?: unknown };
        if (rec.role === "system" || rec.role === "developer") {
          const text = extractTextFromContent(rec.content).trim();
          if (text) lifted.push(text);
          continue;
        }
      }
      kept.push(item);
    }
    next.input = kept;
    next.instructions = lifted.length > 0 ? lifted.join("\n\n") : (shape.defaultInstructions ?? "You are a helpful assistant.");
  } else if (shape.systemAs === "instructions" && (typeof next.instructions !== "string" || !next.instructions.trim())) {
    next.instructions = shape.defaultInstructions ?? "You are a helpful assistant.";
  }
  for (const field of shape.omit ?? []) delete next[field];
  if (shape.force) Object.assign(next, shape.force);
  return next;
}

/** Aggregates a Responses SSE stream into a single JSON Response for non-streaming SDK calls (e.g. testConnection). */
export async function aggregateResponsesSse(res: Response, signal?: AbortSignal): Promise<Response> {
  const ct = (res.headers.get("content-type") ?? "").toLowerCase();
  if (!ct.includes("text/event-stream") || !res.body) return res;
  const rawBuf = await readBodyBuffer(res.body, MAX_PLUGIN_HTTP_BYTES, { onLimit: () => fail("save_too_large", "Response exceeded limit"), signal });
  const text = (rawBuf ?? Buffer.alloc(0)).toString("utf8");
  let completed: unknown, failed: unknown;
  for (const frame of text.split(/\r?\n\r?\n/)) {
    const dataLines = frame.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart());
    if (dataLines.length === 0) continue;
    const raw = dataLines.join("\n").trim();
    if (!raw || raw === "[DONE]") continue;
    try {
      const ev = JSON.parse(raw) as { type?: string; response?: unknown; error?: unknown };
      if (ev.type === "response.completed" && ev.response) completed = ev.response;
      else if (ev.type === "response.failed" || ev.type === "error") failed = ev;
    } catch {}
  }
  if (completed) {
    return new Response(JSON.stringify(completed), { status: 200, headers: { "content-type": "application/json" } });
  }
  if (failed) {
    return new Response(JSON.stringify(failed), { status: 502, headers: { "content-type": "application/json" } });
  }
  return new Response(JSON.stringify({ error: { message: "Incomplete response stream" } }), { status: 502, headers: { "content-type": "application/json" } });
}

function resolveShapedUrl(rawUrl: string, baseUrl: string, endpointPath?: string): URL {
  const target = URL.parse(rawUrl);
  const base = URL.parse(baseUrl);
  if (!target || !base || target.origin !== base.origin || target.username || target.password) {
    throw fail("not_allowed", "Plugin inference request targeted an unexpected origin");
  }
  const basePrefix = base.pathname.replace(/\/+$/, "");
  let resolved: URL;
  if (!endpointPath) {
    resolved = target;
  } else {
    if (/[\\?#]/.test(endpointPath) || endpointPath.split("/").includes("..")) {
      throw fail("not_allowed", "Plugin requestShape endpointPath is invalid");
    }
    const cleanBase = baseUrl.replace(/\/+$/, "");
    const cleanSuffix = endpointPath.startsWith("/") ? endpointPath : `/${endpointPath}`;
    const parsed = URL.parse(`${cleanBase}${cleanSuffix}`);
    if (!parsed || parsed.origin !== base.origin) {
      throw fail("not_allowed", "Plugin requestShape endpointPath escaped provider origin");
    }
    if (!parsed.search && target.search) parsed.search = target.search;
    resolved = parsed;
  }
  const inPrefix = basePrefix === "" || resolved.pathname === basePrefix || resolved.pathname.startsWith(`${basePrefix}/`);
  if (!inPrefix) {
    throw fail("not_allowed", "Plugin inference request escaped declared provider baseUrl path");
  }
  return resolved;
}

function validateHostProviderModule(mod: unknown, entry: PluginEntry): HostProviderPluginModule {
  const rec = mod && typeof mod === "object" ? (mod as Partial<HostProviderPluginModule>) : null;
  const prov = rec?.provider && typeof rec.provider === "object" ? rec.provider : null;
  if (!rec || rec.id !== entry.id) throw new Error(`Expected host provider plugin export with id "${entry.id}"`);
  if (!prov || prov.id !== entry.provider?.id) throw new Error(`Expected provider.id "${entry.provider?.id}"`);
  if (!Array.isArray(prov.authMethods)) throw new Error("provider.authMethods must be an array");
  for (const fn of ["startAuth", "completeAuth", "listAccounts", "listModels", "resolveRequest"] as const) {
    if (typeof prov[fn] !== "function") throw new Error(`provider.${fn} must be a function`);
  }
  return rec as HostProviderPluginModule;
}

/** Validates an external host provider plugin package statically and (when trusted) checks its module exports offline. */
export async function validateHostProviderPack(entry: PluginEntry, gamesPath?: string): Promise<string[]> {
  const problems: string[] = [];
  if (entry.scope !== "host" || !entry.provider) return ["Not a host provider plugin"];
  let trusted: Record<string, string> = {};
  if (gamesPath && gamesPath !== ":memory:") {
    try { trusted = trustFile(gamesPath).trusted; } catch (error) { problems.push(error instanceof Error ? error.message : String(error)); return problems; }
  }
  let snap: ReturnType<typeof snapshot>;
  try { snap = snapshot(entry.folder, true); }
  catch (error) { problems.push(error instanceof Error ? error.message : String(error)); return problems; }
  const { files, digest } = snap;
  try { readSnapshotTexts(entry.folder, files); }
  catch (error) { problems.push(error instanceof Error ? error.message : String(error)); }
  const expected = consent(digest, [], undefined, "host");
  if (trusted[entry.id] !== expected) {
    problems.push(`${entry.id}: not trusted`);
    return problems;
  }
  const snapDir = materializeSnapshotDir(files);
  try {
    const imported = await import(pathToFileURL(join(snapDir, "index.ts")).href);
    const mod = validateHostProviderModule(imported.default, entry);
    const offlineFetch: typeof fetch = async () => { throw fail("not_allowed", "Network calls are disabled during pack check"); };
    const mem = new Map<string, unknown>();
    const ctx: HostProviderContext = {
      pluginId: entry.id,
      fetch: offlineFetch,
      secrets: {
        get: async <T = unknown>(k: string) => mem.get(k) as T | undefined,
        set: async (k: string, v: unknown) => { mem.set(k, v); },
        delete: async (k: string) => { mem.delete(k); },
      },
    };
    const accounts = await mod.provider.listAccounts(ctx);
    if (!Array.isArray(accounts)) problems.push("listAccounts must return an array");
    const models = await mod.provider.listModels(ctx);
    if (!Array.isArray(models)) problems.push("listModels must return an array");
    await mod.provider.dispose?.();
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  } finally {
    rmSync(snapDir, { recursive: true, force: true });
  }
  return problems;
}

export type ProviderPluginManager = ReturnType<typeof createProviderPluginManager>;

/** Manages trusted out-of-sandbox host provider plugins (private mode only). */
export function createProviderPluginManager(options: {
  gamesPath?: string;
  modelsPath?: string;
  fetch?: typeof fetch;
}) {
  const loadedByPlugin = new Map<string, LoadedHostProvider>();
  const loadedBySource = new Map<string, LoadedHostProvider>();
  const loadProblems = new Map<string, { entry: PluginEntry; message: string }>();
  const MAX_ACTIVE_SECRETS = 256;
  const activeSecrets = new Set<string>();
  let sortedSecrets: readonly string[] = [];
  const refreshLocks = new Map<string, Promise<ResolvedProviderRequest>>();

  const registerSecrets = (tokens?: readonly string[]) => {
    let changed = false;
    for (const token of tokens ?? []) {
      for (const needle of keyNeedles(token)) {
        if (activeSecrets.has(needle)) { activeSecrets.delete(needle); activeSecrets.add(needle); continue; }
        activeSecrets.add(needle);
        changed = true;
      }
    }
    while (activeSecrets.size > MAX_ACTIVE_SECRETS) {
      const oldest = activeSecrets.values().next().value;
      if (oldest === undefined) break;
      activeSecrets.delete(oldest);
      changed = true;
    }
    if (changed) sortedSecrets = [...activeSecrets].sort((a, b) => b.length - a.length);
  };
  const scrub = (text: string): string => {
    let out = text;
    for (const needle of sortedSecrets) out = out.replaceAll(needle, "***");
    return out;
  };
  const scrubTerms = (): readonly string[] => sortedSecrets;

  const getBaseFetch = (override?: typeof fetch): typeof fetch => {
    if (override) return override;
    if (options.fetch) return options.fetch;
    return resolveProxyFetch(options.modelsPath) ?? globalThis.fetch;
  };

  let lifecycleQueue: Promise<unknown> = Promise.resolve();
  const serializeLifecycle = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = lifecycleQueue.then(fn, fn);
    lifecycleQueue = run.catch(() => {});
    return run;
  };

  async function disposeUnlocked(): Promise<void> {
    const items = [...loadedByPlugin.values()];
    for (const item of items) item.markClosing();
    loadedByPlugin.clear();
    loadedBySource.clear();
    loadProblems.clear();
    // Block new refreshes first, drain and commit already-started refreshes, then fence secrets and tear down.
    try {
      if (refreshLocks.size > 0) await Promise.allSettled([...refreshLocks.values()]);
      for (const item of items) {
        try {
          try { await item.closeLoopbacks(); } catch {}
          try { await item.mod.provider.dispose?.(); } catch {}
        } finally {
          item.markDisposed();
          try { rmSync(item.snapshotDir, { recursive: true, force: true }); } catch {}
        }
      }
    } finally {
      refreshLocks.clear();
    }
  }

  function dispose(): Promise<void> {
    return serializeLifecycle(disposeUnlocked);
  }

  async function loadHostProviderEntry(entry: PluginEntry, recorded: string, secretsDir: string): Promise<void> {
    let snapDir: string | undefined;
    try {
      const { files, digest } = snapshot(entry.folder, true);
      if (recorded !== consent(digest, [], undefined, "host")) return;
      const manifestRaw = files.get("plugin.json")?.toString("utf8");
      if (!manifestRaw) throw new Error("Missing plugin.json in verified snapshot");
      const manifest = pluginManifest.parse(parseJson(manifestRaw, join(entry.folder, "plugin.json")));
      if (manifest.id !== entry.id || manifest.scope !== "host" || !manifest.provider) {
        throw new Error("Manifest in verified snapshot does not match host provider entry");
      }
      const texts = readSnapshotTexts(entry.folder, files);
      snapDir = materializeSnapshotDir(files);
      const imported = await import(pathToFileURL(join(snapDir, "index.ts")).href);
      const verifiedEntry: PluginEntry = {
        ...entry,
        title: manifest.title,
        summary: manifest.summary,
        permissions: manifest.permissions,
        provider: manifest.provider,
      };
      const mod = validateHostProviderModule(imported.default, verifiedEntry);
      const servers = new Set<Server>();
      const allowedHttp = manifest.permissions?.http ?? [];
      let instanceClosing = false;
      let instanceActive = true;
      const ctx: HostProviderContext = {
        pluginId: manifest.id,
        fetch: createScopedFetch(manifest.id, allowedHttp, () => getBaseFetch(), () => instanceActive),
        secrets: createPluginVault(secretsDir, manifest.id, Boolean(manifest.permissions?.secrets), registerSecrets, () => instanceActive),
        ...(manifest.permissions?.loopback ? { startLoopbackCallback: createLoopbackFactory(manifest.permissions.loopback, servers) } : {}),
      };
      const sourceId = `${manifest.id}/${manifest.provider.id}`;
      const item: LoadedHostProvider = {
        entry: verifiedEntry,
        sourceId,
        protocol: manifest.provider.protocol,
        baseUrl: manifest.provider.baseUrl,
        capabilities: manifest.provider.capabilities,
        allowedHttp,
        texts,
        mod,
        ctx,
        snapshotDir: snapDir,
        isClosing: () => instanceClosing,
        markClosing: () => { instanceClosing = true; },
        markDisposed: () => { instanceClosing = true; instanceActive = false; },
        closeLoopbacks: async () => {
          for (const srv of [...servers]) { servers.delete(srv); await closeHttpServer(srv); }
        },
      };
      loadedByPlugin.set(manifest.id, item);
      loadedBySource.set(sourceId, item);
    } catch (error) {
      if (snapDir) rmSync(snapDir, { recursive: true, force: true });
      loadProblems.set(entry.id, { entry, message: error instanceof Error ? error.message : String(error) });
    }
  }

  function reload(packs: Packs): Promise<void> {
    return serializeLifecycle(async () => {
      await disposeUnlocked();
      if (!options.gamesPath || options.gamesPath === ":memory:") return;
      let trusted: Record<string, string> = {};
      try { trusted = trustFile(options.gamesPath).trusted; } catch { return; }
      const secretsDir = join(dirname(resolve(options.gamesPath)), "plugin-secrets");
      for (const entry of packs.plugins.values()) {
        if (!entry.external || entry.scope !== "host" || !entry.provider) continue;
        const recorded = Object.hasOwn(trusted, entry.id) ? trusted[entry.id] : undefined;
        if (recorded) await loadHostProviderEntry(entry, recorded, secretsDir);
      }
    });
  }

  function requireLoaded(pluginId: string): LoadedHostProvider {
    const item = loadedByPlugin.get(pluginId);
    if (!item) throw fail("not_found", `Provider plugin "${pluginId}" is not loaded or not trusted`);
    return item;
  }

  function requireSource(sourceId: string): LoadedHostProvider {
    const item = loadedBySource.get(sourceId);
    if (!item) throw fail("unavailable", `Provider plugin "${sourceId}" is not loaded or not trusted`);
    return item;
  }

  async function resolveSingleFlightRefresh(
    item: LoadedHostProvider,
    accountId: string,
    failedGen: number,
  ): Promise<ResolvedProviderRequest> {
    const lockKey = `${item.sourceId}:${accountId}`;
    for (;;) {
      if (item.isClosing()) throw fail("unavailable", `Provider plugin "${item.entry.id}" is reloading`);
      const existing = refreshLocks.get(lockKey);
      if (!existing) break;
      const shared = await existing;
      if (shared.generation > failedGen) return shared;
    }
    let work: Promise<ResolvedProviderRequest> | undefined;
    work = (async () => {
      await Promise.resolve();
      try {
        const current = await item.mod.provider.resolveRequest(item.ctx, { accountId });
        if (current.generation > failedGen) { registerSecrets(current.secretTokens); return current; }
        const refreshed = await item.mod.provider.resolveRequest(item.ctx, { accountId, forceRefresh: true });
        if (refreshed.generation <= failedGen) throw fail("unavailable", `Provider plugin "${item.entry.id}" did not advance credential generation`);
        registerSecrets(refreshed.secretTokens);
        return refreshed;
      } finally { if (refreshLocks.get(lockKey) === work) refreshLocks.delete(lockKey); }
    })();
    refreshLocks.set(lockKey, work);
    return work;
  }

  function resolveTransport(sourceId: string, pinnedAccount?: string, fetchOverride?: typeof fetch): PluginProviderTransport {
    const item = requireSource(sourceId);
    const wireType = protocolToWireType(item.protocol);
    const transportFetch: typeof fetch = async (input, init) => {
      const { rawUrl, method, rawBody } = fetchTarget(input, init, "POST");
      const baseHeaders = mergeFetchHeaders(input, init);
      const isFormData = rawBody instanceof FormData;
      const bodyBuf = rawBody === undefined
        ? undefined
        : await readRequestBodyBuffer(rawBody, baseHeaders, MAX_PLUGIN_HTTP_BYTES, { onLimit: () => fail("save_too_large", "Request body too large"), signal: init?.signal ?? undefined });
      let parsedBody: Record<string, unknown> | undefined;
      if (!isFormData && bodyBuf && bodyBuf.byteLength > 0) {
        try {
          const parsed = JSON.parse(bodyBuf.toString("utf8"));
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) parsedBody = parsed as Record<string, unknown>;
        } catch {}
      }
      const callerWantedStream = parsedBody?.stream === true;
      const triedAccounts: string[] = [];
      const maxAttempts = pinnedAccount ? 1 : 4;
      const baseFetch = getBaseFetch(fetchOverride);

      const sendWithCredential = async (cred: ResolvedProviderRequest): Promise<Response> => {
        registerSecrets(cred.secretTokens);
        const shapedUrl = resolveShapedUrl(rawUrl, item.baseUrl, cred.requestShape?.endpointPath);
        const allowedMethod = item.allowedHttp.some((rule) => rule.origin === shapedUrl.origin && rule.methods.includes(method));
        if (!allowedMethod) throw fail("not_allowed", `Plugin ${item.entry.id} is not permitted to send ${method} to ${shapedUrl.origin}`);
        const outHeaders = new Headers(baseHeaders);
        outHeaders.delete("authorization");
        outHeaders.delete("x-api-key");
        outHeaders.delete("x-goog-api-key");
        outHeaders.delete("content-length");
        for (const [k, v] of Object.entries(cred.headers)) outHeaders.set(k, v);
        let finalBody: BodyInit | undefined;
        if (parsedBody) finalBody = JSON.stringify(applyRequestShape(parsedBody, cred.requestShape));
        else if (bodyBuf) finalBody = new Uint8Array(bodyBuf);
        const forcedStream = cred.requestShape?.force?.stream === true;
        const res = await baseFetch(shapedUrl.href, {
          method,
          headers: outHeaders,
          body: finalBody,
          redirect: "error",
          signal: init?.signal ?? undefined,
        });
        if (res.ok && forcedStream && !callerWantedStream) {
          return aggregateResponsesSse(res, init?.signal ?? undefined);
        }
        return res;
      };

      const classifyRes = async (r: Response): Promise<"auth" | "rate_limit" | "retryable" | "fatal"> => {
        if (item.mod.provider.classifyError) {
          const text = await r.clone().text().catch(() => "");
          return item.mod.provider.classifyError(r.status, text);
        }
        return r.status === 401 ? "auth" : r.status === 429 ? "rate_limit" : "fatal";
      };

      let lastRes: Response | undefined;
      let nextCred: ResolvedProviderRequest | undefined;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (!nextCred && item.isClosing()) {
          if (lastRes) return lastRes;
          throw fail("unavailable", `Provider plugin "${item.entry.id}" is reloading`);
        }
        const cred = nextCred ?? await item.mod.provider.resolveRequest(item.ctx, {
          ...(pinnedAccount ? { accountId: pinnedAccount } : {}),
          ...(triedAccounts.length > 0 ? { excludeAccountIds: triedAccounts } : {}),
        });
        nextCred = undefined;
        let res = await sendWithCredential(cred);
        if (res.ok) return res;

        let errKind = await classifyRes(res);
        if (errKind === "auth") {
          let refreshed: ResolvedProviderRequest | undefined;
          try { refreshed = await resolveSingleFlightRefresh(item, cred.accountId, cred.generation); } catch {}
          if (refreshed) {
            await res.body?.cancel().catch(() => {});
            res = await sendWithCredential(refreshed);
            if (res.ok) return res;
            errKind = await classifyRes(res);
          }
        }

        item.mod.provider.onAccountError?.(cred.accountId, errKind);
        lastRes = res;
        triedAccounts.push(cred.accountId);
        if (pinnedAccount || item.isClosing() || (errKind !== "auth" && errKind !== "rate_limit")) return res;
        // Probe and cache next candidate account before consuming current response body.
        try {
          nextCred = await item.mod.provider.resolveRequest(item.ctx, { excludeAccountIds: triedAccounts });
          await res.body?.cancel().catch(() => {});
        } catch {
          return res;
        }
      }
      return lastRes!;
    };

    return {
      wireType,
      baseURL: item.baseUrl,
      fetch: transportFetch,
      capabilities: item.capabilities,
      scrub,
      scrubTerms,
    };
  }

  function basePluginView(entry: PluginEntry, language: string, anyLocale = true) {
    const prov = entry.provider!;
    return {
      pluginId: entry.id,
      sourceId: `${entry.id}/${prov.id}`,
      providerId: prov.id,
      title: pickText(entry.title, language, entry.id, anyLocale),
      label: pickText(prov.label, language, prov.id, anyLocale),
      protocol: prov.protocol,
      baseUrl: prov.baseUrl,
      capabilities: [...prov.capabilities],
      defaultModels: [...prov.defaultModels],
    };
  }

  async function listViews(language: string): Promise<ProviderPluginView[]> {
    const out: ProviderPluginView[] = [];
    for (const item of loadedByPlugin.values()) {
      const tr = (key?: string) => (key ? translate(item.texts, language, key) ?? key : undefined);
      let accounts: ProviderAccountView[] = [];
      let problem: string | undefined;
      try { accounts = await item.mod.provider.listAccounts(item.ctx); }
      catch (error) { problem = scrub(error instanceof Error ? error.message : String(error)); }
      const authMethods: ProviderAuthMethodView[] = item.mod.provider.authMethods.map((m) => ({
        id: m.id,
        kind: m.kind,
        label: tr(m.labelKey) ?? m.id,
        ...(m.descriptionKey ? { description: tr(m.descriptionKey) } : {}),
        ...(m.inputPlaceholderKey ? { inputPlaceholder: tr(m.inputPlaceholderKey) } : {}),
      }));
      out.push({
        ...basePluginView(item.entry, language),
        authMethods,
        accounts,
        ready: !problem && accounts.some((a) => a.status !== "needs_reauth"),
        ...(problem ? { problem } : {}),
      });
    }
    for (const { entry, message } of loadProblems.values()) {
      out.push({
        ...basePluginView(entry, language, false),
        authMethods: [],
        accounts: [],
        ready: false,
        problem: scrub(message),
      });
    }
    return out;
  }

  async function discoverModels(
    sourceId: string,
    accountId?: string,
    opts?: { fetch?: typeof fetch; signal?: AbortSignal },
  ): Promise<{ ok: true; models: string[] } | { ok: false; error: string }> {
    try {
      const item = requireSource(sourceId);
      const ctx = opts?.fetch || opts?.signal
        ? { ...item.ctx, fetch: createScopedFetch(item.entry.id, item.allowedHttp, () => getBaseFetch(opts.fetch), () => !item.isClosing(), opts.signal) }
        : item.ctx;
      const list = await item.mod.provider.listModels(ctx, accountId);
      const clean = [...new Set(list.map((m) => m.trim()).filter((m) => m.length > 0 && m.length <= 200))];
      return { ok: true, models: clean };
    } catch (error) {
      return { ok: false, error: scrub(error instanceof Error ? error.message : String(error)) };
    }
  }

  function getSourceInfo(sourceId: string): { baseUrl: string; protocol: ProviderPluginProtocol; capabilities: readonly ProviderCapability[] } | undefined {
    const item = loadedBySource.get(sourceId);
    return item ? { baseUrl: item.baseUrl, protocol: item.protocol, capabilities: item.capabilities } : undefined;
  }

  function scrubFailure(error: unknown): never {
    if (error && typeof error === "object" && "code" in error && "message" in error) {
      const err = error as { code: string; message: string; retryable?: boolean };
      throw fail(err.code as Parameters<typeof fail>[0], scrub(String(err.message)), { retryable: Boolean(err.retryable) });
    }
    throw fail("unavailable", scrub(error instanceof Error ? error.message : String(error)));
  }

  async function startAuth(pluginId: string, raw: z.input<typeof providerAuthStartSchema>, language: string) {
    const item = requireLoaded(pluginId);
    const input = providerAuthStartSchema.parse(raw);
    try {
      const res = await item.mod.provider.startAuth(input.method, input.input ?? {}, item.ctx);
      if (res.kind === "oauth") {
        assertSafeExternalUrl(res.authorizeUrl, "authorizeUrl");
        if (res.noteKey) {
          const note = translate(item.texts, language, res.noteKey, res.noteValues) ?? res.noteKey;
          return { ...res, note };
        }
      }
      if (res.kind === "device") {
        assertSafeExternalUrl(res.verifyUrl, "verifyUrl");
      }
      if (res.kind === "import" && res.promptKey) {
        const prompt = translate(item.texts, language, res.promptKey) ?? res.promptKey;
        return { ...res, prompt };
      }
      return res;
    } catch (error) {
      scrubFailure(error);
    }
  }

  async function completeAuth(pluginId: string, raw: z.input<typeof providerAuthCompleteSchema>) {
    const item = requireLoaded(pluginId);
    const input = providerAuthCompleteSchema.parse(raw);
    const payload = input.runId ? { ...input.input, runId: input.runId } : input.input;
    try {
      return await item.mod.provider.completeAuth(input.method, payload, item.ctx);
    } catch (error) {
      scrubFailure(error);
    }
  }

  async function pollAuth(pluginId: string, raw: z.input<typeof providerAuthPollSchema>): Promise<ProviderAuthPollResult> {
    const item = requireLoaded(pluginId);
    const input = providerAuthPollSchema.parse(raw);
    if (!item.mod.provider.pollAuth) throw fail("not_allowed", "Polling is not supported for this auth method");
    try {
      const res = await item.mod.provider.pollAuth(input.method, { runId: input.runId }, item.ctx);
      return res.status === "failed" ? { status: "failed", message: scrub(res.message) } : res;
    } catch (error) {
      scrubFailure(error);
    }
  }

  async function manageAccount(pluginId: string, raw: z.input<typeof providerAccountActionSchema>) {
    const item = requireLoaded(pluginId);
    const input = providerAccountActionSchema.parse(raw);
    try {
      if (input.action === "set_default") {
        if (!item.mod.provider.setDefaultAccount) throw fail("not_allowed", "Default account switching is not supported");
        await item.mod.provider.setDefaultAccount(input.accountId, item.ctx);
        return { ok: true as const };
      }
      if (input.action === "refresh") {
        if (!item.mod.provider.refreshAccount) throw fail("not_allowed", "Account refresh is not supported");
        const account = await item.mod.provider.refreshAccount(input.accountId, item.ctx);
        return { ok: true as const, account };
      }
      if (input.action === "remove") {
        if (!item.mod.provider.removeAccount) throw fail("not_allowed", "Account removal is not supported");
        await item.mod.provider.removeAccount(input.accountId, item.ctx);
        return { ok: true as const };
      }
      if (!item.mod.provider.getUsage) throw fail("not_allowed", "Usage reporting is not supported");
      const usage = await item.mod.provider.getUsage(input.accountId, item.ctx);
      return { ok: true as const, usage };
    } catch (error) {
      scrubFailure(error);
    }
  }

  return {
    reload,
    dispose,
    listViews,
    resolveTransport,
    discoverModels,
    getSourceInfo,
    startAuth,
    completeAuth,
    pollAuth,
    manageAccount,
    scrub,
    scrubTerms,
  };
}
