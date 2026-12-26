import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { basename, dirname, join } from "node:path";
import { Readable } from "node:stream";
import tls from "node:tls";
import { z } from "zod";
import { fail } from "#kernel";
import { commitFilePair, readBodyBuffer, safeDecode, statNoFollow, type FileCommitHooks, type FileCommitOp } from "./host-io.ts";

export { commitFilePair, type FileCommitHooks, type FileCommitOp };

const CTRL = /[\x00-\x1f\x7f]/;
const MAX_NO_PROXY = 64;
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"]);
const SENSITIVE_ON_REDIRECT = ["authorization", "cookie", "proxy-authorization", "x-api-key", "x-goog-api-key"];
const NULL_BODY = new Set([101, 204, 205, 304]);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

export type ParsedProxy = { origin: string; protocol: "http:" | "https:"; hostname: string; port: number; username?: string; password?: string };
export type EffectiveProxy = { httpProxy?: ParsedProxy; httpsProxy?: ParsedProxy; noProxy: string[]; directOnly?: boolean };
export type NetworkView = { proxyUrl: string; noProxy: string[]; useEnv: boolean; hasAuth: boolean; effectiveSource: "config" | "env" | "none"; envProxy?: string; envWarning?: string };

const networkConfigSchema = z.strictObject({ proxyUrl: z.string().max(512).optional(), noProxy: z.array(z.string().max(255)).max(MAX_NO_PROXY).default([]), useEnv: z.boolean().default(true) });
const networkAuthSchema = z.strictObject({ url: z.string().min(1).max(512), username: z.string().max(256).default(""), password: z.string().max(512).default("") });
export const saveNetworkSchema = z.strictObject({
  proxyUrl: z.string().max(512).default(""), noProxy: z.array(z.string().max(255)).max(MAX_NO_PROXY).default([]),
  useEnv: z.boolean().default(true), username: z.string().max(256).optional(), password: z.string().max(512).optional(), clearAuth: z.boolean().default(false),
});

type NetworkConfig = z.infer<typeof networkConfigSchema>;
type NetworkAuth = z.infer<typeof networkAuthSchema>;
type NoProxyRule = { kind: "wildcard" } | { kind: "ip"; ip: string; port?: string } | { kind: "cidr4"; net: number; mask: number; port?: string } | { kind: "domain"; host: string; port?: string };

const unbracket = (host: string) => (host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host);
const ipv4ToInt = (ip: string) => ip.split(".").reduce((acc, part) => ((acc << 8) | Number(part)) >>> 0, 0);
const parsePort = (raw: string) => (/^\d{1,5}$/.test(raw) && Number(raw) >= 1 && Number(raw) <= 65535 ? String(Number(raw)) : undefined);
const canonicalIp = (raw: string): string | undefined => {
  const f = isIP(raw);
  try { return f === 4 ? new URL(`http://${raw}`).hostname : f === 6 ? unbracket(new URL(`http://[${raw}]`).hostname).toLowerCase() : undefined; } catch { return undefined; }
};

