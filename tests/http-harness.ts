import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { promisify } from "node:util";
import { crc32, deflateRawSync } from "node:zlib";
import { createProgram } from "../cli/program.ts";
import type { ScreenEvent } from "../web/messages.ts";
import { createWeb } from "../web/server.ts";
import { cleanup, closeHttp } from "./cleanup.ts";

const execFileAsync = promisify(execFile);

export type Cleaner = ReturnType<typeof cleanup>;
const asCleaner = (tOrClean: TestContext | Cleaner): Cleaner => ("add" in tOrClean ? tOrClean : cleanup(tOrClean));

/** Creates a temp directory registered for LIFO cleanup. */
export async function tempDir(tOrClean: TestContext | Cleaner, prefix = "covel-test-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  asCleaner(tOrClean).dir(dir);
  return dir;
}

async function listenLocal(tOrClean: TestContext | Cleaner, server: Server) {
  server.listen(0, "127.0.0.1");
  server.keepAliveTimeout = 60_000;
  server.headersTimeout = 65_000;
  await once(server, "listening");
  asCleaner(tOrClean).add(() => closeHttp(server));
  return { server, port: (server.address() as AddressInfo).port };
}

/** Starts createWeb() on 127.0.0.1:0 with LIFO closeHttp cleanup and JSON/SSE helpers. */
export async function startWeb(tOrClean: TestContext | Cleaner, ...args: Parameters<typeof createWeb>) {
  const { server, port } = await listenLocal(tOrClean, createWeb(...args));
  const base = `http://localhost:${port}`;
  return {
    server,
    port,
    base,
    post: <T = any>(path: string, body: unknown, headers: Record<string, string> = {}) => postJson<T>(base, path, body, headers),
    get: <T = any>(path: string, headers: Record<string, string> = {}) => getJson<T>(base, path, headers),
    watch: (game: string, language = "en", headers?: Record<string, string>) => openSse(`${base}/games/${game}/events?language=${language}`, headers),
  };
}

/** Starts a fresh temp dir + createProgram + createWeb in strict LIFO cleanup order (closeHttp -> prog.close -> rm dir). */
export async function startProgramWeb(
  t: TestContext,
  opts: Partial<Parameters<typeof createProgram>[0]> = {},
  webOpts?: Partial<Parameters<typeof createWeb>[0]>,
) {
  const clean = cleanup(t);
  const dir = await tempDir(clean);
  const prog = await createProgram({ games: join(dir, "games.db"), packs: join(dir, "packs"), models: join(dir, "models.json"), ...opts });
  clean.add(() => prog.close());
  const web = await startWeb(clean, { ...prog, ...webOpts } as Parameters<typeof createWeb>[0]);
  return { clean, dir, prog, ...web };
}

/** Starts a local mock HTTP server on 127.0.0.1:0 with LIFO closeHttp cleanup. */
export async function startMockHttp(
  tOrClean: TestContext | Cleaner,
  handler: (req: IncomingMessage, res: ServerResponse, body: Buffer) => void | Promise<void>,
) {
  const { server, port } = await listenLocal(tOrClean, createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    try {
      await handler(req, res, Buffer.concat(chunks));
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end("Internal Server Error");
    }
  }));
  return { server, port, url: `http://127.0.0.1:${port}` };
}

export async function getJson<T = any>(base: string, path: string, headers: Record<string, string> = {}) {
  const res = await fetch(base + path, { headers });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, body: (text ? JSON.parse(text) : null) as T };
}

export async function postJson<T = any>(base: string, path: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, body: (text ? JSON.parse(text) : null) as T };
}

export function rawHttp(port: number, opts: { method?: string; path: string; headers?: Record<string, string>; body?: string | Buffer }) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
    const req = httpRequest({ hostname: "127.0.0.1", port, method: opts.method ?? "POST", path: opts.path, headers: opts.headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(Buffer.from(c)));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    if (opts.body !== undefined) req.end(opts.body);
    else req.end();
  });
}

/** Opens a POST SSE stream and returns a batch reader resolving when stop(event) is true (default: type === "views"). */
export async function openSse<T extends { type: string } = ScreenEvent>(url: string, headers: Record<string, string> = {}, body = "null") {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
  assert.equal(res.status, 200, `SSE failed with ${res.status}`);
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  const next = async (stop: (e: T) => boolean = (e) => e.type === "views"): Promise<T[]> => {
    const events: T[] = [];
    while (events.length === 0 || !stop(events.at(-1)!)) {
      const end = buf.indexOf("\n\n");
      if (end < 0) {
        const chunk = await reader.read();
        if (chunk.done) assert.fail(`SSE stream ended early after ${events.length} events`);
        buf += chunk.value;
      } else {
        const line = buf.slice(0, end);
        buf = buf.slice(end + 2);
        if (line.startsWith("data: ")) events.push(JSON.parse(line.slice(6)));
      }
    }
    return events;
  };
  return Object.assign(next, { close: () => reader.cancel(), headers: res.headers });
}

