import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { createProgram } from "../cli/program.ts";
import { createWeb } from "../web/server.ts";
import { createPublicVisitors } from "../web/visitors.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");

async function listen(server: ReturnType<typeof createWeb>): Promise<{ url: string; close: () => Promise<void> }> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((res, rej) => server.close((err) => (err ? rej(err) : res()))),
  };
}

async function freePort(): Promise<number> {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((res, rej) => probe.close((err) => (err ? rej(err) : res())));
  return port;
}

test("GET and HEAD /healthz succeed without auth or host checks in private mode while keeping other routes protected", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "covel-health-priv-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const program = await createProgram({ games: join(dir, "games.db"), models: join(dir, "models.json"), packs: join(dir, "packs") });
  t.after(() => program.close());
  const server = createWeb({ ...program, password: "secret-password" });
  const { url, close } = await listen(server);
  t.after(close);

  // Unauthenticated GET /healthz returns 200 with minimal safe payload (zero secrets or paths).
  const res = await fetch(`${url}/healthz`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /^application\/json/);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(res.headers.get("set-cookie"), null);
  assert.deepEqual(await res.json(), { ok: true, mode: "private" });

  // HEAD /healthz also returns 200 with empty body.
  const head = await fetch(`${url}/healthz`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");

  // POST /healthz and GET /start remain protected by Basic Auth (401).
  assert.equal((await fetch(`${url}/healthz`, { method: "POST" })).status, 401);
  assert.equal((await fetch(`${url}/start`)).status, 401);

  // Without a password, non-localhost Host header still works on /healthz (200) while /start returns 403.
  const noPwServer = createWeb({ ...program });
  const noPw = await listen(noPwServer);
  t.after(noPw.close);
  const rawGet = (path: string, host: string) =>
    new Promise<{ status: number; body: string }>((res, rej) => {
      const { port } = new URL(noPw.url);
      const req = httpRequest({ hostname: "127.0.0.1", port, path, method: "GET", headers: { host } }, (r) => {
        let body = "";
        r.setEncoding("utf8");
        r.on("data", (c) => { body += c; });
        r.on("end", () => res({ status: r.statusCode ?? 0, body }));
      });
      req.on("error", rej);
      req.end();
    });
  const extHealth = await rawGet("/healthz", "probe.example.com");
  assert.equal(extHealth.status, 200);
  assert.deepEqual(JSON.parse(extHealth.body), { ok: true, mode: "private" });
  assert.equal((await rawGet("/start", "probe.example.com")).status, 403);
});

test("public mode /healthz allocates no visitor session, sets no cookie, and consumes no rate-limit quota", async (t) => {
  const visitors = await createPublicVisitors({ maxVisitors: 1, ipRateLimit: 2, visitorRateLimit: 2 });
  const server = createWeb({ public: visitors });
  const { url, close } = await listen(server);
  t.after(close);

  // Repeated health probes never set cookies, allocate sessions, or exhaust IP rate limits.
  for (let i = 0; i < 5; i++) {
    const res = await fetch(`${url}/healthz`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("set-cookie"), null);
    assert.deepEqual(await res.json(), { ok: true, mode: "public" });
  }
  const head = await fetch(`${url}/healthz`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("set-cookie"), null);
  assert.equal(visitors.stats().visitors, 0);

  // Real visitor can still start a game immediately after repeated health checks.
  const created = await fetch(`${url}/games`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ world: "mist-harbour", language: "en" }),
  });
  assert.equal(created.status, 200);
  assert.equal(visitors.stats().visitors, 1);
});

test("web/serve.ts honors PORT env var, --host, --public, and exits cleanly on SIGTERM", async (t) => {
  const port = await freePort();
  const proc = spawn(process.execPath, [resolve(REPO_ROOT, "web/serve.ts"), "--public", "--host", "127.0.0.1"], {
    cwd: REPO_ROOT,
    env: { ...process.env, PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => { if (proc.exitCode === null) proc.kill("SIGKILL"); });

  let stdout = "";
  let stderr = "";
  await new Promise<void>((res, rej) => {
    const timer = setTimeout(() => rej(new Error(`Server did not start on ${port}\n${stderr}`)), 15_000);
    timer.unref();
    proc.stdout.setEncoding("utf8");
    proc.stderr.setEncoding("utf8");
    proc.stdout.on("data", (d: string) => {
      stdout += d;
      if (stdout.includes(`http://localhost:${port}`)) { clearTimeout(timer); res(); }
    });
    proc.stderr.on("data", (d: string) => { stderr += d; });
    proc.once("exit", (c) => { clearTimeout(timer); rej(new Error(`Exited early (${c}): ${stderr}`)); });
  });

  const health = await fetch(`http://127.0.0.1:${port}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, mode: "public" });

  const exited = once(proc, "exit");
  proc.kill("SIGTERM");
  const [code] = await exited;
  assert.equal(code, 0, "SIGTERM should shut down cleanly with exit code 0");
});

test("Dockerfile and .dockerignore enforce non-root Node 26 runtime, /healthz probe, and clean build context", async () => {
  const dockerfile = await readFile(resolve(REPO_ROOT, "Dockerfile"), "utf8");
  const dockerignore = await readFile(resolve(REPO_ROOT, ".dockerignore"), "utf8");
  assert.match(dockerfile, /FROM node:26-slim/);
  assert.match(dockerfile, /pnpm install --frozen-lockfile --prod/);
  assert.match(dockerfile, /USER node/);
  assert.match(dockerfile, /HEALTHCHECK[\s\S]*\/healthz/);
  assert.match(dockerfile, /--public/);
  for (const excluded of ["progress", "tests", "desktop", "site", "*.db", ".env"]) {
    assert.ok(dockerignore.split(/\r?\n/).includes(excluded), `.dockerignore must exclude ${excluded}`);
  }
});
