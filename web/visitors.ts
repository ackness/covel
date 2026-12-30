import { createHash, randomBytes } from "node:crypto";
import { globSync, readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { createKernel, fail, type Kernel, type Plugin, type Texts } from "#kernel";
import { findPacks, packFile, worldsFolder, type Packs } from "../cli/packs.ts";
import { discoverEndpointModels } from "../cli/models.ts";
import { loadPlugins } from "../cli/plugins.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { models, testConnection } from "../plugins/models/index.ts";
import { createMemoryStorage, defaultStorageMemoryLimits, type StorageMemoryLimits } from "../plugins/storage-memory/index.ts";
import { createModelRelay } from "./model-relay.ts";
import { resolveBuildInfo } from "./build-info.ts";
import {
  cleanVisitorParams, createSafeModelFetch, parseAllowedModels, resolveVisitorEndpoint, scrubVisitorKey, isPublicModelCatalog,
  modelIdSchema, visitorModelDiscoverySchema, visitorModelSaveSchema, visitorModelTestSchema,
  type AllowedModelEntry, type DnsLookupFn, type VisitorModelState,
} from "./public-models.ts";

const COOKIE_NAME = "covel_visitor";
const TOKEN_RE = /^[A-Za-z0-9_-]{32,64}$/;
const MAX_RATE_BUCKETS = 10_000;
const MAX_IDLE_TOMBSTONES = 10_000;

export type PublicOptions = {
  worlds?: string; themes?: string; maxVisitors?: number; idleTtlMs?: number; rateWindowMs?: number;
  ipRateLimit?: number; visitorRateLimit?: number; maxStreamsPerVisitor?: number; storage?: StorageMemoryLimits;
  trustProxy?: boolean; secureCookies?: boolean; now?: () => number; random?: () => number;
  allowedModels?: readonly string[]; allowLoopback?: boolean; dnsLookup?: DnsLookupFn; modelFetch?: typeof fetch;
  publicBuild?: { repository?: string; commit?: string };
};

type RateBucket = { count: number; resetAt: number };
type MemoryStore = ReturnType<typeof createMemoryStorage>;
type ActiveVisitorModel = VisitorModelState & { abort: AbortController };
type VisitorRecord = {
  key: string; kernel: Kernel; storage: MemoryStore; readers: Map<ServerResponse, string>;
  lastActive: number; inFlight: number; mutateQueue: Promise<unknown>; modelRev: string;
  model?: ActiveVisitorModel;
};
export type VisitorModelView = { type: VisitorModelState["type"]; url: string; model: string; hasKey: boolean; params?: VisitorModelState["params"] };
export type VisitorSession = {
  kernel: Kernel; storage: MemoryStore; readers: Map<ServerResponse, string>; isNew: boolean;
  isActive: () => boolean;
  runMutation: <T>(fn: () => Promise<T>) => Promise<T>;
  getModelView: () => VisitorModelView | undefined; getModelRev: () => string;
  setModel: (next: VisitorModelState | undefined) => void;
  getActiveFor: (type: VisitorModelState["type"], url: string) => { apiKey: string; signal: AbortSignal } | undefined;
  release: () => void; rollbackNew: (response: ServerResponse) => void;
};

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");
const positiveInt = (value: number | undefined, fallback: number, name: string) => {
  const n = value ?? fallback;
  if (!Number.isInteger(n) || n < 1) throw new RangeError(`${name} must be a positive integer`);
  return n;
};
const lastHeader = (raw: string | string[] | undefined) =>
  (Array.isArray(raw) ? raw.join(",") : raw)?.split(",").map((s) => s.trim()).filter(Boolean).at(-1);

function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

export function webDemo(packs: Packs, allowModel?: boolean) {
  const worlds = [...packs.worlds.values()].filter((w) => !w.extends);
  const bundled = worlds.filter((w) => w.folder === join(worldsFolder, w.id));
  const worldHints = bundled.filter((w) => !worlds.some((other) =>
    other !== w && Object.values(other.title).some((title) => Object.values(w.title).includes(title)))).map((w) => ({
    id: w.id,
    cast: w.cast?.map((actor) => actor.name) ?? [],
    // shortcut: match exact bundled documents until model requests expose a world id.
    texts: globSync("world.*.md", { cwd: w.folder }).map((file) => readFileSync(packFile(w.folder, file), "utf8")),
  }));
  return modelDemo(undefined, { allowModel, worldHints });
}

/** Creates an isolated per-visitor kernel pool for public demo mode: official bundled plugins only, in-memory storage, zero disk writes. */
export async function createPublicVisitors(options: PublicOptions = {}) {
  const maxVisitors = positiveInt(options.maxVisitors, 100, "maxVisitors");
  const idleTtlMs = positiveInt(options.idleTtlMs, 30 * 60_000, "idleTtlMs");
  const rateWindowMs = positiveInt(options.rateWindowMs, 60_000, "rateWindowMs");
  const ipRateLimit = positiveInt(options.ipRateLimit, 120, "ipRateLimit");
  const visitorRateLimit = positiveInt(options.visitorRateLimit, 60, "visitorRateLimit");
  const maxStreamsPerVisitor = positiveInt(options.maxStreamsPerVisitor, 8, "maxStreamsPerVisitor");
  const trustProxy = options.trustProxy === true;
  const secureCookies = options.secureCookies === true;
  const now = options.now ?? Date.now;
  const storageLimits = options.storage ?? {};
  const maxStepsPerGame = positiveInt(storageLimits.maxStepsPerGame, defaultStorageMemoryLimits.maxStepsPerGame, "maxStepsPerGame");
  const maxBytes = positiveInt(storageLimits.maxBytes, defaultStorageMemoryLimits.maxBytes, "maxBytes");
  // Bound HTTP restore payload above maxBytes to cover {"covel":1,"steps":[...]} wrapper and step commas while storage enforces exact maxBytes.
  const maxRestoreBytes = maxBytes + maxStepsPerGame * 2 + 4096;
  const policy = parseAllowedModels(options.allowedModels, options.allowLoopback === true);
  const enabled = policy.view.allowed.length > 0;
  const clientIp = (request: IncomingMessage) =>
    (trustProxy ? lastHeader(request.headers["x-forwarded-for"]) : undefined) ?? request.socket.remoteAddress ?? "unknown";
  const relay = policy.view.relay ? createModelRelay(clientIp) : undefined;
  function makeFetch(endpoint: AllowedModelEntry, apiKey: string | undefined, signal?: AbortSignal, onBlocked?: (err: Error) => void) {
    if (endpoint.relay) return relay!.transport(endpoint, signal);
    return createSafeModelFetch([endpoint], {
      dnsLookup: options.dnsLookup, transport: options.modelFetch, signal, onBlocked,
      scrub: apiKey ? (text) => scrubVisitorKey(text, apiKey) : undefined,
    });
  }

  // Never scan outside packs or trusted.json in public mode; strip any external plugin even from custom folders.
  const packs: Packs = findPacks({ worlds: options.worlds, themes: options.themes });
  for (const [id, entry] of packs.plugins) if (entry.external) packs.plugins.delete(id);
  const { plugins, texts }: { plugins: Plugin[]; texts: Record<string, Texts> } = await loadPlugins(packs);
  if (plugins.some((p) => packs.plugins.get(p.id)?.external)) throw new Error("External plugins are forbidden in public mode");
  const resolvedBuild = resolveBuildInfo(options.publicBuild);
  const publicBuild = resolvedBuild.commit
    ? { repository: resolvedBuild.repository, commit: resolvedBuild.commit }
    : { repository: resolvedBuild.repository };
  const poolEpoch = randomBytes(8).toString("hex");
  const publicDemo = webDemo(packs, enabled);

  const sessions = new Map<string, VisitorRecord>();
  const ipBuckets = new Map<string, RateBucket>();
  const visitorBuckets = new Map<string, RateBucket>();
  const idleEvicted = new Map<string, number>();
  const idleTombstoneTtlMs = Math.max(idleTtlMs, 60 * 60_000);
  let disposed = false;

  function recordIdleEviction(key: string): void {
    const t = now();
    idleEvicted.delete(key);
    if (idleEvicted.size >= MAX_IDLE_TOMBSTONES) {
      for (const [k, exp] of idleEvicted) if (exp <= t) idleEvicted.delete(k);
      if (idleEvicted.size >= MAX_IDLE_TOMBSTONES) idleEvicted.delete(idleEvicted.keys().next().value!);
    }
    idleEvicted.set(key, t + idleTombstoneTtlMs);
  }

  function consumeRate(buckets: Map<string, RateBucket>, key: string, limit: number): void {
    const t = now();
    const existing = buckets.get(key);
    if (existing && existing.resetAt > t) {
      if (existing.count >= limit) throw fail("rate_limited", "Too many requests", { retryable: true });
      existing.count += 1;
      return;
    }
    if (buckets.size >= MAX_RATE_BUCKETS) {
      for (const [k, b] of buckets) if (b.resetAt <= t) buckets.delete(k);
      if (buckets.size >= MAX_RATE_BUCKETS) buckets.delete(buckets.keys().next().value!);
    }
    buckets.set(key, { count: 1, resetAt: t + rateWindowMs });
  }

  function replaceModel(record: VisitorRecord, next: VisitorModelState | undefined): void {
    const prev = record.model;
    record.model = next ? { ...next, abort: new AbortController() } : undefined;
    record.modelRev = randomBytes(8).toString("hex");
    prev?.abort.abort(fail("cancelled", "Model configuration changed"));
  }

  function disposeRecord(record: VisitorRecord, idle = false): void {
    replaceModel(record, undefined);
    sessions.delete(record.key);
    visitorBuckets.delete(record.key);
    if (idle) recordIdleEviction(record.key);
    for (const reader of record.readers.keys()) {
      if (!reader.writableEnded) {
        if (idle) reader.write('data: {"type":"idle"}\n\n');
        reader.end();
      }
    }
    record.readers.clear();
    void record.kernel.list()
      .then((list) => Promise.all(list.map((g) => record.kernel.remove(g.game).catch(() => {}))))
      .catch(() => {})
      .finally(() => record.storage.clear());
  }

  function sweep(): number {
    const t = now();
    let evicted = 0;
    for (const record of [...sessions.values()]) {
      if (record.inFlight === 0 && t - record.lastActive >= idleTtlMs) { disposeRecord(record, true); evicted += 1; }
    }
    for (const [k, b] of ipBuckets) if (b.resetAt <= t) ipBuckets.delete(k);
    for (const [k, exp] of idleEvicted) if (exp <= t) idleEvicted.delete(k);
    return evicted;
  }

  const timer = setInterval(sweep, Math.min(Math.max(Math.floor(idleTtlMs / 2), 1000), 60_000));
  timer.unref();

  function toModelView(m?: VisitorModelState): VisitorModelView | undefined {
    return m ? { type: m.type, url: m.endpoint.url, model: m.model, hasKey: Boolean(m.apiKey), ...(m.params ? { params: m.params } : {}) } : undefined;
  }

  function wrap(record: VisitorRecord, isNew: boolean): VisitorSession {
    record.inFlight += 1;
    let released = false;
    return {
      kernel: record.kernel, storage: record.storage, readers: record.readers, isNew,
      isActive: () => !disposed && sessions.get(record.key) === record,
      runMutation<T>(fn: () => Promise<T>): Promise<T> {
        const run = record.mutateQueue.then(fn, fn);
        record.mutateQueue = run.catch(() => {});
        return run;
      },
      getModelView: () => toModelView(record.model), getModelRev: () => record.modelRev,
      setModel(next) { replaceModel(record, next); },
      getActiveFor(type, url) {
        return record.model && record.model.type === type && record.model.endpoint.url === url
          ? { apiKey: record.model.apiKey, signal: record.model.abort.signal }
          : undefined;
      },
      release() {
        if (released) return;
        released = true;
        record.inFlight = Math.max(0, record.inFlight - 1);
        record.lastActive = now();
      },
      rollbackNew(response: ServerResponse) {
        if (!isNew || record.storage.stats().games > 0 || record.model) return;
        if (!response.headersSent) response.removeHeader("set-cookie");
        disposeRecord(record);
      },
    };
  }

  function checkRequest(request: IncomingMessage) {
    if (request.method !== "GET" && request.method !== "HEAD" && typeof request.headers.origin === "string") {
      const origin = URL.parse(request.headers.origin);
      const expectedHost = (trustProxy ? lastHeader(request.headers["x-forwarded-host"]) : undefined) ?? request.headers.host;
      if (!origin || !expectedHost || origin.host.toLowerCase() !== expectedHost.toLowerCase())
        throw fail("not_allowed", "Not from another website");
    }
    const reply = relay?.claimReply(request);
    if (!reply) consumeRate(ipBuckets, clientIp(request), ipRateLimit);
    return reply;
  }

  function lookup(request: IncomingMessage): VisitorSession | undefined {
    const token = readCookie(request.headers.cookie, COOKIE_NAME);
    if (!token || !TOKEN_RE.test(token)) return undefined;
    const key = hashToken(token);
    const record = sessions.get(key);
    if (!record) return undefined;
    if (record.inFlight === 0 && now() - record.lastActive >= idleTtlMs) { disposeRecord(record, true); return undefined; }
    consumeRate(visitorBuckets, key, visitorRateLimit);
    record.lastActive = now();
    return wrap(record, false);
  }

  function acquire(request: IncomingMessage, response: ServerResponse): VisitorSession {
    if (disposed) throw fail("unavailable", "Server is shutting down", { retryable: true });
    const existing = lookup(request);
    if (existing) return existing;
    sweep();
    if (sessions.size >= maxVisitors) throw fail("unavailable", "Server is busy; try again later", { retryable: true });
    const token = randomBytes(32).toString("base64url");
    const key = hashToken(token);
    const storage = createMemoryStorage(storageLimits);
    const record: VisitorRecord = { key, kernel: undefined as unknown as Kernel, storage, readers: new Map(), lastActive: now(), inFlight: 0, mutateQueue: Promise.resolve(), modelRev: randomBytes(8).toString("hex") };
    const modelPlugin = enabled
      ? models(
          () => {
            const m = record.model;
            if (!m) return {};
            return {
              config: {
                providers: { visitor: { ...(m.type !== "openai-compatible" ? { type: m.type } : {}), url: m.endpoint.url } },
                text: { default: `visitor/${m.model}` },
                ...(m.params ? { params: { default: m.params } } : {}),
              },
              keys: { visitor: { url: m.endpoint.url, key: m.apiKey, ...(m.type !== "openai-compatible" ? { type: m.type } : {}) } },
              fetch: makeFetch(m.endpoint, m.apiKey, m.abort.signal),
              signal: m.abort.signal,
            };
          },
          { fallback: publicDemo },
        )
      : publicDemo;
    record.kernel = createKernel({ texts, plugins: [storage.plugin, modelPlugin, ...plugins], random: options.random });
    sessions.set(key, record);
    consumeRate(visitorBuckets, key, visitorRateLimit);
    const secure = secureCookies || Boolean((request.socket as { encrypted?: boolean }).encrypted) ||
      (trustProxy && lastHeader(request.headers["x-forwarded-proto"])?.toLowerCase() === "https");
    response.setHeader("set-cookie", `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Lax; Path=/${secure ? "; Secure" : ""}`);
    return wrap(record, true);
  }

  return {
    packs, publicBuild, poolEpoch, maxRestoreBytes, retryAfterSeconds: Math.max(1, Math.ceil(rateWindowMs / 1000)), checkRequest, lookup, acquire, sweep,
    modelPolicy: enabled ? policy.view : undefined, relay,
    parseVisitorModel(raw: unknown, existing?: VisitorSession): VisitorModelState | undefined {
      if (!enabled) throw fail("not_allowed", "Disabled on a public server");
      const parsed = visitorModelSaveSchema.safeParse(raw);
      if (!parsed.success) throw fail("invalid_input", "This request has the wrong shape");
      const input = parsed.data;
      if (input.expectedRev !== undefined && (existing ? existing.getModelRev() : poolEpoch) !== input.expectedRev) throw fail("conflict", "Model state changed");
      if ("clear" in input) return undefined;
      const endpoint = resolveVisitorEndpoint(input, policy);
      const apiKey = input.apiKey || existing?.getActiveFor(input.type, endpoint.url)?.apiKey || "";
      if (!apiKey && !endpoint.relay) throw fail("invalid_input", "An API key is required");
      return { type: input.type, endpoint, model: input.model, apiKey, params: cleanVisitorParams(input.params) };
    },
    async probeVisitorModel(raw: unknown, discover: boolean, existing?: VisitorSession, signal?: AbortSignal) {
      if (!enabled) throw fail("not_allowed", "Disabled on a public server");
      const parsed = discover ? visitorModelDiscoverySchema.safeParse(raw) : visitorModelTestSchema.safeParse(raw);
      if (!parsed.success) throw fail(discover ? "not_allowed" : "invalid_input", "This request has the wrong shape");
      const input = parsed.data;
      const endpoint = resolveVisitorEndpoint(input, policy);
      const reused = !input.apiKey ? existing?.getActiveFor(input.type, endpoint.url) : undefined;
      const apiKey = input.apiKey || reused?.apiKey;
      if (!apiKey && !endpoint.relay && !(discover && isPublicModelCatalog(input.type, endpoint.url))) {
        throw fail("invalid_input", "An API key is required");
      }
      const signals = [signal, reused?.signal].filter((s): s is AbortSignal => s != null);
      const testSignal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
      if (testSignal?.aborted) return { ok: false, error: "Cancelled" };
      let blocked: Error | undefined;
      const target = {
        type: input.type, url: endpoint.url, apiKey: apiKey ?? "",
        fetch: makeFetch(endpoint, apiKey, testSignal, (err) => { blocked ??= err; }),
      };
      if (input.model === undefined) {
        const list = await discoverEndpointModels(target, { signal: testSignal, textOnly: true });
        if (blocked) throw blocked;
        if (list.ok) list.models = list.models.filter((id) => modelIdSchema.safeParse(id).success);
        return list;
      }
      const result = await testConnection({ ...target, provider: "visitor", model: input.model });
      if (blocked) throw blocked;
      return result;
    },
    wasIdleEvicted(request: IncomingMessage): boolean {
      const token = readCookie(request.headers.cookie, COOKIE_NAME);
      if (!token || !TOKEN_RE.test(token)) return false;
      const key = hashToken(token);
      const exp = idleEvicted.get(key);
      if (exp === undefined) return false;
      if (exp <= now()) { idleEvicted.delete(key); return false; }
      return true;
    },
    require(request: IncomingMessage) {
      const session = lookup(request);
      if (!session) throw fail("not_found", "No such game");
      return session;
    },
    guardStream(session: VisitorSession) {
      if (session.readers.size >= maxStreamsPerVisitor) throw fail("rate_limited", "Too many open streams", { retryable: true });
    },
    guardRestore(session: VisitorSession, file: unknown) {
      if (!file || typeof file !== "object") return;
      const { covel, steps } = file as { covel?: unknown; steps?: unknown };
      if (covel !== 1 || !Array.isArray(steps) || steps.length === 0) return;
      const bytes = steps.reduce<number>((sum, item) => sum + Buffer.byteLength(JSON.stringify(item), "utf8"), 0);
      if (!session.storage.canFit(steps.length, bytes, true)) throw fail("save_too_large", "Memory limit reached");
    },
    stats: () => ({ visitors: sessions.size }),
    disposeAll() {
      disposed = true;
      relay?.close();
      clearInterval(timer);
      for (const record of [...sessions.values()]) disposeRecord(record);
      ipBuckets.clear();
      visitorBuckets.clear();
      idleEvicted.clear();
    },
  };
}

export type PublicVisitors = Awaited<ReturnType<typeof createPublicVisitors>>;
