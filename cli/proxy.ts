import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { Readable } from "node:stream";
import tls from "node:tls";
import { z } from "zod";
import { fail } from "#kernel";

const CTRL = /[\x00-\x1f\x7f]/;
const HOP_BY_HOP = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade",
]);
const SENSITIVE_ON_REDIRECT = ["authorization", "cookie", "proxy-authorization", "x-api-key", "x-goog-api-key"];
const NULL_BODY = new Set([101, 204, 205, 304]);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

export type ParsedProxy = {
  origin: string;
  protocol: "http:" | "https:";
  hostname: string;
  port: number;
  username?: string;
  password?: string;
};
export type EffectiveProxy = { httpProxy?: ParsedProxy; httpsProxy?: ParsedProxy; noProxy: string[] };
export type NetworkView = {
  proxyUrl: string;
  noProxy: string[];
  useEnv: boolean;
  hasAuth: boolean;
  effectiveSource: "config" | "env" | "none";
  envProxy?: string;
};

const networkConfigSchema = z.strictObject({
  proxyUrl: z.string().max(512).optional(),
  noProxy: z.array(z.string().max(255)).max(64).default([]),
  useEnv: z.boolean().default(true),
});
const networkAuthSchema = z.strictObject({
  url: z.string().min(1).max(512),
  username: z.string().max(256).default(""),
  password: z.string().max(512).default(""),
});
export const saveNetworkSchema = z.strictObject({
  proxyUrl: z.string().max(512).default(""),
  noProxy: z.array(z.string().max(255)).max(64).default([]),
  useEnv: z.boolean().default(true),
  username: z.string().max(256).optional(),
  password: z.string().max(512).optional(),
  clearAuth: z.boolean().default(false),
});

type NetworkConfig = z.infer<typeof networkConfigSchema>;
type NetworkAuth = z.infer<typeof networkAuthSchema>;

const unbracket = (host: string) => (host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host);

/** Redacts URL userinfo, password params, Proxy-Authorization headers, and literal secrets. */
export function scrubProxySecrets(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const s of [...new Set(secrets.filter(Boolean))].sort((a, b) => b.length - a.length)) out = out.replaceAll(s, "***");
  return out
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@#]+@/gi, "$1***@")
    .replace(/([?&]password)=[^&\s#]+/gi, "$1=***")
    .replace(/(proxy-authorization\s*:\s*\S+\s+)\S+/gi, "$1***");
}

function safeDecode(value: string): string {
  try { return decodeURIComponent(value); } catch { throw fail("invalid_input", "Proxy URL contains invalid percent-encoding"); }
}

/** Validates an HTTP(S) proxy URL strictly and splits out any embedded credentials. */
export function parseProxyUrl(raw: string): ParsedProxy {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512 || CTRL.test(trimmed)) throw fail("invalid_input", "Invalid proxy URL");
  let parsed: URL;
  try { parsed = new URL(trimmed); } catch { throw fail("invalid_input", "Invalid proxy URL"); }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw fail("invalid_input", "Proxy URL must use http:// or https://");
  if (!parsed.hostname || (parsed.pathname !== "" && parsed.pathname !== "/") || parsed.search || parsed.hash)
    throw fail("invalid_input", "Proxy URL must be an origin (http://host:port)");
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw fail("invalid_input", "Proxy URL port is invalid");
  const hasCreds = parsed.username !== "" || parsed.password !== "";
  const username = hasCreds ? safeDecode(parsed.username) : undefined;
  const password = hasCreds ? safeDecode(parsed.password) : undefined;
  if (username !== undefined && (CTRL.test(username) || username.includes(":"))) throw fail("invalid_input", "Proxy username is invalid");
  if (password !== undefined && CTRL.test(password)) throw fail("invalid_input", "Proxy password is invalid");
  return {
    origin: parsed.origin, protocol: parsed.protocol, hostname: unbracket(parsed.hostname), port,
    ...(username !== undefined ? { username } : {}), ...(password !== undefined ? { password } : {}),
  };
}

