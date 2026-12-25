import { lookup as dnsLookupNative } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { z } from "zod";
import { fail } from "#kernel";
import { cleanParams, defaultProviderUrls, effectiveProviderUrl, modelParamsSchema, providerTypes, scrubKey, type ModelParams, type ProviderType } from "../plugins/models/index.ts";

export const DEFAULT_PUBLIC_MODELS = [defaultProviderUrls.openai!, defaultProviderUrls.anthropic!, defaultProviderUrls.google!] as const;
export type AllowedModelEntry = { url: string; origin: string; pathPrefix: string; type: ProviderType; loopback: boolean };
export type DnsLookupFn = (hostname: string) => Promise<{ address: string; family: 4 | 6 }[]>;
export type VisitorModelState = { type: ProviderType; url: string; model: string; apiKey: string; params?: ModelParams };

const MAX_BODY_BYTES = 16 * 1024 * 1024;
const UNSAFE_PATH_RE = /(?:^|[\\/])\.\.?(?:[\\/]|$)|%(?:2e|2f|5c)|\\/i;
const modelIdSchema = z.string().max(256).regex(/^[\x20-\x7e]+$/).trim().min(1).max(200).regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/).refine((m) => !m.includes("..") && !m.includes("//"), "Invalid model name");
const bareHost = (h: string) => (h.startsWith("[") && h.endsWith("]") ? h.slice(1, -1) : h);
const normalizeHost = (h: string) => bareHost(h).toLowerCase().replace(/\.+$/, "");
const isLoopbackHost = (h: string) => {
  const n = normalizeHost(h);
  return n === "localhost" || n.endsWith(".localhost") || n === "127.0.0.1" || n === "::1";
};
const isRedirect = (status: number) => status >= 300 && status < 400 && status !== 304;
const isNullBodyStatus = (status: number) => status === 204 || status === 205 || status === 304;
const abortReason = (signal: AbortSignal) => (signal.reason instanceof Error ? signal.reason : new Error("Aborted"));

function hasUnsafeRawPath(raw: string): boolean {
  if (/[\x00-\x1f\x7f]/.test(raw)) return true;
  const scheme = raw.indexOf("://");
  if (scheme < 0) return true;
  const head = raw.slice(scheme + 3).split(/[?#]/, 1)[0] ?? "";
  if (head.includes("\\")) return true;
  const slash = head.indexOf("/");
  return slash >= 0 && UNSAFE_PATH_RE.test(head.slice(slash));
}

function parseIpv4(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^(?:0|[1-9]\d{0,2})$/.test(p) ? Number(p) : -1));
  return nums.every((n) => n >= 0 && n <= 255) ? (nums as [number, number, number, number]) : null;
}

function isBlockedIpv4(a: number, b: number, c: number, d: number, allowLoopback: boolean): boolean {
  if (a === 0 || a === 10 || a >= 224 || (a === 169 && b === 254) || (a === 192 && b === 168)) return true;
  if (a === 127) return !allowLoopback;
  if ((a === 100 && b >= 64 && b <= 127) || (a === 172 && b >= 16 && b <= 31) || (a === 198 && (b === 18 || b === 19))) return true;
  if ((a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 192 && b === 88 && c === 99) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113)) return true;
  return a === 255 && b === 255 && c === 255 && d === 255;
}

