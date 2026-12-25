/** Returns true only when rawUrl targets the exact loopback origin of the local Covel server. */
export function isAppUrl(rawUrl: string, appOrigin: string): boolean {
  const target = URL.parse(rawUrl);
  const expected = URL.parse(appOrigin);
  if (!target || !expected) return false;
  return target.origin === expected.origin && target.protocol === "http:";
}

/** Returns true only for external http(s) URLs safe to hand to the OS browser. */
export function isAllowedExternalUrl(rawUrl: string): boolean {
  const parsed = URL.parse(rawUrl);
  if (!parsed) return false;
  return parsed.protocol === "https:" || parsed.protocol === "http:";
}

/** Builds an HTTP Basic header matching web/server.ts's password check. */
export function basicAuthHeader(token: string): string {
  return `Basic ${Buffer.from(`:${token}`, "utf8").toString("base64")}`;
}