/** Validates and normalizes NO_PROXY host entries. */
export function parseNoProxy(entries: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of entries) {
    const entry = raw.trim();
    if (!entry) continue;
    if (entry.length > 255 || CTRL.test(entry) || /[\s/@?#]/.test(entry)) throw fail("invalid_input", "Invalid bypass list entry");
    const key = entry.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
    if (out.length > 64) throw fail("invalid_input", "Too many bypass list entries");
  }
  return out;
}

/** Matches a target URL against NO_PROXY entries without domain-suffix spoofing. */
export function shouldBypassProxy(target: URL, noProxy: readonly string[]): boolean {
  if (noProxy.length === 0) return false;
  const host = unbracket(target.hostname.toLowerCase()).replace(/\.$/, "");
  const port = target.port || (target.protocol === "https:" ? "443" : "80");
  for (const item of noProxy) {
    const rule = item.trim().toLowerCase();
    if (!rule) continue;
    if (rule === "*") return true;
    let ruleHost = rule;
    let rulePort = "";
    if (rule.startsWith("[")) {
      const end = rule.indexOf("]");
      if (end < 0) continue;
      ruleHost = rule.slice(1, end);
      if (rule[end + 1] === ":") rulePort = rule.slice(end + 2);
    } else {
      const idx = rule.indexOf(":");
      if (idx > 0 && idx === rule.lastIndexOf(":")) { ruleHost = rule.slice(0, idx); rulePort = rule.slice(idx + 1); }
    }
    if (rulePort && rulePort !== port) continue;
    const bare = ruleHost.replace(/^\.+/, "").replace(/\.$/, "");
    if (!bare) continue;
    if (isIP(bare) !== 0 ? host === bare : host === bare || host.endsWith(`.${bare}`)) return true;
  }
  return false;
}

const siblingFile = (modelsPath: string, suffix: string) => {
  const base = basename(modelsPath);
  return join(dirname(modelsPath), base === "models.json" ? suffix : `${base}.${suffix}`);
};
export const networkPathOf = (modelsPath: string) => siblingFile(modelsPath, "network.json");
export const networkKeysPathOf = (modelsPath: string) => siblingFile(modelsPath, "network.keys.json");

function statNoFollow(path: string) {
  try { return lstatSync(path); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw e; }
}

function readRegularJson<T>(path: string, schema: z.ZodType<T>, label: string): T | undefined {
  const stat = statNoFollow(path);
  if (!stat) return undefined;
  if (!stat.isFile()) throw fail("internal", `${label} must be a regular file`);
  try { return schema.parse(JSON.parse(readFileSync(path, "utf8"))); } catch { throw fail("internal", `${label} is invalid`); }
}

function restrictOwnerOnly(path: string, mode: number): void {
  if (process.platform === "win32") {
    let principal = userInfo().username;
    try {
      const sid = /S-\d+(?:-\d+)+/.exec(execFileSync("whoami", ["/user", "/fo", "csv", "/nh"], { encoding: "utf8" }))?.[0];
      if (sid) principal = `*${sid}`;
    } catch {}
    execFileSync("icacls", [path, "/inheritance:r", "/grant:r", `${principal}:(F)`], { stdio: "ignore" });
  } else chmodSync(path, mode);
}

/** Atomically writes a regular file (refusing symlinks), locking down owner-only permissions before secret writes. */
export function writeAtomicFile(path: string, content: string, mode?: number): void {
  const folder = dirname(path);
  const folderStat = statNoFollow(folder);
  if (folderStat && !folderStat.isDirectory()) throw fail("internal", "Settings folder must be a directory");
  if (!folderStat) mkdirSync(folder, { recursive: true });
  const existing = statNoFollow(path);
  if (existing && !existing.isFile()) throw fail("internal", "Settings file must be a regular file");
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    if (mode !== undefined) {
      writeFileSync(tmp, "", { encoding: "utf8", mode, flag: "wx" });
      restrictOwnerOnly(tmp, mode);
      writeFileSync(tmp, content, "utf8");
    } else writeFileSync(tmp, content, { encoding: "utf8", flag: "wx" });
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

function removeRegular(path: string): void {
  const stat = statNoFollow(path);
  if (!stat) return;
  if (!stat.isFile()) throw fail("internal", "Settings file must be a regular file");
  rmSync(path, { force: true });
}

export function readNetworkConfig(modelsPath?: string): NetworkConfig | undefined {
  if (!modelsPath) return undefined;
  const config = readRegularJson(networkPathOf(modelsPath), networkConfigSchema, "Network config");
  if (!config) return undefined;
  if (config.proxyUrl) {
    const parsed = parseProxyUrl(config.proxyUrl);
    if (parsed.username !== undefined || parsed.password !== undefined)
      throw fail("internal", "Network config must not contain credentials");
    config.proxyUrl = parsed.origin;
  }
  config.noProxy = parseNoProxy(config.noProxy);
  return config;
}

const readNetworkAuth = (modelsPath?: string) =>
  modelsPath ? readRegularJson(networkKeysPathOf(modelsPath), networkAuthSchema, "Network credentials file") : undefined;

const tryParseEnv = (raw?: string) => {
  const value = raw?.trim();
  if (!value) return undefined;
  try { return parseProxyUrl(value); } catch { return undefined; }
};

/** Reads HTTP(S)_PROXY and NO_PROXY from environment variables. */
export function readEnvProxy(env: NodeJS.ProcessEnv = process.env): EffectiveProxy | undefined {
  const all = tryParseEnv(env.all_proxy || env.ALL_PROXY);
  const httpProxy = tryParseEnv(env.http_proxy || env.HTTP_PROXY) ?? all;
  const httpsProxy = tryParseEnv(env.https_proxy || env.HTTPS_PROXY) ?? all;
  if (!httpProxy && !httpsProxy) return undefined;
  let noProxy: string[] = [];
  try { noProxy = parseNoProxy((env.no_proxy || env.NO_PROXY || "").split(",")); } catch {}
  return { ...(httpProxy ? { httpProxy } : {}), ...(httpsProxy ? { httpsProxy } : {}), noProxy };
}

/** Resolves active proxy settings from saved files (falling back to env when useEnv is enabled). */
export function readEffectiveProxy(modelsPath?: string, env: NodeJS.ProcessEnv = process.env): EffectiveProxy | undefined {
  const config = readNetworkConfig(modelsPath);
  if (config?.proxyUrl) {
    const parsed = parseProxyUrl(config.proxyUrl);
    const saved = readNetworkAuth(modelsPath);
    const auth = saved && saved.url === parsed.origin && (saved.username || saved.password) ? saved : undefined;
    const proxy: ParsedProxy = { ...parsed, ...(auth ? { username: auth.username, password: auth.password } : {}) };
    return { httpProxy: proxy, httpsProxy: proxy, noProxy: config.noProxy };
  }
  if (config?.useEnv === false) return undefined;
  const fromEnv = readEnvProxy(env);
  if (!fromEnv) return undefined;
  return { ...fromEnv, noProxy: parseNoProxy([...fromEnv.noProxy, ...(config?.noProxy ?? [])]) };
}

/** Credential-free view of network settings safe to send to web clients. */
export function describeNetwork(modelsPath?: string, env: NodeJS.ProcessEnv = process.env): NetworkView {
  const config = readNetworkConfig(modelsPath);
  const auth = readNetworkAuth(modelsPath);
  const proxyUrl = config?.proxyUrl ?? "";
  const useEnv = config?.useEnv ?? true;
  const noProxy = config?.noProxy ?? [];
  const hasAuth = Boolean(proxyUrl && auth && auth.url === proxyUrl && (auth.username || auth.password));
  const fromEnv = readEnvProxy(env);
  const envProxy = fromEnv?.httpsProxy?.origin ?? fromEnv?.httpProxy?.origin;
  const effectiveSource = proxyUrl ? "config" : useEnv && envProxy ? "env" : "none";
  return { proxyUrl, noProxy, useEnv, hasAuth, effectiveSource, ...(envProxy ? { envProxy } : {}) };
}

/** Saves non-secret proxy config in network.json and credentials (0o600) in network.keys.json. */
export function saveNetwork(modelsPath: string, raw: z.input<typeof saveNetworkSchema>, env: NodeJS.ProcessEnv = process.env): NetworkView {
  const input = saveNetworkSchema.parse(raw);
  const noProxy = parseNoProxy(input.noProxy);
  const oldAuth = readNetworkAuth(modelsPath);
  const trimmedUrl = input.proxyUrl.trim();
  if (!trimmedUrl) {
    removeRegular(networkKeysPathOf(modelsPath));
    if (input.useEnv && noProxy.length === 0) removeRegular(networkPathOf(modelsPath));
    else writeAtomicFile(networkPathOf(modelsPath), `${JSON.stringify({ noProxy, useEnv: input.useEnv }, null, 2)}\n`);
    return describeNetwork(modelsPath, env);
  }
  const parsed = parseProxyUrl(trimmedUrl);
  const fieldUser = input.username?.trim();
  const fieldPass = input.password;
  if (fieldUser && (CTRL.test(fieldUser) || fieldUser.includes(":"))) throw fail("invalid_input", "Proxy username is invalid");
  if (fieldPass && CTRL.test(fieldPass)) throw fail("invalid_input", "Proxy password is invalid");

  let nextAuth: NetworkAuth | undefined;
  if (!input.clearAuth) {
    if (parsed.username !== undefined || parsed.password !== undefined) {
      if (parsed.username || parsed.password) nextAuth = { url: parsed.origin, username: parsed.username ?? "", password: parsed.password ?? "" };
    } else if (fieldUser || fieldPass) {
      nextAuth = { url: parsed.origin, username: fieldUser ?? "", password: fieldPass ?? "" };
    } else if (oldAuth && oldAuth.url === parsed.origin && (oldAuth.username || oldAuth.password)) {
      nextAuth = oldAuth;
    }
  }
  writeAtomicFile(networkPathOf(modelsPath), `${JSON.stringify({ proxyUrl: parsed.origin, noProxy, useEnv: input.useEnv }, null, 2)}\n`);
  if (nextAuth) writeAtomicFile(networkKeysPathOf(modelsPath), `${JSON.stringify(nextAuth, null, 2)}\n`, 0o600);
  else removeRegular(networkKeysPathOf(modelsPath));
  return describeNetwork(modelsPath, env);
}

const proxyAuth = (p: ParsedProxy) =>
  p.username || p.password ? `Basic ${Buffer.from(`${p.username ?? ""}:${p.password ?? ""}`).toString("base64")}` : undefined;

function collectSecrets(p: ParsedProxy): string[] {
  const auth = proxyAuth(p);
  return [
    ...(auth ? [auth, auth.slice(6)] : []),
    ...(p.username ? [p.username, encodeURIComponent(p.username)] : []),
    ...(p.password ? [p.password, encodeURIComponent(p.password)] : []),
  ];
}

function cleanHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, name) => {
    const key = name.toLowerCase();
    if (HOP_BY_HOP.has(key)) return;
    if (CTRL.test(key) || CTRL.test(value)) throw new TypeError("Request header contains invalid control characters");
    out[key] = value;
  });
  return out;
}