function parseNoProxyRule(raw: string): NoProxyRule | undefined {
  const entry = raw.trim().toLowerCase();
  if (!entry || entry.length > 255 || CTRL.test(entry) || /[\s@?#]/.test(entry)) return undefined;
  if (entry === "*") return { kind: "wildcard" };
  if (entry.includes("/")) {
    const [host, bitsStr, extra] = entry.split("/");
    const ip = extra === undefined && host ? canonicalIp(host) : undefined;
    const bits = bitsStr && /^\d{1,2}$/.test(bitsStr) ? Number(bitsStr) : -1;
    if (!ip || isIP(ip) !== 4 || bits < 0 || bits > 32) return undefined;
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return { kind: "cidr4", net: (ipv4ToInt(ip) & mask) >>> 0, mask };
  }
  if (entry.startsWith("[")) {
    const m = /^\[([^\]]+)\](?::(.+))?$/.exec(entry);
    const ip = m ? canonicalIp(m[1]!) : undefined;
    const port = m?.[2] !== undefined ? parsePort(m[2]) : undefined;
    return ip && isIP(ip) === 6 && (m?.[2] === undefined || port) ? { kind: "ip", ip, ...(port ? { port } : {}) } : undefined;
  }
  if (entry.indexOf(":") !== entry.lastIndexOf(":")) {
    const ip = canonicalIp(entry);
    return ip && isIP(ip) === 6 ? { kind: "ip", ip } : undefined;
  }
  const colon = entry.indexOf(":");
  const hostPart = colon >= 0 ? entry.slice(0, colon) : entry;
  const port = colon >= 0 ? parsePort(entry.slice(colon + 1)) : undefined;
  if (colon >= 0 && !port) return undefined;
  const bare = hostPart.replace(/^\.+/, "").replace(/\.$/, "");
  if (!bare || bare.includes("..") || bare.includes("[") || bare.includes("]")) return undefined;
  const ip = canonicalIp(bare);
  return ip ? { kind: "ip", ip, ...(port ? { port } : {}) } : { kind: "domain", host: bare, ...(port ? { port } : {}) };
}

/** Redacts URL userinfo, password params, Proxy-Authorization headers, and literal secrets. */
export function scrubProxySecrets(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const s of [...new Set(secrets.filter(Boolean))].sort((a, b) => b.length - a.length)) out = out.replaceAll(s, "***");
  return out
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@#]+@/gi, "$1***@")
    .replace(/([?&]password)=[^&\s#]+/gi, "$1=***")
    .replace(/(proxy-authorization\s*:\s*\S+\s+)\S+/gi, "$1***");
}

/** Validates an HTTP(S) proxy URL strictly and splits out any embedded credentials. */
export function parseProxyUrl(raw: string): ParsedProxy {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512 || CTRL.test(trimmed)) throw fail("invalid_input", "Invalid proxy URL");
  const parsed = URL.parse(trimmed);
  if (!parsed || parsed.origin.length > 512) throw fail("invalid_input", "Invalid proxy URL");
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw fail("invalid_input", "Proxy URL must use http:// or https://");
  if (!parsed.hostname || (parsed.pathname !== "" && parsed.pathname !== "/") || parsed.search || parsed.hash)
    throw fail("invalid_input", "Proxy URL must be an origin (http://host:port)");
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw fail("invalid_input", "Proxy URL port is invalid");
  const hasCreds = parsed.username !== "" || parsed.password !== "";
  const username = hasCreds ? safeDecode(parsed.username, "Proxy URL contains invalid percent-encoding") : undefined;
  const password = hasCreds ? safeDecode(parsed.password, "Proxy URL contains invalid percent-encoding") : undefined;
  if (username !== undefined && (CTRL.test(username) || username.includes(":") || username.length > 256)) throw fail("invalid_input", "Proxy username is invalid");
  if (password !== undefined && (CTRL.test(password) || password.length > 512)) throw fail("invalid_input", "Proxy password is invalid");
  return {
    origin: parsed.origin, protocol: parsed.protocol, hostname: unbracket(parsed.hostname), port,
    ...(username !== undefined ? { username } : {}), ...(password !== undefined ? { password } : {}),
  };
}

/** Validates and normalizes NO_PROXY host entries strictly. */
export function parseNoProxy(entries: readonly string[]): string[] {
  const out: string[] = [], seen = new Set<string>();
  for (const raw of entries) {
    const entry = raw.trim();
    if (!entry) continue;
    if (!parseNoProxyRule(entry)) throw fail("invalid_input", "Invalid bypass list entry");
    const key = entry.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
    if (out.length > MAX_NO_PROXY) throw fail("invalid_input", "Too many bypass list entries");
  }
  return out;
}

function mergeNoProxy(primary: readonly string[], secondary: readonly string[]): { list: string[]; dropped: number } {
  const list: string[] = [], seen = new Set<string>();
  let dropped = 0;
  for (const entry of [...primary, ...secondary]) {
    const key = entry.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (list.length < MAX_NO_PROXY) list.push(entry); else dropped++;
  }
  return { list, dropped };
}

/** Matches a target URL against NO_PROXY entries with canonical IPs, strict ports, and IPv4 CIDR. */
export function shouldBypassProxy(target: URL, noProxy: readonly string[]): boolean {
  if (noProxy.length === 0) return false;
  const host = unbracket(target.hostname.toLowerCase()).replace(/\.$/, "");
  const hostIp = canonicalIp(host);
  const hostV4 = hostIp && isIP(hostIp) === 4 ? ipv4ToInt(hostIp) : undefined;
  const port = target.port || (target.protocol === "https:" ? "443" : "80");
  for (const item of noProxy) {
    const rule = parseNoProxyRule(item);
    if (!rule) continue;
    if (rule.kind === "wildcard") return true;
    if (rule.port && rule.port !== port) continue;
    if (rule.kind === "ip" && hostIp === rule.ip) return true;
    if (rule.kind === "cidr4" && hostV4 !== undefined && ((hostV4 & rule.mask) >>> 0) === rule.net) return true;
    if (rule.kind === "domain" && (host === rule.host || host.endsWith(`.${rule.host}`))) return true;
  }
  return false;
}

const siblingFile = (modelsPath: string, suffix: string) => join(dirname(modelsPath), basename(modelsPath) === "models.json" ? suffix : `${basename(modelsPath)}.${suffix}`);
export const networkPathOf = (modelsPath: string) => siblingFile(modelsPath, "network.json");
export const networkKeysPathOf = (modelsPath: string) => siblingFile(modelsPath, "network.keys.json");

function readRegularJson<T>(path: string, schema: z.ZodType<T>, label: string): T | undefined {
  const stat = statNoFollow(path, label);
  if (!stat) return undefined;
  if (!stat.isFile()) throw fail("internal", `${label} must be a regular file`);
  try { return schema.parse(JSON.parse(readFileSync(path, "utf8"))); } catch { throw fail("internal", `${label} is invalid`); }
}

function readParsedNetworkConfig(modelsPath?: string): { config: NetworkConfig; parsed?: ParsedProxy } | undefined {
  if (!modelsPath) return undefined;
  const config = readRegularJson(networkPathOf(modelsPath), networkConfigSchema, "Network config");
  if (!config) return undefined;
  let parsed: ParsedProxy | undefined;
  if (config.proxyUrl) {
    parsed = parseProxyUrl(config.proxyUrl);
    if (parsed.username !== undefined || parsed.password !== undefined) throw fail("internal", "Network config must not contain credentials");
    config.proxyUrl = parsed.origin;
  }
  config.noProxy = parseNoProxy(config.noProxy);
  return { config, parsed };
}

export const readNetworkConfig = (modelsPath?: string): NetworkConfig | undefined => readParsedNetworkConfig(modelsPath)?.config;

const readNetworkAuth = (modelsPath?: string) => (modelsPath ? readRegularJson(networkKeysPathOf(modelsPath), networkAuthSchema, "Network credentials file") : undefined);

function inspectEnvProxy(env: NodeJS.ProcessEnv = process.env) {
  const warnings: string[] = [];
  const parseOne = (name: string, raw?: string): ParsedProxy | undefined => {
    const val = raw?.trim();
    if (!val) return undefined;
    try { return parseProxyUrl(val); } catch { warnings.push(name); return undefined; }
  };
  const all = parseOne("ALL_PROXY", env.all_proxy || env.ALL_PROXY);
  const httpProxy = parseOne("HTTP_PROXY", env.http_proxy || env.HTTP_PROXY) ?? all;
  const httpsProxy = parseOne("HTTPS_PROXY", env.https_proxy || env.HTTPS_PROXY) ?? all;
  const noProxy: string[] = [], seen = new Set<string>();
  let ignoredNoProxy = 0, truncatedNoProxy = 0;
  for (const raw of (env.no_proxy || env.NO_PROXY || "").split(",")) {
    const entry = raw.trim();
    if (!entry) continue;
    if (!parseNoProxyRule(entry)) { ignoredNoProxy++; continue; }
    const key = entry.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (noProxy.length < MAX_NO_PROXY) noProxy.push(entry); else truncatedNoProxy++;
  }
  const invalidProxy = warnings.length > 0 ? `Invalid environment proxy URL (${warnings.join(", ")})` : undefined;
  const effective: EffectiveProxy | undefined = httpProxy || httpsProxy ? { ...(httpProxy ? { httpProxy } : {}), ...(httpsProxy ? { httpsProxy } : {}), noProxy } : undefined;
  return { effective, invalidProxy, ignoredNoProxy, truncatedNoProxy };
}

/** Reads HTTP(S)_PROXY and NO_PROXY from environment variables, parsing entries individually. */
export const readEnvProxy = (env: NodeJS.ProcessEnv = process.env): EffectiveProxy | undefined => inspectEnvProxy(env).effective;

/** Resolves active proxy settings from saved files (failing closed on invalid env proxy when useEnv is enabled). */
export function readEffectiveProxy(modelsPath?: string, env: NodeJS.ProcessEnv = process.env): EffectiveProxy | undefined {
  const loaded = readParsedNetworkConfig(modelsPath);
  if (loaded?.parsed) {
    const saved = readNetworkAuth(modelsPath);
    const auth = saved && saved.url === loaded.parsed.origin && (saved.username || saved.password) ? saved : undefined;
    const proxy: ParsedProxy = { ...loaded.parsed, ...(auth ? { username: auth.username, password: auth.password } : {}) };
    return { httpProxy: proxy, httpsProxy: proxy, noProxy: loaded.config.noProxy };
  }
  if (loaded?.config.useEnv === false) return { noProxy: loaded.config.noProxy, directOnly: true };
  const report = inspectEnvProxy(env);
  if (report.invalidProxy) throw fail("invalid_input", report.invalidProxy);
  return report.effective ? { ...report.effective, noProxy: mergeNoProxy(loaded?.config.noProxy ?? [], report.effective.noProxy).list } : undefined;
}

/** Credential-free view of network settings safe to send to web clients. */
export function describeNetwork(modelsPath?: string, env: NodeJS.ProcessEnv = process.env): NetworkView {
  let config: NetworkConfig | undefined, auth: NetworkAuth | undefined, configInvalid = false, authInvalid = false;
  try { config = readNetworkConfig(modelsPath); } catch { configInvalid = true; }
  try { auth = readNetworkAuth(modelsPath); } catch { authInvalid = true; }
  const proxyUrl = config?.proxyUrl ?? "", useEnv = config?.useEnv ?? true, noProxy = config?.noProxy ?? [];
  const hasAuth = Boolean(proxyUrl && auth && auth.url === proxyUrl && (auth.username || auth.password));
  const envReport = inspectEnvProxy(env);
  const envProxy = envReport.effective?.httpsProxy?.origin ?? envReport.effective?.httpProxy?.origin;
  const effectiveSource = proxyUrl ? "config" : useEnv && envProxy ? "env" : "none";
  const mergedDropped = !proxyUrl && useEnv && envReport.effective ? envReport.truncatedNoProxy + mergeNoProxy(noProxy, envReport.effective.noProxy).dropped : 0;
  const warnings = [
    ...(configInvalid ? ["Saved network config is invalid; clear or re-enter it"] : []),
    ...(authInvalid ? ["Saved proxy credentials are invalid; clear or re-enter them"] : []),
    ...(!proxyUrl && useEnv && envReport.invalidProxy ? [envReport.invalidProxy] : []),
    ...(useEnv && envReport.ignoredNoProxy > 0 ? [`Ignored ${envReport.ignoredNoProxy} unsupported NO_PROXY entries`] : []),
    ...(mergedDropped > 0 ? [`Truncated ${mergedDropped} NO_PROXY entries past limit (${MAX_NO_PROXY})`] : []),
  ];
  return { proxyUrl, noProxy, useEnv, hasAuth, effectiveSource, ...(envProxy ? { envProxy } : {}), ...(warnings.length > 0 ? { envWarning: warnings.join("; ") } : {}) };
}

/** Validates network settings and commits network.json and 0o600 network.keys.json atomically. */
export function saveNetwork(modelsPath: string, raw: z.input<typeof saveNetworkSchema>, env: NodeJS.ProcessEnv = process.env): NetworkView {
  const input = saveNetworkSchema.parse(raw), noProxy = parseNoProxy(input.noProxy), trimmedUrl = input.proxyUrl.trim();
  const netPath = networkPathOf(modelsPath), keysPath = networkKeysPathOf(modelsPath);
  if (!trimmedUrl) {
    const config: NetworkConfig | undefined = input.useEnv && noProxy.length === 0 ? undefined : { noProxy, useEnv: input.useEnv };
    commitFilePair([{ path: netPath, content: config ? `${JSON.stringify(config, null, 2)}\n` : undefined }, { path: keysPath, content: undefined }]);
    return describeNetwork(modelsPath, env);
  }
  const parsed = parseProxyUrl(trimmedUrl), fieldUser = input.username?.trim(), fieldPass = input.password;
  if (fieldUser && (CTRL.test(fieldUser) || fieldUser.includes(":"))) throw fail("invalid_input", "Proxy username is invalid");
  if (fieldPass && CTRL.test(fieldPass)) throw fail("invalid_input", "Proxy password is invalid");
  let nextAuth: NetworkAuth | undefined;
  if (!input.clearAuth) {
    if (parsed.username !== undefined || parsed.password !== undefined) {
      if (parsed.username || parsed.password) nextAuth = { url: parsed.origin, username: parsed.username ?? "", password: parsed.password ?? "" };
    } else if (fieldUser || fieldPass) nextAuth = { url: parsed.origin, username: fieldUser ?? "", password: fieldPass ?? "" };
    else {
      const oldAuth = readNetworkAuth(modelsPath);
      if (oldAuth && oldAuth.url === parsed.origin && (oldAuth.username || oldAuth.password)) nextAuth = oldAuth;
    }
  }
  const config: NetworkConfig = { proxyUrl: parsed.origin, noProxy, useEnv: input.useEnv };
  commitFilePair([
    { path: netPath, content: `${JSON.stringify(config, null, 2)}\n` },
    { path: keysPath, content: nextAuth ? `${JSON.stringify(nextAuth, null, 2)}\n` : undefined, mode: 0o600 },
  ]);
  return describeNetwork(modelsPath, env);
}

const proxyAuth = (p: { username?: string; password?: string }) =>
  p.username || p.password ? `Basic ${Buffer.from(`${p.username ?? ""}:${p.password ?? ""}`).toString("base64")}` : undefined;

const collectSecrets = (p: { username?: string; password?: string }): string[] => {
  const auth = proxyAuth(p);
  return [
    ...(auth ? [auth, auth.slice(6)] : []),
    ...(p.username ? [p.username, encodeURIComponent(p.username)] : []),
    ...(p.password ? [p.password, encodeURIComponent(p.password)] : []),
  ];
};

/** Returns a scrubber covering all configured and environment proxy credentials. */
export function createProxyScrubber(modelsPath?: string, env: NodeJS.ProcessEnv = process.env): (text: string) => string {
  const secrets: string[] = [];
  const addEff = (eff?: EffectiveProxy) => { if (eff?.httpProxy) secrets.push(...collectSecrets(eff.httpProxy)); if (eff?.httpsProxy) secrets.push(...collectSecrets(eff.httpsProxy)); };
  try { addEff(readEffectiveProxy(modelsPath, env)); } catch {}
  try { const auth = readNetworkAuth(modelsPath); if (auth) secrets.push(...collectSecrets(auth)); } catch {}
  addEff(inspectEnvProxy(env).effective);
  return (text: string) => scrubProxySecrets(text, secrets);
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

const httpsTlsOpts = (host: string, tlsOptions?: tls.ConnectionOptions) => ({
  ...(tlsOptions?.ca ? { ca: tlsOptions.ca } : {}),
  servername: isIP(host) === 0 ? host : "",
  checkServerIdentity: (_h: string, cert: tls.PeerCertificate) => tls.checkServerIdentity(host, cert),
  rejectUnauthorized: true,
});

function openTunnel(proxy: ParsedProxy, authority: string, targetHost: string, signal?: AbortSignal, tlsOptions?: tls.ConnectionOptions) {
  return new Promise<tls.TLSSocket>((resolve, reject) => {
    const auth = proxyAuth(proxy);
    const req = (proxy.protocol === "https:" ? https : http).request({
      host: proxy.hostname, port: proxy.port, method: "CONNECT", path: authority,
      headers: { host: authority, ...(auth ? { "proxy-authorization": auth } : {}) },
      agent: false, ...(proxy.protocol === "https:" ? httpsTlsOpts(proxy.hostname, tlsOptions) : {}), signal,
    });
    req.once("error", reject);
    req.once("connect", (res, socket, head) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        return reject(new Error(res.statusCode === 407 ? "Proxy authentication failed (407)" : `Proxy CONNECT rejected with status ${res.statusCode ?? 0}`));
      }
      if (head.length > 0) socket.unshift(head);
      const tlsSock = tls.connect({
        ...tlsOptions, socket, servername: isIP(targetHost) === 0 ? targetHost : undefined,
        checkServerIdentity: (_host, cert) => tls.checkServerIdentity(targetHost, cert), rejectUnauthorized: true,
      });
      let done = false;
      const finish = (err?: unknown, destroy = false) => {
        if (done) return;
        done = true;
        signal?.removeEventListener("abort", onAbort);
        tlsSock.off("close", onClose);
        if (destroy) tlsSock.destroy();
        if (err) reject(err); else resolve(tlsSock);
      };
      const onAbort = () => finish(signal?.reason ?? new Error("Aborted"), true);
      const onClose = () => finish(new Error("Proxy closed connection during TLS handshake"));
      if (signal?.aborted) return onAbort();
      signal?.addEventListener("abort", onAbort, { once: true });
      tlsSock.once("close", onClose);
      tlsSock.once("error", (err) => finish(err));
      tlsSock.once("secureConnect", () => finish());
    });
    req.end();
  });
}

