import { readFileSync } from "node:fs";
import { request } from "node:http";
import { pathToFileURL } from "node:url";

/** Maps wildcard listen addresses to the matching loopback address family for local health probes. */
export function probeHostFor(host: string): string {
  const clean = host.trim().replace(/^\[|\]$/g, "");
  if (!clean || clean === "0.0.0.0") return "127.0.0.1";
  if (clean === "::") return "::1";
  return clean;
}

export function resolveHealthTarget(env: NodeJS.ProcessEnv = process.env): { host: string; port: number } | undefined {
  const file = env.COVEL_HEALTH_FILE;
  if (file) {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as { host?: unknown; port?: unknown };
      if (typeof parsed.host === "string" && typeof parsed.port === "number" && Number.isInteger(parsed.port) && parsed.port > 0 && parsed.port <= 65535)
        return { host: probeHostFor(parsed.host), port: parsed.port };
    } catch {}
    return undefined;
  }
  const rawPort = env.PORT || "3300";
  if (!/^\d+$/.test(rawPort)) return undefined;
  const port = Number(rawPort);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return undefined;
  return { host: probeHostFor(env.COVEL_HOST || "127.0.0.1"), port };
}

export function probeHealth(target = resolveHealthTarget()): Promise<boolean> {
  if (!target) return Promise.resolve(false);
  return new Promise((resolve) => {
    const req = request({ host: target.host, port: target.port, path: "/healthz", method: "GET", timeout: 4000 }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode === 200));
    });
    req.on("timeout", () => { req.destroy(); resolve(false); });
    req.on("error", () => resolve(false));
    req.end();
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit((await probeHealth()) ? 0 : 1);
}