function parseIpv6(raw: string): number[] | null {
  let ip = bareHost(raw).toLowerCase();
  if (!ip || ip.includes("%")) return null;
  const lastColon = ip.lastIndexOf(":");
  if (lastColon >= 0 && ip.slice(lastColon + 1).includes(".")) {
    const v4 = parseIpv4(ip.slice(lastColon + 1));
    if (!v4) return null;
    ip = `${ip.slice(0, lastColon)}:${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
  }
  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const parsePart = (s: string) => (s ? s.split(":").map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : -1)) : []);
  const left = parsePart(halves[0]!), right = halves.length === 2 ? parsePart(halves[1]!) : [];
  if (left.some((n) => n < 0) || right.some((n) => n < 0)) return null;
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

/** Rejects loopback, private, link-local, metadata, CGNAT, multicast, NAT64, SIIT, Teredo, and IPv4-mapped internal addresses. */
export function isBlockedIp(raw: string, allowLoopback = false): boolean {
  const ip = bareHost(raw).trim();
  if (!ip || ip.includes("%")) return true;
  const v4 = parseIpv4(ip);
  if (v4) return isBlockedIpv4(v4[0], v4[1], v4[2], v4[3], allowLoopback);
  const h = parseIpv6(ip);
  if (!h || h.every((n) => n === 0)) return true;
  if (h.slice(0, 7).every((n) => n === 0) && h[7] === 1) return !allowLoopback;
  if (h.slice(0, 5).every((n) => n === 0) && h[5] === 0xffff) return isBlockedIpv4(h[6]! >> 8, h[6]! & 0xff, h[7]! >> 8, h[7]! & 0xff, allowLoopback);
  if (h.slice(0, 4).every((n) => n === 0) && h[4] === 0xffff && h[5] === 0) return true;
  if (h.slice(0, 6).every((n) => n === 0)) return true;
  if (h[0] === 0x0064 && h[1] === 0xff9b && ((h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) || h[2] === 1)) return true;
  if ((h[0]! & 0xfe00) === 0xfc00 || (h[0]! & 0xffc0) === 0xfe80 || (h[0]! & 0xffc0) === 0xfec0 || (h[0]! & 0xff00) === 0xff00) return true;
  return (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) || (h[0] === 0x2001 && (h[1] === 0 || h[1] === 0x0db8)) || h[0] === 0x2002;
}

export function inferProviderType(hostname: string): ProviderType {
  const h = bareHost(hostname).toLowerCase();
  return h === "api.openai.com" ? "openai" : h === "api.anthropic.com" ? "anthropic" : h === "generativelanguage.googleapis.com" ? "google" : "openai-compatible";
}

/** Parses operator-configured `--allow-model` / `COVEL_PUBLIC_MODEL_ORIGINS` entries strictly. */
export function parseAllowedModels(rawList: readonly string[] | undefined, allowLoopback = false): AllowedModelEntry[] {
  if (!rawList || rawList.length === 0) return [];
  const expanded = rawList.flatMap((s) => s.split(",").map((p) => p.trim()).filter(Boolean))
    .flatMap((s) => (s.toLowerCase() === "default" ? [...DEFAULT_PUBLIC_MODELS] : [s]));
  const seen = new Set<string>(), out: AllowedModelEntry[] = [];
  for (const item of expanded) {
    if (hasUnsafeRawPath(item)) throw new Error(`Invalid allowed model URL: ${item}`);
    const u = URL.parse(item);
    if (!u || u.username || u.password || u.search || u.hash || UNSAFE_PATH_RE.test(u.pathname)) throw new Error(`Invalid allowed model URL: ${item}`);
    const loopback = isLoopbackHost(u.hostname);
    if (u.protocol !== "https:" && !(allowLoopback && loopback && u.protocol === "http:")) throw new Error(`Allowed model URL must use https://: ${item}`);
    const host = bareHost(u.hostname);
    if ((isIP(host) && isBlockedIp(host, allowLoopback && loopback)) || (!allowLoopback && loopback)) throw new Error(`Allowed model URL must not target a private or loopback host: ${item}`);
    const pathPrefix = u.pathname.replace(/\/+$/, "");
    const canonical = `${u.origin}${pathPrefix}`;
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    out.push({ url: canonical, origin: u.origin, pathPrefix, type: inferProviderType(u.hostname), loopback });
  }
  return out;
}

/** Matches a base or outbound request URL strictly against the operator allowlist. */
export function matchAllowedModel(rawUrl: string, allowed: readonly AllowedModelEntry[], options: { allowQuery?: boolean } = {}): { url: URL; entry: AllowedModelEntry } {
  if (hasUnsafeRawPath(rawUrl)) throw fail("not_allowed", "Model URL is not allowed");
  const u = URL.parse(rawUrl);
  if (!u || u.username || u.password || u.hash || (!options.allowQuery && u.search) || UNSAFE_PATH_RE.test(u.pathname)) throw fail("not_allowed", "Model URL is not allowed");
  for (const entry of allowed) {
    if (u.origin === entry.origin && (entry.pathPrefix === "" || u.pathname === entry.pathPrefix || u.pathname.startsWith(`${entry.pathPrefix}/`))) return { url: u, entry };
  }
  throw fail("not_allowed", "Model URL is not on the server allowlist");
}

const visitorEndpoint = {
  type: z.enum(providerTypes).default("openai-compatible"),
  url: z.union([z.url(), z.literal("")]).optional(),
  model: modelIdSchema,
  apiKey: z.string().max(512).regex(/^[\x20-\x7e]*$/, "Invalid API key").trim().optional(),
};
export const visitorModelTestSchema = z.strictObject(visitorEndpoint);
export const visitorModelSaveSchema = z.union([
  z.strictObject({ clear: z.literal(true) }),
  z.strictObject({ ...visitorEndpoint, params: modelParamsSchema.optional() }),
]);

export function resolveVisitorEndpoint(input: { type: ProviderType; url?: string }, allowed: readonly AllowedModelEntry[]): string {
  const raw = effectiveProviderUrl({ type: input.type, url: input.url || undefined });
  if (!raw) throw fail("invalid_input", "A model URL is required");
  return matchAllowedModel(raw, allowed).url.href.replace(/\/+$/, "");
}