function sendHttp(
  proto: "http:" | "https:", opts: http.RequestOptions, body: Buffer | undefined,
  onRes: (res: http.IncomingMessage, resolve: (r: Response) => void, reject: (e: unknown) => void) => void = (res, resolve) => resolve(toResponse(res)),
  onErr?: () => void,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = (proto === "https:" ? https : http).request(opts, (res) => { settled = true; onRes(res, resolve, reject); });
    req.on("error", (err) => { onErr?.(); if (!settled) { settled = true; reject(err); } });
    req.end(body && body.byteLength > 0 ? body : undefined);
  });
}

function sendDirect(target: URL, method: string, headers: Record<string, string>, body: Buffer | undefined, signal?: AbortSignal, tlsOptions?: tls.ConnectionOptions): Promise<Response> {
  const sendHeaders: Record<string, string> = { ...headers, host: target.host };
  if (body !== undefined && !("content-length" in sendHeaders)) sendHeaders["content-length"] = String(body.byteLength);
  const host = unbracket(target.hostname), port = target.port ? Number(target.port) : target.protocol === "https:" ? 443 : 80;
  // agent: false ensures Node 26 never inherits NODE_USE_ENV_PROXY for direct or bypassed calls.
  return sendHttp(target.protocol as "http:" | "https:", {
    host, port, method, path: `${target.pathname}${target.search}`, headers: sendHeaders, agent: false,
    ...(target.protocol === "https:" ? httpsTlsOpts(host, tlsOptions) : {}), signal,
  }, body);
}

