import type { Context } from "hono";
import { getConnInfo } from "@hono/node-server/conninfo";

export function normalizeIp(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("::ffff:")) return trimmed.slice("::ffff:".length);
  return trimmed;
}

export function parseTrustedProxyIps(
  raw: string | undefined,
): ReadonlySet<string> {
  const ips = new Set<string>();
  for (const part of (raw ?? "").split(",")) {
    const normalized = normalizeIp(part);
    if (normalized) ips.add(normalized);
  }
  return ips;
}

export function requestRemoteAddr(c: Context): string | undefined {
  // @hono/node-server does NOT attach the client address to the raw Request;
  // it is only exposed via getConnInfo (reads the underlying socket).
  // getConnInfo throws when there is no socket (e.g. app.request() in tests)
  // — fall back to undefined there.
  try {
    return normalizeIp(getConnInfo(c).remote.address);
  } catch {
    return undefined;
  }
}