function toResponse(res: http.IncomingMessage): Response {
  const headers = new Headers();
  for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) headers.append(res.rawHeaders[i]!, res.rawHeaders[i + 1]!);
  const status = res.statusCode ?? 502;
  if (NULL_BODY.has(status)) { res.resume(); return new Response(null, { status, statusText: res.statusMessage ?? "", headers }); }
  return new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, { status, statusText: res.statusMessage ?? "", headers });
}

async function readBody(input: RequestInfo | URL, init?: RequestInit): Promise<Buffer | undefined> {
  const raw = init?.body !== undefined ? init.body : input instanceof Request ? input.body : undefined;
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw === "string") return Buffer.from(raw);
  if (raw instanceof URLSearchParams) return Buffer.from(raw.toString());
  if (raw instanceof ArrayBuffer) return Buffer.from(raw);
  if (ArrayBuffer.isView(raw)) return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  if (raw instanceof Blob) return Buffer.from(await raw.arrayBuffer());
  const chunks: Uint8Array[] = [];
  for await (const chunk of raw as AsyncIterable<Uint8Array>) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function openTunnel(proxy: ParsedProxy, authority: string, targetHost: string, signal?: AbortSignal, tlsOptions?: tls.ConnectionOptions) {
  return new Promise<tls.TLSSocket>((resolve, reject) => {
    const auth = proxyAuth(proxy);
    const req = (proxy.protocol === "https:" ? https : http).request({
      host: proxy.hostname, port: proxy.port, method: "CONNECT", path: authority,
      headers: { host: authority, ...(auth ? { "proxy-authorization": auth } : {}) },
      ...(proxy.protocol === "https:" && tlsOptions?.ca ? { ca: tlsOptions.ca } : {}),
      signal,
    });
    req.once("error", reject);
    req.once("connect", (res, socket, head) => {
      if (res.statusCode !== 200) { socket.destroy(); return reject(new Error(`Proxy CONNECT rejected with status ${res.statusCode ?? 0}`)); }
      if (head.length > 0) socket.unshift(head);
      const tlsSock = tls.connect({
        ...tlsOptions,
        socket,
        servername: isIP(targetHost) === 0 ? targetHost : undefined,
        checkServerIdentity: (_host, cert) => tls.checkServerIdentity(targetHost, cert),
        rejectUnauthorized: true,
      });
      const onAbort = () => { tlsSock.destroy(); reject(signal?.reason ?? new Error("Aborted")); };
      if (signal?.aborted) return onAbort();
      signal?.addEventListener("abort", onAbort, { once: true });
      const clear = () => signal?.removeEventListener("abort", onAbort);
      tlsSock.once("error", (err) => { clear(); reject(err); });
      tlsSock.once("secureConnect", () => { clear(); resolve(tlsSock); });
    });
    req.end();
  });
}