/** Minimal valid 1x1 red PNG. */
export const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
);

/** Minimal valid PCM WAV buffer. */
export function makeWav(samples = 8, sampleRate = 8000): Buffer {
  const dataBytes = samples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVEfmt ", 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

/** Minimal ZIP writer supporting compression, Unix modes, flags, spoofed sizes, data descriptors, and EOCD count. */
export function makeTestZip(
  entries: {
    name: string;
    data?: Buffer | string;
    deflate?: boolean;
    unixMode?: number;
    flags?: number;
    cdFlags?: number;
    spoofUncompSize?: number;
    corruptCrc?: boolean;
    lfhName?: string;
    zeroLfhSizes?: boolean;
    dataDescriptor?: boolean;
  }[],
  opts: { eocdCount?: number } = {},
): Buffer {
  const locals: Buffer[] = [], centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const raw = typeof e.data === "string" ? Buffer.from(e.data, "utf8") : (e.data ?? Buffer.alloc(0));
    const comp = e.deflate ? deflateRawSync(raw) : raw;
    const method = e.deflate ? 8 : 0;
    const crc = ((crc32(raw) >>> 0) ^ (e.corruptCrc ? 1 : 0)) >>> 0;
    const flags = e.flags ?? 0, cdFlags = e.cdFlags ?? flags;
    const nameBuf = Buffer.from(e.name, "utf8"), lfhNameBuf = Buffer.from(e.lfhName ?? e.name, "utf8");
    const uncomp = e.spoofUncompSize ?? raw.length;

    const lfh = Buffer.alloc(30 + lfhNameBuf.length);
    lfh.writeUInt32LE(0x04034b50, 0); lfh.writeUInt16LE(20, 4); lfh.writeUInt16LE(flags, 6); lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(e.zeroLfhSizes ? 0 : crc, 14); lfh.writeUInt32LE(e.zeroLfhSizes ? 0 : comp.length, 18); lfh.writeUInt32LE(e.zeroLfhSizes ? 0 : uncomp, 22); lfh.writeUInt16LE(lfhNameBuf.length, 26);
    lfhNameBuf.copy(lfh, 30);
    locals.push(lfh, comp);
    let ddLen = 0;
    if (e.dataDescriptor) {
      const dd = Buffer.alloc(16);
      dd.writeUInt32LE(0x08074b50, 0); dd.writeUInt32LE(crc, 4); dd.writeUInt32LE(comp.length, 8); dd.writeUInt32LE(uncomp, 12);
      locals.push(dd); ddLen = 16;
    }

    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE((3 << 8) | 20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(cdFlags, 8); cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(comp.length, 20); cd.writeUInt32LE(uncomp, 24); cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(((e.unixMode ?? (e.name.endsWith("/") ? 0o040755 : 0o100644)) << 16) >>> 0, 38); cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);
    centrals.push(cd);
    offset += lfh.length + comp.length + ddLen;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  const count = opts.eocdCount ?? entries.length;
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(count, 8); eocd.writeUInt16LE(count, 10); eocd.writeUInt32LE(cdBuf.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cdBuf, eocd]);
}

/** Builds a STORE ZIP buffer with optional DEFLATE entries and raw Unix attributes. */
export function makeStoredZip(entries: { name: string; content: string | Buffer; extAttr?: number; method?: number; declaredSize?: number }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, "utf8");
    const raw = Buffer.isBuffer(e.content) ? e.content : Buffer.from(e.content, "utf8");
    const crc = crc32(raw);
    const method = e.method ?? 0;
    const data = method === 8 ? deflateRawSync(raw) : raw;
    const uncomp = e.declaredSize ?? raw.length;
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(uncomp, 22);
    local.writeUInt16LE(name.length, 26);
    name.copy(local, 30);
    locals.push(local, data);

    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(e.extAttr ? (3 << 8) | 20 : 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(uncomp, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(e.extAttr ?? 0, 38);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);
    centrals.push(central);
    offset += local.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

export async function runCli(args: string[], opts: { env?: NodeJS.ProcessEnv; cwd?: string } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, args, { encoding: "utf8", env: opts.env, cwd: opts.cwd });
    return { status: 0, stdout, stderr };
  } catch (err: any) {
    return { status: typeof err.code === "number" ? err.code : 1, stdout: String(err.stdout ?? ""), stderr: String(err.stderr ?? "") };
  }
}

/** Spawns Node with piped stdin/stdout/stderr for interactive CLI tests. */
export async function runNodeStdin(args: string[], input = "", cwd?: string, env?: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const proc = spawn(process.execPath, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  proc.stdout.setEncoding("utf8");
  proc.stderr.setEncoding("utf8");
  proc.stdout.on("data", (d: string) => { stdout += d; });
  proc.stderr.on("data", (d: string) => { stderr += d; });
  proc.stdin.end(input);
  const [status] = (await once(proc, "close")) as [number | null];
  return { status, stdout, stderr };
}