async function sendProxied(target: URL, proxy: ParsedProxy, method: string, headers: Record<string, string>, body: Buffer | undefined, signal?: AbortSignal, tlsOptions?: tls.ConnectionOptions): Promise<Response> {
  const sendHeaders: Record<string, string> = { ...headers, host: target.host };
  if (body !== undefined && !("content-length" in sendHeaders)) sendHeaders["content-length"] = String(body.byteLength);
  if (target.protocol === "http:") {
    const auth = proxyAuth(proxy);
    if (auth) sendHeaders["proxy-authorization"] = auth;
    return sendHttp(proxy.protocol, {
      host: proxy.hostname, port: proxy.port, method, path: `${target.origin}${target.pathname}${target.search}`,
      headers: sendHeaders, agent: false, ...(proxy.protocol === "https:" ? httpsTlsOpts(proxy.hostname, tlsOptions) : {}), signal,
    }, body, (res, resolve, reject) => {
      if (res.statusCode === 407) { res.resume(); return reject(new Error("Proxy authentication failed (407)")); }
      resolve(toResponse(res));
    });
  }
  const targetHost = unbracket(target.hostname), targetPort = target.port ? Number(target.port) : 443;
  const authority = `${isIP(targetHost) === 6 ? `[${targetHost}]` : targetHost}:${targetPort}`;
  const tlsSock = await openTunnel(proxy, authority, targetHost, signal, tlsOptions);
  const agent = new http.Agent({ keepAlive: false });
  agent.createConnection = () => tlsSock;
  return sendHttp("http:", { agent, method, path: `${target.pathname}${target.search}`, headers: { ...sendHeaders, connection: "close" }, signal }, body,
    (res, resolve) => { res.once("close", () => tlsSock.destroy()); resolve(toResponse(res)); }, () => tlsSock.destroy());
}