async function sendProxied(
  target: URL, proxy: ParsedProxy, method: string, headers: Record<string, string>,
  body: Buffer | undefined, signal?: AbortSignal, tlsOptions?: tls.ConnectionOptions,
): Promise<Response> {
  const sendHeaders: Record<string, string> = { ...headers, host: target.host };
  if (body !== undefined && !("content-length" in sendHeaders)) sendHeaders["content-length"] = String(body.byteLength);
  if (target.protocol === "http:") {
    const auth = proxyAuth(proxy);
    if (auth) sendHeaders["proxy-authorization"] = auth;
    return new Promise((resolve, reject) => {
      let settled = false;
      const req = (proxy.protocol === "https:" ? https : http).request(
        {
          host: proxy.hostname, port: proxy.port, method,
          path: `${target.origin}${target.pathname}${target.search}`,
          headers: sendHeaders, ...(proxy.protocol === "https:" && tlsOptions?.ca ? { ca: tlsOptions.ca } : {}), signal,
        },
        (res) => { settled = true; resolve(toResponse(res)); },
      );
      req.on("error", (err) => { if (!settled) { settled = true; reject(err); } });
      req.end(body && body.byteLength > 0 ? body : undefined);
    });
  }
  const targetHost = unbracket(target.hostname);
  const targetPort = target.port ? Number(target.port) : 443;
  const authority = `${isIP(targetHost) === 6 ? `[${targetHost}]` : targetHost}:${targetPort}`;
  const tlsSock = await openTunnel(proxy, authority, targetHost, signal, tlsOptions);
  return new Promise((resolve, reject) => {
    let settled = false;
    const agent = new http.Agent({ keepAlive: false });
    agent.createConnection = () => tlsSock;
    const req = http.request(
      { agent, method, path: `${target.pathname}${target.search}`, headers: { ...sendHeaders, connection: "close" }, signal },
      (res) => {
        settled = true;
        res.once("close", () => tlsSock.destroy());
        resolve(toResponse(res));
      },
    );
    req.on("error", (err) => { tlsSock.destroy(); if (!settled) { settled = true; reject(err); } });
    req.end(body && body.byteLength > 0 ? body : undefined);
  });
}