async function toBodyBuffer(body: BodyInit | null | undefined, signal?: AbortSignal): Promise<Buffer | undefined> {
  if (body == null) return undefined;
  const check = (b: Buffer) => { if (b.byteLength > MAX_BODY_BYTES) throw fail("save_too_large", "Request body too large"); return b; };
  if (typeof body === "string" || body instanceof URLSearchParams) return check(Buffer.from(body.toString(), "utf8"));
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return check(body instanceof ArrayBuffer ? Buffer.from(body) : Buffer.from(body.buffer, body.byteOffset, body.byteLength));
  if (body instanceof Blob) { if (body.size > MAX_BODY_BYTES) throw fail("save_too_large", "Request body too large"); return Buffer.from(await body.arrayBuffer()); }
  if (body instanceof ReadableStream) {
    const reader = body.getReader(), chunks: Buffer[] = [];
    let total = 0;
    try {
      for (;;) {
        if (signal?.aborted) { void reader.cancel().catch(() => {}); throw abortReason(signal); }
        let onAbort: (() => void) | undefined;
        const next = signal
          ? await Promise.race([
              reader.read(),
              new Promise<never>((_, reject) => { onAbort = () => { void reader.cancel().catch(() => {}); reject(abortReason(signal)); }; signal.addEventListener("abort", onAbort, { once: true }); }),
            ]).finally(() => { if (onAbort) signal.removeEventListener("abort", onAbort); })
          : await reader.read();
        if (next.done) break;
        const c = Buffer.from(next.value);
        if ((total += c.byteLength) > MAX_BODY_BYTES) { void reader.cancel().catch(() => {}); throw fail("save_too_large", "Request body too large"); }
        chunks.push(c);
      }
      return Buffer.concat(chunks, total);
    } finally { reader.releaseLock(); }
  }
  throw fail("invalid_input", "Unsupported request body");
}

