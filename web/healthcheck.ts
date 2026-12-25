import { randomBytes } from "node:crypto";
import { closeSync, constants, lstatSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { request } from "node:http";
import { pathToFileURL } from "node:url";

const HEALTH_MARKER = "covel-health";
const activeTokens = new Set<string>();
type HealthMarker = { marker: typeof HEALTH_MARKER; pid: number; token: string; host: string; port: number };

/** Validates an explicit listen host, rejecting blank strings and malformed brackets. */
export function parseListenHost(raw: string): string {
  const trimmed = raw.trim();
  const hasOpen = trimmed.startsWith("["), hasClose = trimmed.endsWith("]");
  const inner = hasOpen && hasClose ? trimmed.slice(1, -1) : trimmed;
  if (!trimmed || hasOpen !== hasClose || !inner || /[\[\]\s]/.test(inner)) throw new Error(`Invalid host: ${JSON.stringify(raw)}`);
  return inner;
}

/** Maps wildcard listen addresses to the matching loopback address family for local health probes. */
export function probeHostFor(host: string): string {
  const clean = host.trim().replace(/^\[|\]$/g, "");
  return !clean || clean === "0.0.0.0" ? "127.0.0.1" : clean === "::" ? "::1" : clean;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return (err as NodeJS.ErrnoException).code === "EPERM"; }
}

function readHealthMarker(file: string): HealthMarker | undefined {
  try {
    const st = lstatSync(file);
    if (!st.isFile() || st.size > 4096) return undefined;
    const p = JSON.parse(readFileSync(file, "utf8")) as Partial<HealthMarker>;
    if (p?.marker === HEALTH_MARKER && Number.isInteger(p.pid) && p.pid! > 0 && typeof p.token === "string" && p.token.length >= 8 && typeof p.host === "string" && Number.isInteger(p.port) && p.port! > 0 && p.port! <= 65535)
      return p as HealthMarker;
  } catch {}
  return undefined;
}

function writeExclusive(file: string, content: string): boolean {
  let fd: number;
  try { fd = openSync(file, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600); }
  catch (err) { if ((err as NodeJS.ErrnoException).code === "EEXIST") return false; throw err; }
  try { writeSync(fd, content, undefined, "utf8"); } finally { closeSync(fd); }
  return true;
}

/** Exclusively claims a healthcheck marker file after listening succeeds; refuses unrelated or live-owned files. */
export function claimHealthFile(file: string, host: string, port: number): (() => void) | undefined {
  const token = randomBytes(12).toString("hex");
  const body = `${JSON.stringify({ marker: HEALTH_MARKER, pid: process.pid, token, host: probeHostFor(host), port })}\n`;
  let claimed = false;
  try {
    claimed = writeExclusive(file, body);
    if (!claimed) {
      const existing = readHealthMarker(file);
      // Treat same-PID markers not owned by this live process as stale (e.g. PID 1 container restart after SIGKILL).
      const stale = existing && !activeTokens.has(existing.token) && (existing.pid === process.pid || !isPidAlive(existing.pid));
      if (stale) { try { unlinkSync(file); } catch {} claimed = writeExclusive(file, body); }
    }
  } catch { return undefined; }
  if (!claimed) return undefined;
  activeTokens.add(token);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeTokens.delete(token);
    const current = readHealthMarker(file);
    if (current && current.pid === process.pid && current.token === token) try { unlinkSync(file); } catch {}
  };
}

export function resolveHealthTarget(env: NodeJS.ProcessEnv = process.env): { host: string; port: number } | undefined {
  if (env.COVEL_HEALTH_FILE) {
    const marker = readHealthMarker(env.COVEL_HEALTH_FILE);
    return marker && isPidAlive(marker.pid) ? { host: probeHostFor(marker.host), port: marker.port } : undefined;
  }
  const rawPort = env.PORT || "3300";
  const port = Number(rawPort);
  if (!/^\d+$/.test(rawPort) || !Number.isSafeInteger(port) || port < 1 || port > 65535) return undefined;
  try { return { host: probeHostFor(parseListenHost(env.COVEL_HOST ?? "127.0.0.1")), port }; } catch { return undefined; }
}

export function probeHealth(target = resolveHealthTarget(), timeout = 4000): Promise<boolean> {
  if (!target) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => { if (!settled) { settled = true; resolve(ok); } };
    const req = request({ host: target.host, port: target.port, path: "/healthz", method: "GET", timeout }, (res) => {
      res.on("error", () => finish(false));
      res.on("aborted", () => finish(false));
      res.on("end", () => finish(res.statusCode === 200 && res.complete));
      res.on("close", () => finish(res.statusCode === 200 && res.complete));
      res.resume();
    });
    req.on("timeout", () => { req.destroy(); finish(false); });
    req.on("error", () => finish(false));
    req.end();
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit((await probeHealth()) ? 0 : 1);
