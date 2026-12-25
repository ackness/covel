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
import { CovelError, fail } from "#kernel";

const CTRL = /[\x00-\x1f\x7f]/;
const MAX_NO_PROXY = 64;
const MAX_BODY_BYTES = 32 * 1024 * 1024;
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
export type EffectiveProxy = {
  httpProxy?: ParsedProxy;
  httpsProxy?: ParsedProxy;
  noProxy: string[];
  directOnly?: boolean;
};
export type NetworkView = {
  proxyUrl: string;
  noProxy: string[];
  useEnv: boolean;
  hasAuth: boolean;
  effectiveSource: "config" | "env" | "none";
  envProxy?: string;
  envWarning?: string;
};

const networkConfigSchema = z.strictObject({
  proxyUrl: z.string().max(512).optional(),
  noProxy: z.array(z.string().max(255)).max(MAX_NO_PROXY).default([]),
  useEnv: z.boolean().default(true),
});
const networkAuthSchema = z.strictObject({
  url: z.string().min(1).max(512),
  username: z.string().max(256).default(""),
  password: z.string().max(512).default(""),
});
export const saveNetworkSchema = z.strictObject({
  proxyUrl: z.string().max(512).default(""),
  noProxy: z.array(z.string().max(255)).max(MAX_NO_PROXY).default([]),
  useEnv: z.boolean().default(true),
  username: z.string().max(256).optional(),
  password: z.string().max(512).optional(),
  clearAuth: z.boolean().default(false),
});

type NetworkConfig = z.infer<typeof networkConfigSchema>;
type NetworkAuth = z.infer<typeof networkAuthSchema>;
type NoProxyRule =
  | { kind: "wildcard" }
  | { kind: "ip"; ip: string; port?: string }
  | { kind: "cidr4"; net: number; mask: number; port?: string }
  | { kind: "domain"; host: string; port?: string };

const unbracket = (host: string) => (host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host);
const ipv4ToInt = (ip: string) => ip.split(".").reduce((acc, part) => ((acc << 8) | Number(part)) >>> 0, 0);

function canonicalIp(raw: string): string | undefined {
  const family = isIP(raw);
  try {
    if (family === 4) return new URL(`http://${raw}`).hostname;
    if (family === 6) return unbracket(new URL(`http://[${raw}]`).hostname).toLowerCase();
  } catch {}
  return undefined;
}

function parsePort(raw: string): string | undefined {
  if (!/^\d{1,5}$/.test(raw)) return undefined;
  const num = Number(raw);
  return num >= 1 && num <= 65535 ? String(num) : undefined;
}