/** Creates an SSRF-hardened, DNS-pinning, redirect-refusing fetch strictly bound to the operator allowlist. */
export function createSafeModelFetch(
  allowed: readonly AllowedModelEntry[],
  options: { dnsLookup?: DnsLookupFn; transport?: typeof fetch; scrub?: (text: string) => string; onBlocked?: (err: Error) => void; signal?: AbortSignal; maxResponseBytes?: number } = {},
): typeof fetch {
  const maxResponseBytes = options.maxResponseBytes ?? MAX_BODY_BYTES;
  const resolveDns: DnsLookupFn = options.dnsLookup ?? (async (hostname) => (await dnsLookupNative(hostname, { all: true, verbatim: true })).map((r) => ({ address: r.address, family: r.family === 6 ? 6 : 4 })));
  const block = (msg: string): never => { const err = fail("not_allowed", msg); options.onBlocked?.(err); throw err; };
  const cleanErr = (err: unknown) => { const msg = err instanceof Error ? err.message : String(err); return new Error(options.scrub ? options.scrub(msg) : msg); };

  return async (input, init) => {
    const req = input instanceof Request ? input : undefined;
    const signals = [options.signal, init?.signal, req?.signal].filter((s): s is AbortSignal => s != null);
    const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
    if (signal?.aborted) throw abortReason(signal);

    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    let url: URL, entry: AllowedModelEntry;
    try { ({ url, entry } = matchAllowedModel(rawUrl, allowed, { allowQuery: true })); }
    catch (error) { options.onBlocked?.(error as Error); throw error; }

    const host = bareHost(url.hostname);
    let dnsAbort: (() => void) | undefined;
    const lookupPromise: Promise<{ address: string; family: 4 | 6 }[]> = isIP(host)
      ? Promise.resolve([{ address: host, family: isIP(host) === 6 ? 6 : 4 }])
      : resolveDns(host).catch(() => { throw fail("unavailable", "Could not resolve model host"); });
    const addrs = signal
      ? await Promise.race([
          lookupPromise,
          new Promise<never>((_, reject) => { dnsAbort = () => reject(abortReason(signal)); signal.addEventListener("abort", dnsAbort, { once: true }); }),
        ]).finally(() => { if (dnsAbort) signal.removeEventListener("abort", dnsAbort); })
      : await lookupPromise;
    if (signal?.aborted) throw abortReason(signal);
    if (addrs.length === 0 || addrs.some((a) => isBlockedIp(a.address, entry.loopback))) block("Target address is not allowed");

    if (options.transport) {
      let res: Response;
      try { res = await options.transport(url.href, { ...init, redirect: "manual", ...(signal ? { signal } : {}) }); }
      catch (error) { throw signal?.aborted ? abortReason(signal) : cleanErr(error); }
      if (isRedirect(res.status)) { await res.body?.cancel().catch(() => {}); block("Redirects are not allowed"); }
      return res;
    }

    const pinned = addrs[0]!, method = (init?.method ?? req?.method ?? "GET").toUpperCase();
    const hdrs = new Headers(req?.headers);
    if (init?.headers) new Headers(init.headers).forEach((v, k) => hdrs.set(k, v));
    hdrs.delete("host"); hdrs.delete("connection");
    hdrs.set("accept-encoding", "identity");
    const bodyBuf = await toBodyBuffer(init?.body ?? (req?.body ?? undefined), signal);
    if (bodyBuf !== undefined) hdrs.set("content-length", String(bodyBuf.byteLength));
    const nodeHeaders: Record<string, string> = {};
    hdrs.forEach((v, k) => { nodeHeaders[k] = v; });

    const reqFn = url.protocol === "https:" ? httpsRequest : httpRequest;
    const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
    return await new Promise<Response>((resolveResponse, rejectResponse) => {
      if (signal?.aborted) return rejectResponse(abortReason(signal));
      const lookup = (_h: string, opts: { all?: boolean } | ((e: Error | null, a: string, f: number) => void), cb?: (e: Error | null, a: unknown, f?: number) => void) =>
        typeof opts === "function" ? opts(null, pinned.address, pinned.family) : opts?.all ? cb?.(null, [{ address: pinned.address, family: pinned.family }]) : cb?.(null, pinned.address, pinned.family);
      let activeRes: { destroy: () => void } | undefined;
      const onAbort = () => {
        const err = abortReason(signal!);
        activeRes?.destroy();
        clientReq.destroy(err);
      };
      const clientReq = reqFn(
        {
          protocol: url.protocol, hostname: host, port, path: `${url.pathname}${url.search}`, method, headers: nodeHeaders,
          agent: false, lookup: lookup as never, ...(url.protocol === "https:" ? { servername: isIP(host) ? "" : host, rejectUnauthorized: true } : {}),
        },
        (res) => {
          activeRes = res;
          const status = res.statusCode ?? 500;
          if (isRedirect(status)) { res.destroy(); signal?.removeEventListener("abort", onAbort); const err = fail("not_allowed", "Redirects are not allowed"); options.onBlocked?.(err); return rejectResponse(err); }
          const declaredLength = Number(res.headers["content-length"]);
          if (Number.isFinite(declaredLength) && declaredLength > maxResponseBytes) { res.destroy(); signal?.removeEventListener("abort", onAbort); return rejectResponse(fail("save_too_large", "Model response too large")); }
          const outHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) for (const item of Array.isArray(v) ? v : [v]) outHeaders.append(k, item);
          if (isNullBodyStatus(status)) { signal?.removeEventListener("abort", onAbort); res.destroy(); return resolveResponse(new Response(null, { status, statusText: res.statusMessage, headers: outHeaders })); }
          let closed = false, received = 0;
          const stream = new ReadableStream<Uint8Array>({
            start(c) {
              res.on("data", (chunk: Buffer) => {
                if (closed) return;
                if ((received += chunk.byteLength) > maxResponseBytes) {
                  closed = true; signal?.removeEventListener("abort", onAbort); res.destroy();
                  c.error(fail("save_too_large", "Model response too large"));
                  return;
                }
                c.enqueue(new Uint8Array(chunk));
                if ((c.desiredSize ?? 0) <= 0) res.pause();
              });
              res.on("end", () => { signal?.removeEventListener("abort", onAbort); if (!closed) { closed = true; c.close(); } });
              res.on("error", (e) => { signal?.removeEventListener("abort", onAbort); if (!closed) { closed = true; c.error(signal?.aborted ? abortReason(signal) : cleanErr(e)); } });
              res.on("close", () => { signal?.removeEventListener("abort", onAbort); if (!closed && !res.complete) { closed = true; c.error(signal?.aborted ? abortReason(signal) : new Error("Upstream connection closed")); } });
              res.pause();
            },
            pull() { if (!closed && !res.destroyed) res.resume(); },
            cancel() { closed = true; signal?.removeEventListener("abort", onAbort); res.destroy(); },
          });
          resolveResponse(new Response(stream, { status, statusText: res.statusMessage, headers: outHeaders }));
        },
      );
      signal?.addEventListener("abort", onAbort, { once: true });
      clientReq.on("error", (err) => { signal?.removeEventListener("abort", onAbort); rejectResponse(signal?.aborted ? abortReason(signal) : cleanErr(err)); });
      clientReq.end(bodyBuf);
    });
  };
}

export const cleanVisitorParams = (params?: ModelParams) => { const c = cleanParams(params); return Object.keys(c).length > 0 ? c : undefined; };

export function scrubVisitorKey(text: string, apiKey?: string): string {
  if (!apiKey) return text;
  let out = scrubKey(text, apiKey);
  const encoded = encodeURIComponent(apiKey);
  if (encoded !== apiKey) out = scrubKey(out, encoded);
  return out;
}