export type ProxyFetchOptions = { baseFetch?: typeof fetch; maxRedirects?: number; tlsOptions?: tls.ConnectionOptions };

/** Creates a fetch implementation routing every hop cleanly through proxy or direct transport. */
export function createProxyFetch(config: EffectiveProxy | undefined, options: ProxyFetchOptions = {}): typeof fetch {
  if (!config || (!config.httpProxy && !config.httpsProxy && !config.directOnly)) return options.baseFetch ?? globalThis.fetch;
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
    let rawBody = init?.body !== undefined ? init.body : input instanceof Request ? input.body : undefined;
    if (rawBody instanceof FormData && method !== "GET" && method !== "HEAD") {
      const encoded = new Response(rawBody);
      const ct = encoded.headers.get("content-type");
      if (ct && !headers.has("content-type")) headers.set("content-type", ct);
      rawBody = encoded.body;
    }
    let body = method === "GET" || method === "HEAD" ? undefined : await readBodyBuffer(rawBody, MAX_BODY_BYTES, { onLimit: () => new TypeError("Request body exceeds buffer limit"), signal });

    for (let hop = 0; hop <= maxRedirects; hop++) {
      const proxy = currentUrl.protocol === "https:" ? config.httpsProxy : config.httpProxy;
      const useProxy = Boolean(proxy && !shouldBypassProxy(currentUrl, config.noProxy));
      let res: Response;
      if (useProxy && proxy) {
        try { res = await sendProxied(currentUrl, proxy, method, cleanHeaders(headers), body, signal, options.tlsOptions); }
        catch (error) { throw new TypeError(`Proxy request failed: ${scrubProxySecrets(error instanceof Error ? error.message : String(error), collectSecrets(proxy))}`); }
      } else if (options.baseFetch) res = await options.baseFetch(currentUrl, { method, headers, body: body ? new Uint8Array(body) : undefined, signal, redirect: "manual" });
      else res = await sendDirect(currentUrl, method, cleanHeaders(headers), body, signal, options.tlsOptions);

      const location = REDIRECTS.has(res.status) ? res.headers.get("location") : null;
      if (!location || redirectMode === "manual") return res;
      await res.body?.cancel();
      if (redirectMode === "error") throw new TypeError("Unexpected redirect response");
      if (hop === maxRedirects) throw new TypeError("Too many redirects");
      if (CTRL.test(location)) throw new TypeError("Redirect location contains invalid control characters");
      const nextUrl = new URL(location, currentUrl);
      if (nextUrl.protocol !== "http:" && nextUrl.protocol !== "https:") throw new TypeError("Redirect to unsupported protocol");
      if (nextUrl.origin !== currentUrl.origin) for (const h of SENSITIVE_ON_REDIRECT) headers.delete(h);
      if ((res.status === 303 && method !== "GET" && method !== "HEAD") || ((res.status === 301 || res.status === 302) && method === "POST")) {
        method = "GET"; body = undefined; headers.delete("content-length"); headers.delete("content-type");
      }
      currentUrl = nextUrl;
    }
    throw new TypeError("Too many redirects");
  }) as typeof fetch;
}

/** Returns a proxy-aware fetch when a proxy is active or env-proxy opt-out requires direct transport. */
export function resolveProxyFetch(modelsPath?: string, options: ProxyFetchOptions & { env?: NodeJS.ProcessEnv } = {}): typeof fetch | undefined {
  const effective = readEffectiveProxy(modelsPath, options.env);
  return effective ? createProxyFetch(effective, options) : undefined;
}