export type ProxyFetchOptions = { baseFetch?: typeof fetch; maxRedirects?: number; tlsOptions?: tls.ConnectionOptions };

/** Creates a fetch implementation that routes HTTP/HTTPS calls through the configured proxy. */
export function createProxyFetch(config: EffectiveProxy | undefined, options: ProxyFetchOptions = {}): typeof fetch {
  const baseFetch = options.baseFetch ?? globalThis.fetch;
  if (!config || (!config.httpProxy && !config.httpsProxy)) return baseFetch;
  const maxRedirects = options.maxRedirects ?? 5;
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (CTRL.test(rawUrl)) throw new TypeError("Request URL contains invalid control characters");
    let currentUrl = new URL(rawUrl);
    if (currentUrl.protocol !== "http:" && currentUrl.protocol !== "https:") throw new TypeError("Only http:// and https:// requests are supported");
    let method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    if (init?.headers) new Headers(init.headers).forEach((v, k) => headers.set(k, v));
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined) ?? undefined;
    signal?.throwIfAborted();
    const redirectMode = init?.redirect ?? (input instanceof Request ? input.redirect : "follow");
    const firstProxy = currentUrl.protocol === "https:" ? config.httpsProxy : config.httpProxy;
    if (!firstProxy || shouldBypassProxy(currentUrl, config.noProxy)) return baseFetch(input, init);
    let body = method === "GET" || method === "HEAD" ? undefined : await readBody(input, init);

    for (let hop = 0; hop <= maxRedirects; hop++) {
      const proxy = currentUrl.protocol === "https:" ? config.httpsProxy : config.httpProxy;
      if (!proxy || shouldBypassProxy(currentUrl, config.noProxy))
        return baseFetch(currentUrl, { method, headers, body: body ? new Uint8Array(body) : undefined, signal, redirect: redirectMode });
      let res: Response;
      try {
        res = await sendProxied(currentUrl, proxy, method, cleanHeaders(headers), body, signal, options.tlsOptions);
      } catch (error) {
        throw new TypeError(`Proxy request failed: ${scrubProxySecrets(error instanceof Error ? error.message : String(error), collectSecrets(proxy))}`);
      }
      const location = REDIRECTS.has(res.status) ? res.headers.get("location") : null;
      if (!location || redirectMode === "manual") return res;
      await res.body?.cancel();
      if (redirectMode === "error") throw new TypeError("Unexpected redirect response");
      if (hop === maxRedirects) throw new TypeError("Too many redirects");
      if (CTRL.test(location)) throw new TypeError("Redirect location contains invalid control characters");
      const nextUrl = new URL(location, currentUrl);
      if (nextUrl.protocol !== "http:" && nextUrl.protocol !== "https:") throw new TypeError("Redirect to unsupported protocol");
      if (nextUrl.origin !== currentUrl.origin) for (const h of SENSITIVE_ON_REDIRECT) headers.delete(h);
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
        method = "GET"; body = undefined; headers.delete("content-length"); headers.delete("content-type");
      }
      currentUrl = nextUrl;
    }
    throw new TypeError("Too many redirects");
  }) as typeof fetch;
}

/** Returns a proxy-aware fetch only when a proxy is active; undefined keeps native fetch untouched. */
export function resolveProxyFetch(modelsPath?: string, options: ProxyFetchOptions & { env?: NodeJS.ProcessEnv } = {}): typeof fetch | undefined {
  const effective = readEffectiveProxy(modelsPath, options.env);
  return effective ? createProxyFetch(effective, options) : undefined;
}