function parseNoProxyRule(raw: string): NoProxyRule | undefined {
  const entry = raw.trim().toLowerCase();
  if (!entry || entry.length > 255 || CTRL.test(entry) || /[\s@?#]/.test(entry)) return undefined;
  if (entry === "*") return { kind: "wildcard" };
  if (entry.includes("/")) {
    const parts = entry.split("/");
    if (parts.length !== 2) return undefined;
    const ip = canonicalIp(parts[0]!);
    if (!ip || isIP(ip) !== 4 || !/^\d{1,2}$/.test(parts[1]!)) return undefined;
    const bits = Number(parts[1]!);
    if (bits < 0 || bits > 32) return undefined;
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return { kind: "cidr4", net: (ipv4ToInt(ip) & mask) >>> 0, mask };
  }
  if (entry.startsWith("[")) {
    const m = /^\[([^\]]+)\](?::(.+))?$/.exec(entry);
    if (!m) return undefined;
    const ip = canonicalIp(m[1]!);
    if (!ip || isIP(ip) !== 6) return undefined;
    const port = m[2] !== undefined ? parsePort(m[2]) : undefined;
    if (m[2] !== undefined && !port) return undefined;
    return { kind: "ip", ip, ...(port ? { port } : {}) };
  }
  if (entry.indexOf(":") !== entry.lastIndexOf(":")) {
    const ip = canonicalIp(entry);
    return ip && isIP(ip) === 6 ? { kind: "ip", ip } : undefined;
  }
  let hostPart = entry;
  let port: string | undefined;
  const colon = entry.indexOf(":");
  if (colon >= 0) {
    hostPart = entry.slice(0, colon);
    port = parsePort(entry.slice(colon + 1));
    if (!port) return undefined;
  }
  const bare = hostPart.replace(/^\.+/, "").replace(/\.$/, "");
  if (!bare || bare.includes("..") || bare.includes("[") || bare.includes("]")) return undefined;
  const ip = canonicalIp(bare);
  if (ip) return { kind: "ip", ip, ...(port ? { port } : {}) };
  return { kind: "domain", host: bare, ...(port ? { port } : {}) };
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
  if (username !== undefined && (CTRL.test(username) || username.includes(":") || username.length > 256))
    throw fail("invalid_input", "Proxy username is invalid");
  if (password !== undefined && (CTRL.test(password) || password.length > 512))
    throw fail("invalid_input", "Proxy password is invalid");
  return {
    origin: parsed.origin, protocol: parsed.protocol, hostname: unbracket(parsed.hostname), port,
    ...(username !== undefined ? { username } : {}), ...(password !== undefined ? { password } : {}),
  };
}

/** Validates and normalizes NO_PROXY host entries strictly. */
export function parseNoProxy(entries: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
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
  const list: string[] = [];
  const seen = new Set<string>();
  let dropped = 0;
  for (const group of [primary, secondary]) {
    for (const entry of group) {
      const key = entry.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      if (list.length < MAX_NO_PROXY) list.push(entry);
      else dropped++;
    }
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

const siblingFile = (modelsPath: string, suffix: string) => {
  const base = basename(modelsPath);
  return join(dirname(modelsPath), base === "models.json" ? suffix : `${base}.${suffix}`);
};
export const networkPathOf = (modelsPath: string) => siblingFile(modelsPath, "network.json");
export const networkKeysPathOf = (modelsPath: string) => siblingFile(modelsPath, "network.keys.json");

function statNoFollow(path: string, label: string) {
  try { return lstatSync(path); } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    throw fail("internal", `${label} cannot be accessed`);
  }
}

function readRegularJson<T>(path: string, schema: z.ZodType<T>, label: string): T | undefined {
  const stat = statNoFollow(path, label);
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

export type FileCommitOp = { path: string; content?: string; mode?: number };
export type FileCommitHooks = { rename?: typeof renameSync; rm?: typeof rmSync };

/** Stages temp files and short-named backups first, commits all ops, and restores backups on failure. */
export function commitFilePair(ops: readonly FileCommitOp[], hooks: FileCommitHooks = {}): void {
  const doRename = hooks.rename ?? renameSync;
  const doRm = hooks.rm ?? rmSync;
  const backups: { path: string; existed: boolean; bakPath?: string }[] = [];
  const staged: { path: string; tmp?: string }[] = [];

  try {
    for (const op of ops) {
      const folder = dirname(op.path);
      const folderStat = statNoFollow(folder, "Settings folder");
      if (folderStat && !folderStat.isDirectory()) throw fail("internal", "Settings folder must be a directory");
      if (!folderStat) mkdirSync(folder, { recursive: true });
      const existing = statNoFollow(op.path, "Settings file");
      if (existing && !existing.isFile()) throw fail("internal", "Settings file must be a regular file");
      if (existing) {
        const bakPath = join(folder, `.covel-bak-${randomBytes(8).toString("hex")}`);
        const mode = existing.mode & 0o777;
        const bytes = readFileSync(op.path);
        writeFileSync(bakPath, "", { mode, flag: "wx" });
        if (mode === 0o600) restrictOwnerOnly(bakPath, 0o600);
        writeFileSync(bakPath, bytes);
        backups.push({ path: op.path, existed: true, bakPath });
      } else {
        backups.push({ path: op.path, existed: false });
      }
    }
    for (const op of ops) {
      if (op.content === undefined) {
        staged.push({ path: op.path });
        continue;
      }
      const tmp = join(dirname(op.path), `.covel-tmp-${randomBytes(8).toString("hex")}`);
      staged.push({ path: op.path, tmp });
      if (op.mode !== undefined) {
        writeFileSync(tmp, "", { encoding: "utf8", mode: op.mode, flag: "wx" });
        restrictOwnerOnly(tmp, op.mode);
        writeFileSync(tmp, op.content, "utf8");
      } else {
        writeFileSync(tmp, op.content, { encoding: "utf8", flag: "wx" });
      }
    }
  } catch (error) {
    for (const s of staged) if (s.tmp) try { rmSync(s.tmp, { force: true }); } catch {}
    for (const b of backups) if (b.bakPath) try { rmSync(b.bakPath, { force: true }); } catch {}
    if (error instanceof CovelError) throw error;
    throw fail("internal", "Could not save settings");
  }

  let applied = 0;
  try {
    for (let i = 0; i < staged.length; i++) {
      const s = staged[i]!;
      if (s.tmp) { doRename(s.tmp, s.path); s.tmp = undefined; }
      else if (backups[i]!.existed) doRm(s.path, { force: true });
      applied = i + 1;
    }
  } catch {
    for (const s of staged) if (s.tmp) try { rmSync(s.tmp, { force: true }); } catch {}
    let rollbackFailed = false;
    for (let i = applied - 1; i >= 0; i--) {
      const b = backups[i]!;
      try {
        if (!b.existed) rmSync(b.path, { force: true });
        else if (b.bakPath) { renameSync(b.bakPath, b.path); b.bakPath = undefined; }
      } catch {
        rollbackFailed = true;
      }
    }
    if (!rollbackFailed) for (const b of backups) if (b.bakPath) try { rmSync(b.bakPath, { force: true }); } catch {}
    throw fail("internal", rollbackFailed ? "Could not restore previous settings after failed save" : "Could not save settings");
  }
  for (const b of backups) if (b.bakPath) try { rmSync(b.bakPath, { force: true }); } catch {}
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

type EnvProxyReport = {
  effective?: EffectiveProxy;
  invalidProxy?: string;
  ignoredNoProxy: number;
  truncatedNoProxy: number;
};

function inspectEnvProxy(env: NodeJS.ProcessEnv = process.env): EnvProxyReport {
  const warnings: string[] = [];
  const parseOne = (name: string, raw?: string): ParsedProxy | undefined => {
    const val = raw?.trim();
    if (!val) return undefined;
    try { return parseProxyUrl(val); } catch { warnings.push(name); return undefined; }
  };
  const all = parseOne("ALL_PROXY", env.all_proxy || env.ALL_PROXY);
  const httpProxy = parseOne("HTTP_PROXY", env.http_proxy || env.HTTP_PROXY) ?? all;
  const httpsProxy = parseOne("HTTPS_PROXY", env.https_proxy || env.HTTPS_PROXY) ?? all;
  const noProxy: string[] = [];
  const seen = new Set<string>();
  let ignoredNoProxy = 0;
  let truncatedNoProxy = 0;
  for (const raw of (env.no_proxy || env.NO_PROXY || "").split(",")) {
    const entry = raw.trim();
    if (!entry) continue;
    if (!parseNoProxyRule(entry)) { ignoredNoProxy++; continue; }
    const key = entry.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (noProxy.length < MAX_NO_PROXY) noProxy.push(entry);
    else truncatedNoProxy++;
  }
  const invalidProxy = warnings.length > 0 ? `Invalid environment proxy URL (${warnings.join(", ")})` : undefined;
  const effective = httpProxy || httpsProxy ? { ...(httpProxy ? { httpProxy } : {}), ...(httpsProxy ? { httpsProxy } : {}), noProxy } : undefined;
  return { effective, invalidProxy, ignoredNoProxy, truncatedNoProxy };
}

/** Reads HTTP(S)_PROXY and NO_PROXY from environment variables, parsing entries individually. */
export function readEnvProxy(env: NodeJS.ProcessEnv = process.env): EffectiveProxy | undefined {
  return inspectEnvProxy(env).effective;
}

/** Resolves active proxy settings from saved files (failing closed on invalid env proxy when useEnv is enabled). */
export function readEffectiveProxy(modelsPath?: string, env: NodeJS.ProcessEnv = process.env): EffectiveProxy | undefined {
  const config = readNetworkConfig(modelsPath);
  if (config?.proxyUrl) {
    const parsed = parseProxyUrl(config.proxyUrl);
    const saved = readNetworkAuth(modelsPath);
    const auth = saved && saved.url === parsed.origin && (saved.username || saved.password) ? saved : undefined;
    const proxy: ParsedProxy = { ...parsed, ...(auth ? { username: auth.username, password: auth.password } : {}) };
    return { httpProxy: proxy, httpsProxy: proxy, noProxy: config.noProxy };
  }
  if (config?.useEnv === false) return { noProxy: config.noProxy, directOnly: true };
  const report = inspectEnvProxy(env);
  if (report.invalidProxy) throw fail("invalid_input", report.invalidProxy);
  if (!report.effective) return undefined;
  return { ...report.effective, noProxy: mergeNoProxy(config?.noProxy ?? [], report.effective.noProxy).list };
}

/** Credential-free view of network settings safe to send to web clients. */
export function describeNetwork(modelsPath?: string, env: NodeJS.ProcessEnv = process.env): NetworkView {
  let config: NetworkConfig | undefined;
  let configInvalid = false;
  try { config = readNetworkConfig(modelsPath); } catch { configInvalid = true; }
  let auth: NetworkAuth | undefined;
  let authInvalid = false;
  try { auth = readNetworkAuth(modelsPath); } catch { authInvalid = true; }
  const proxyUrl = config?.proxyUrl ?? "";
  const useEnv = config?.useEnv ?? true;
  const noProxy = config?.noProxy ?? [];
  const hasAuth = Boolean(proxyUrl && auth && auth.url === proxyUrl && (auth.username || auth.password));
  const envReport = inspectEnvProxy(env);
  const envProxy = envReport.effective?.httpsProxy?.origin ?? envReport.effective?.httpProxy?.origin;
  const effectiveSource = proxyUrl ? "config" : useEnv && envProxy ? "env" : "none";
  const mergedDropped = !proxyUrl && useEnv && envReport.effective
    ? envReport.truncatedNoProxy + mergeNoProxy(noProxy, envReport.effective.noProxy).dropped
    : 0;
  const warnings: string[] = [];
  if (configInvalid) warnings.push("Saved network config is invalid; clear or re-enter it");
  if (authInvalid) warnings.push("Saved proxy credentials are invalid; clear or re-enter them");
  if (!proxyUrl && useEnv && envReport.invalidProxy) warnings.push(envReport.invalidProxy);
  if (useEnv && envReport.ignoredNoProxy > 0) warnings.push(`Ignored ${envReport.ignoredNoProxy} unsupported NO_PROXY entries`);
  if (mergedDropped > 0) warnings.push(`Truncated ${mergedDropped} NO_PROXY entries past limit (${MAX_NO_PROXY})`);
  return {
    proxyUrl, noProxy, useEnv, hasAuth, effectiveSource,
    ...(envProxy ? { envProxy } : {}),
    ...(warnings.length > 0 ? { envWarning: warnings.join("; ") } : {}),
  };
}

/** Validates both files against read-back schemas, then commits network.json and 0o600 network.keys.json atomically. */
export function saveNetwork(modelsPath: string, raw: z.input<typeof saveNetworkSchema>, env: NodeJS.ProcessEnv = process.env): NetworkView {
  const input = saveNetworkSchema.parse(raw);
  const noProxy = parseNoProxy(input.noProxy);
  const trimmedUrl = input.proxyUrl.trim();
  const netPath = networkPathOf(modelsPath);
  const keysPath = networkKeysPathOf(modelsPath);

  if (!trimmedUrl) {
    const config = input.useEnv && noProxy.length === 0 ? undefined : networkConfigSchema.parse({ noProxy, useEnv: input.useEnv });
    commitFilePair([
      { path: netPath, content: config ? `${JSON.stringify(config, null, 2)}\n` : undefined },
      { path: keysPath, content: undefined },
    ]);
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
    } else {
      const oldAuth = readNetworkAuth(modelsPath);
      if (oldAuth && oldAuth.url === parsed.origin && (oldAuth.username || oldAuth.password)) nextAuth = oldAuth;
    }
  }

  let validatedConfig: NetworkConfig;
  let validatedAuth: NetworkAuth | undefined;
  try {
    validatedConfig = networkConfigSchema.parse({ proxyUrl: parsed.origin, noProxy, useEnv: input.useEnv });
    validatedAuth = nextAuth ? networkAuthSchema.parse(nextAuth) : undefined;
  } catch {
    throw fail("invalid_input", "Invalid network proxy settings");
  }

  commitFilePair([
    { path: netPath, content: `${JSON.stringify(validatedConfig, null, 2)}\n` },
    { path: keysPath, content: validatedAuth ? `${JSON.stringify(validatedAuth, null, 2)}\n` : undefined, mode: 0o600 },
  ]);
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

/** Returns a scrubber covering all configured and environment proxy credentials. */
export function createProxyScrubber(modelsPath?: string, env: NodeJS.ProcessEnv = process.env): (text: string) => string {
  const secrets: string[] = [];
  try {
    const eff = readEffectiveProxy(modelsPath, env);
    if (eff?.httpProxy) secrets.push(...collectSecrets(eff.httpProxy));
    if (eff?.httpsProxy) secrets.push(...collectSecrets(eff.httpsProxy));
  } catch {}
  try {
    const auth = readNetworkAuth(modelsPath);
    if (auth?.username) secrets.push(auth.username, encodeURIComponent(auth.username));
    if (auth?.password) secrets.push(auth.password, encodeURIComponent(auth.password));
    if (auth && (auth.username || auth.password)) {
      const tok = Buffer.from(`${auth.username}:${auth.password}`).toString("base64");
      secrets.push(`Basic ${tok}`, tok);
    }
  } catch {}
  const envReport = inspectEnvProxy(env);
  if (envReport.effective?.httpProxy) secrets.push(...collectSecrets(envReport.effective.httpProxy));
  if (envReport.effective?.httpsProxy) secrets.push(...collectSecrets(envReport.effective.httpsProxy));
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

async function readBody(input: RequestInfo | URL, init: RequestInit | undefined, signal?: AbortSignal): Promise<Buffer | undefined> {
  const raw = init?.body !== undefined ? init.body : input instanceof Request ? input.body : undefined;
  if (raw === null || raw === undefined) return undefined;
  signal?.throwIfAborted();
  const limitErr = () => new TypeError("Request body exceeds buffer limit");
  if (typeof raw === "string") {
    if (Buffer.byteLength(raw) > MAX_BODY_BYTES) throw limitErr();
    return Buffer.from(raw);
  }
  if (raw instanceof URLSearchParams) {
    const str = raw.toString();
    if (Buffer.byteLength(str) > MAX_BODY_BYTES) throw limitErr();
    return Buffer.from(str);
  }
  if (raw instanceof ArrayBuffer) {
    if (raw.byteLength > MAX_BODY_BYTES) throw limitErr();
    return Buffer.from(raw);
  }
  if (ArrayBuffer.isView(raw)) {
    if (raw.byteLength > MAX_BODY_BYTES) throw limitErr();
    return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (raw instanceof Blob) {
    if (raw.size > MAX_BODY_BYTES) throw limitErr();
    return Buffer.from(await raw.arrayBuffer());
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  let onAbort: (() => void) | undefined;
  const makeAbortRace = (cancel: () => void) =>
    signal
      ? new Promise<never>((_, reject) => {
          onAbort = () => { cancel(); reject(signal.reason ?? new Error("Aborted")); };
          if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort, { once: true });
        })
      : undefined;

  if (typeof (raw as ReadableStream<Uint8Array>).getReader === "function") {
    const reader = (raw as ReadableStream<Uint8Array>).getReader();
    const stop = (reason?: unknown) => { void reader.cancel(reason).catch(() => {}); };
    const aborted = makeAbortRace(() => stop(signal?.reason));
    try {
      while (true) {
        const step = aborted ? await Promise.race([reader.read(), aborted]) : await reader.read();
        if (step.done) break;
        total += step.value.byteLength;
        if (total > MAX_BODY_BYTES) { stop(limitErr()); throw limitErr(); }
        chunks.push(step.value);
      }
      return Buffer.concat(chunks, total);
    } finally {
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      try { reader.releaseLock(); } catch {}
    }
  }
  const iter = (raw as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]();
  const stopIter = () => { void Promise.resolve().then(() => iter.return?.()).catch(() => {}); };
  const aborted = makeAbortRace(stopIter);
  try {
    while (true) {
      const step = aborted ? await Promise.race([iter.next(), aborted]) : await iter.next();
      if (step.done) break;
      total += step.value.byteLength;
      if (total > MAX_BODY_BYTES) { stopIter(); throw limitErr(); }
      chunks.push(step.value);
    }
    return Buffer.concat(chunks, total);
  } finally {
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

const outerProxyTls = (proxy: ParsedProxy, tlsOptions?: tls.ConnectionOptions) =>
  proxy.protocol === "https:"
    ? {
        ...(tlsOptions?.ca ? { ca: tlsOptions.ca } : {}),
        servername: isIP(proxy.hostname) === 0 ? proxy.hostname : "",
        checkServerIdentity: (_host: string, cert: tls.PeerCertificate) => tls.checkServerIdentity(proxy.hostname, cert),
        rejectUnauthorized: true,
      }
    : {};

function openTunnel(proxy: ParsedProxy, authority: string, targetHost: string, signal?: AbortSignal, tlsOptions?: tls.ConnectionOptions) {
  return new Promise<tls.TLSSocket>((resolve, reject) => {
    const auth = proxyAuth(proxy);
    const req = (proxy.protocol === "https:" ? https : http).request({
      host: proxy.hostname, port: proxy.port, method: "CONNECT", path: authority,
      headers: { host: authority, ...(auth ? { "proxy-authorization": auth } : {}) },
      agent: false,
      ...outerProxyTls(proxy, tlsOptions),
      signal,
    });
    req.once("error", reject);
    req.once("connect", (res, socket, head) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        return reject(new Error(res.statusCode === 407 ? "Proxy authentication failed (407)" : `Proxy CONNECT rejected with status ${res.statusCode ?? 0}`));
      }
      if (head.length > 0) socket.unshift(head);
      const tlsSock = tls.connect({
        ...tlsOptions,
        socket,
        servername: isIP(targetHost) === 0 ? targetHost : undefined,
        checkServerIdentity: (_host, cert) => tls.checkServerIdentity(targetHost, cert),
        rejectUnauthorized: true,
      });
      let done = false;
      const onAbort = () => finish(signal?.reason ?? new Error("Aborted"), true);
      const onClose = () => finish(new Error("Proxy closed connection during TLS handshake"));
      const finish = (err?: unknown, destroy = false) => {
        if (done) return;
        done = true;
        signal?.removeEventListener("abort", onAbort);
        tlsSock.off("close", onClose);
        if (destroy) tlsSock.destroy();
        if (err) reject(err);
        else resolve(tlsSock);
      };
      if (signal?.aborted) return onAbort();
      signal?.addEventListener("abort", onAbort, { once: true });
      tlsSock.once("close", onClose);
      tlsSock.once("error", (err) => finish(err));
      tlsSock.once("secureConnect", () => finish());
    });
    req.end();
  });
}

function sendDirect(
  target: URL, method: string, headers: Record<string, string>,
  body: Buffer | undefined, signal?: AbortSignal, tlsOptions?: tls.ConnectionOptions,
): Promise<Response> {
  const sendHeaders: Record<string, string> = { ...headers, host: target.host };
  if (body !== undefined && !("content-length" in sendHeaders)) sendHeaders["content-length"] = String(body.byteLength);
  const host = unbracket(target.hostname);
  const port = target.port ? Number(target.port) : target.protocol === "https:" ? 443 : 80;
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = (target.protocol === "https:" ? https : http).request(
      {
        host, port, method, path: `${target.pathname}${target.search}`, headers: sendHeaders,
        // agent: false ensures Node 26 never inherits NODE_USE_ENV_PROXY for direct or bypassed calls.
        agent: false,
        ...(target.protocol === "https:"
          ? {
              ...(tlsOptions?.ca ? { ca: tlsOptions.ca } : {}),
              servername: isIP(host) === 0 ? host : "",
              checkServerIdentity: (_h: string, cert: tls.PeerCertificate) => tls.checkServerIdentity(host, cert),
              rejectUnauthorized: true,
            }
          : {}),
        signal,
      },
      (res) => { settled = true; resolve(toResponse(res)); },
    );
    req.on("error", (err) => { if (!settled) { settled = true; reject(err); } });
    req.end(body && body.byteLength > 0 ? body : undefined);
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
          headers: sendHeaders, agent: false, ...outerProxyTls(proxy, tlsOptions), signal,
        },
        (res) => {
          settled = true;
          if (res.statusCode === 407) {
            res.resume();
            return reject(new Error("Proxy authentication failed (407)"));
          }
          resolve(toResponse(res));
        },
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
    let body = method === "GET" || method === "HEAD" ? undefined : await readBody(input, init, signal);

    for (let hop = 0; hop <= maxRedirects; hop++) {
      const proxy = currentUrl.protocol === "https:" ? config.httpsProxy : config.httpProxy;
      const useProxy = Boolean(proxy && !shouldBypassProxy(currentUrl, config.noProxy));
      let res: Response;
      if (useProxy && proxy) {
        try {
          res = await sendProxied(currentUrl, proxy, method, cleanHeaders(headers), body, signal, options.tlsOptions);
        } catch (error) {
          throw new TypeError(`Proxy request failed: ${scrubProxySecrets(error instanceof Error ? error.message : String(error), collectSecrets(proxy))}`);
        }
      } else if (options.baseFetch) {
        res = await options.baseFetch(currentUrl, { method, headers, body: body ? new Uint8Array(body) : undefined, signal, redirect: "manual" });
      } else {
        res = await sendDirect(currentUrl, method, cleanHeaders(headers), body, signal, options.tlsOptions);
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
