import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { createKernel, type Step } from "#kernel";
import { findPacks } from "../cli/packs.ts";
import { loadPlugins } from "../cli/plugins.ts";
import { createProgram, loadWorld, save } from "../cli/program.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { storagePostgres, type PgClient, type PgPool, type PgQueryResult } from "../plugins/storage-postgres/index.ts";
import { claimHealthFile, parseListenHost, probeHealth, probeHostFor, resolveHealthTarget } from "../web/healthcheck.ts";
import { createWeb } from "../web/server.ts";
import { createPublicVisitors } from "../web/visitors.ts";
import { cleanup, closeHttp } from "./cleanup.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");

async function listen(server: ReturnType<typeof createWeb>): Promise<{ url: string; close: () => Promise<void> }> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => closeHttp(server),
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
  const clean = cleanup(t);
  const dir = await mkdtemp(join(tmpdir(), "covel-health-priv-"));
  clean.dir(dir);
  const program = await createProgram({ games: join(dir, "games.db"), models: join(dir, "models.json"), packs: join(dir, "packs") });
  clean.add(() => program.close());
  const server = createWeb({ ...program, password: "secret-password" });
  const { url, close } = await listen(server);
  clean.add(close);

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

  // Without a password, localhost/127.0.0.1/[::1] Host headers work on /start while non-local Host returns 403 (and /healthz still returns 200).
  const noPwServer = createWeb({ ...program });
  const noPw = await listen(noPwServer);
  clean.add(noPw.close);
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
  assert.equal((await rawGet("/start", "[::2]:3300")).status, 403);
  assert.equal((await rawGet("/start", "[::1]:3300")).status, 200);
  assert.equal((await rawGet("/start", "[::1]")).status, 200);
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
    body: JSON.stringify({ world: "mistport", language: "en" }),
  });
  assert.equal(created.status, 200);
  assert.equal(visitors.stats().visitors, 1);
});

test("web/serve.ts honors PORT env var, --host, --public, and exits cleanly on SIGTERM", async (t) => {
  const port = await freePort();
  const useStdinEof = process.platform === "win32";
  const proc = spawn(process.execPath, [resolve(REPO_ROOT, "web/serve.ts"), "--public", "--host", "127.0.0.1"], {
    cwd: REPO_ROOT,
    env: { ...process.env, PORT: String(port), ...(useStdinEof ? { COVEL_EXIT_ON_STDIN_EOF: "1" } : {}) },
    stdio: ["pipe", "pipe", "pipe"],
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
  if (useStdinEof) proc.stdin?.end();
  else proc.kill("SIGTERM");
  const [code] = await exited;
  assert.equal(code, 0, "graceful shutdown should exit cleanly with code 0");
});

test("Dockerfile and .dockerignore pin --public in ENTRYPOINT, use healthcheck.ts, and exclude nested runtime data in isolated BuildKit context", async (t) => {
  const dockerfile = await readFile(resolve(REPO_ROOT, "Dockerfile"), "utf8");
  const dockerignore = await readFile(resolve(REPO_ROOT, ".dockerignore"), "utf8");
  assert.match(dockerfile, /FROM node:26-slim/);
  assert.match(dockerfile, /pnpm install --frozen-lockfile --prod/);
  assert.match(dockerfile, /USER node/);
  assert.match(dockerfile, /HEALTHCHECK[\s\S]*web\/healthcheck\.ts/);
  assert.match(dockerfile, /ENTRYPOINT \["node", "web\/serve\.ts", "--public"\]/);
  assert.match(dockerfile, /CMD \["--trust-proxy"\]/);
  const lines = dockerignore.split(/\r?\n/);
  for (const excluded of [
    "progress", "tests", "desktop", "site", "**/media", "**/assets", "!plugins/assets", "!plugins/assets/**",
    "**/*.db", "**/*.db-*", "**/*.sqlite*", "**/*.jsonl", "**/*.summary.json", "**/*.log",
    "**/.env", "**/.env.*", "**/.covel-*", "**/models.json", "**/keys.json", "**/*.keys.json",
    "**/trusted.json", "**/sources.json", "**/installed.json", "**/network.json", "**/*.network.json", "**/network.keys.json", "**/*.network.keys.json",
  ]) {
    assert.ok(lines.includes(excluded), `.dockerignore must exclude/include ${excluded}`);
  }

  // Verify real BuildKit evaluation in an isolated scratch context when docker buildx is available.
  if (spawnSync("docker", ["buildx", "version"], { stdio: "ignore" }).status === 0) {
    const tmp = await mkdtemp(join(tmpdir(), "covel-dockerignore-"));
    t.after(() => rm(tmp, { recursive: true, force: true }));
    const ctx = join(tmp, "ctx");
    const out = join(tmp, "out");
    await mkdir(join(ctx, "web/assets"), { recursive: true });
    await mkdir(join(ctx, "web/media"), { recursive: true });
    await mkdir(join(ctx, "plugins/assets"), { recursive: true });
    await writeFile(join(ctx, ".dockerignore"), dockerignore);
    await writeFile(join(ctx, "Dockerfile.ctx"), "FROM scratch\nCOPY . /\n");
    await writeFile(join(ctx, "web/serve.ts"), "// ok\n");
    await writeFile(join(ctx, "web/custom.json.keys.json"), '{"secret":"no"}\n');
    await writeFile(join(ctx, "web/custom.json.network.json"), '{"url":"http://x"}\n');
    await writeFile(join(ctx, "web/custom.json.network.keys.json"), '{"pass":"no"}\n');
    await writeFile(join(ctx, "web/record.jsonl"), '{"call":1}\n');
    await writeFile(join(ctx, "web/record.jsonl.summary.json"), '{"calls":1}\n');
    await writeFile(join(ctx, "web/.covel-tmp-1234"), "tmp\n");
    await writeFile(join(ctx, "web/assets/user.png"), "png\n");
    await writeFile(join(ctx, "web/media/clip.mp3"), "mp3\n");
    await writeFile(join(ctx, "plugins/assets/index.ts"), "// keep source\n");
    await writeFile(join(ctx, "plugins/assets/leaked.keys.json"), '{"secret":"no"}\n');

    const res = spawnSync(
      "docker",
      ["buildx", "build", "--network=none", "-f", join(ctx, "Dockerfile.ctx"), "--output", `type=local,dest=${out}`, ctx],
      { encoding: "utf8" },
    );
    assert.equal(res.status, 0, `docker buildx context check failed: ${res.stderr}`);
    const walk = async (dir: string, prefix = ""): Promise<string[]> => {
      const entries = await readdir(dir, { withFileTypes: true });
      const found: string[] = [];
      for (const e of entries) {
        const rel = prefix ? `${prefix}/${e.name}` : e.name;
        found.push(e.isDirectory() ? `${rel}/` : rel);
        if (e.isDirectory()) found.push(...(await walk(join(dir, e.name), rel)));
      }
      return found;
    };
    const copied = await walk(out);
    assert.ok(copied.includes("web/serve.ts"), "runtime source web/serve.ts must be included");
    assert.ok(copied.includes("plugins/assets/index.ts"), "source plugin plugins/assets/index.ts must be preserved");
    for (const forbidden of [
      "web/custom.json.keys.json",
      "web/custom.json.network.json",
      "web/custom.json.network.keys.json",
      "web/record.jsonl",
      "web/record.jsonl.summary.json",
      "web/.covel-tmp-1234",
      "web/assets/",
      "web/assets/user.png",
      "web/media/",
      "web/media/clip.mp3",
      "plugins/assets/leaked.keys.json",
    ]) {
      assert.equal(copied.includes(forbidden), false, `BuildKit context must exclude ${forbidden}; got ${copied.join(", ")}`);
    }
  }
});

async function spawnServer(
  t: import("node:test").TestContext,
  args: string[],
  env: Record<string, string | undefined> = {},
): Promise<{ proc: ReturnType<typeof spawn>; url: string; stop: () => Promise<number | null> }> {
  const useStdinEof = process.platform === "win32";
  const merged: NodeJS.ProcessEnv = { ...process.env, ...(useStdinEof ? { COVEL_EXIT_ON_STDIN_EOF: "1" } : {}) };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete merged[k];
    else merged[k] = v;
  }
  const proc = spawn(process.execPath, [resolve(REPO_ROOT, "web/serve.ts"), ...args], {
    cwd: REPO_ROOT,
    env: merged,
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => { if (proc.exitCode === null) proc.kill("SIGKILL"); });
  let stdout = "";
  let stderr = "";
  const url = await new Promise<string>((res, rej) => {
    const timer = setTimeout(() => rej(new Error(`Server did not print URL\n${stderr}`)), 15_000);
    timer.unref();
    proc.stdout.setEncoding("utf8");
    proc.stderr.setEncoding("utf8");
    proc.stdout.on("data", (d: string) => {
      stdout += d;
      const hit = stdout.match(/http:\/\/[^\s]+/);
      if (hit) { clearTimeout(timer); res(hit[0]!); }
    });
    proc.stderr.on("data", (d: string) => { stderr += d; });
    proc.once("exit", (c) => { clearTimeout(timer); rej(new Error(`Exited early (${c}): ${stderr}`)); });
  });
  const stop = async () => {
    if (proc.exitCode !== null) return proc.exitCode;
    const exited = once(proc, "exit");
    if (useStdinEof) proc.stdin?.end();
    else proc.kill("SIGTERM");
    const [code] = await exited;
    return code as number | null;
  };
  return { proc, url, stop };
}

async function runHealthcheck(env: Record<string, string | undefined>): Promise<number | null> {
  const merged = { ...process.env };
  delete merged.COVEL_HEALTH_FILE;
  delete merged.COVEL_HOST;
  delete merged.PORT;
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete merged[k];
    else merged[k] = v;
  }
  const proc = spawn(process.execPath, [resolve(REPO_ROOT, "web/healthcheck.ts")], {
    cwd: REPO_ROOT,
    env: merged,
    stdio: "ignore",
  });
  const [code] = await once(proc, "exit");
  return code as number | null;
}

test("container ENTRYPOINT args (--public + --allow-model + --port) stay in public mode with zero disk saves and working healthcheck", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "covel-pub-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const port = await freePort();
  const healthFile = join(home, "health.json");
  // Simulate `docker run ... covel-v3 --allow-model https://api.openai.com/v1 --port <port>` where ENTRYPOINT pins `--public`.
  const srv = await spawnServer(
    t,
    ["--public", "--allow-model", "https://api.openai.com/v1", "--port", String(port)],
    { HOME: home, PORT: "3300", COVEL_HOST: "127.0.0.1", COVEL_HEALTH_FILE: healthFile },
  );
  assert.equal(srv.url, `http://localhost:${port}`);

  // Healthcheck succeeds using COVEL_HEALTH_FILE even though PORT env (3300) differs from --port override!
  assert.equal(await runHealthcheck({ PORT: "3300", COVEL_HOST: "127.0.0.1", COVEL_HEALTH_FILE: healthFile }), 0);
  // Healthcheck also succeeds via explicit PORT/COVEL_HOST without COVEL_HEALTH_FILE.
  assert.equal(await runHealthcheck({ PORT: String(port), COVEL_HOST: "127.0.0.1" }), 0);

  const health = await fetch(`http://127.0.0.1:${port}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, mode: "public" });

  const startRes = await fetch(`http://127.0.0.1:${port}/start`);
  assert.equal(startRes.status, 200);
  const start = (await startRes.json()) as { publicMode?: boolean; canEditModels?: boolean; publicModels?: { allowed: { url: string }[] } };
  assert.equal(start.publicMode, true);
  assert.equal(start.canEditModels, false);
  assert.ok(start.publicModels?.allowed.some((a) => a.url === "https://api.openai.com/v1"));

  // Creating a game in public mode must write zero files into HOME (no ~/.covel-v3 or games.db).
  const created = await fetch(`http://127.0.0.1:${port}/games`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ world: "mistport", language: "en" }),
  });
  assert.equal(created.status, 200);
  const homeEntries = (await readdir(home)).filter((n) => n !== "health.json");
  assert.deepEqual(homeEntries, [], "public mode must not create ~/.covel-v3 or SQLite files");

  assert.equal(await srv.stop(), 0);
  // After clean shutdown, health file is removed and healthcheck exits 1.
  assert.equal(await runHealthcheck({ PORT: "3300", COVEL_HOST: "127.0.0.1", COVEL_HEALTH_FILE: healthFile }), 1);
});

test("web/serve.ts prints actual port for --port 0, brackets IPv6 hosts, probes ::1 with healthcheck.ts, and rejects non-decimal ports", async (t) => {
  assert.equal(probeHostFor("0.0.0.0"), "127.0.0.1");
  assert.equal(probeHostFor("::"), "::1");
  assert.equal(probeHostFor("[::1]"), "::1");
  assert.deepEqual(resolveHealthTarget({ COVEL_HOST: "::", PORT: "3406" }), { host: "::1", port: 3406 });
  assert.equal(resolveHealthTarget({ COVEL_HOST: "127.0.0.1", PORT: "0x10" }), undefined);

  // --port 0 prints actual bound port (> 0), never :0.
  const ephem = await spawnServer(t, ["--public", "--host", "127.0.0.1", "--port", "0"], { PORT: undefined, COVEL_HEALTH_FILE: undefined });
  const m4 = ephem.url.match(/^http:\/\/localhost:(\d+)$/);
  assert.ok(m4 && Number(m4[1]) > 0, `expected actual port > 0, got ${ephem.url}`);
  assert.equal((await fetch(`http://127.0.0.1:${m4[1]}/healthz`)).status, 200);
  assert.equal(await ephem.stop(), 0);

  // IPv6 loopback prints bracketed URL and real web/healthcheck.ts exits 0 both with and without COVEL_HEALTH_FILE.
  const dir = await mkdtemp(join(tmpdir(), "covel-health-v6-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const healthFile6 = join(dir, "health6.json");
  const v6 = await spawnServer(t, ["--public", "--host", "::1", "--port", "0"], { PORT: undefined, COVEL_HEALTH_FILE: healthFile6 });
  const m6 = v6.url.match(/^http:\/\/\[::1\]:(\d+)$/);
  assert.ok(m6 && Number(m6[1]) > 0, `expected bracketed IPv6 URL, got ${v6.url}`);
  assert.equal(await runHealthcheck({ COVEL_HEALTH_FILE: healthFile6 }), 0);
  assert.equal(await runHealthcheck({ COVEL_HOST: "::1", PORT: m6[1]! }), 0);
  assert.equal(await v6.stop(), 0);

  // Non-decimal / out-of-range ports and blank/malformed hosts fail fast with non-zero exit.
  assert.equal(parseListenHost("[::1]"), "::1");
  for (const badHost of ["", "   ", "[]", "[ ]", "[::1", "::1]", "[[::1]]"]) {
    assert.throws(() => parseListenHost(badHost), `parseListenHost must reject ${JSON.stringify(badHost)}`);
    const proc = spawn(process.execPath, [resolve(REPO_ROOT, "web/serve.ts"), "--public", "--host", badHost], {
      cwd: REPO_ROOT,
      stdio: ["ignore", "ignore", "pipe"],
    });
    const [code] = await once(proc, "exit");
    assert.notEqual(code, 0, `invalid host ${JSON.stringify(badHost)} must be rejected`);
  }
  const blankEnvHost = spawn(process.execPath, [resolve(REPO_ROOT, "web/serve.ts"), "--public"], {
    cwd: REPO_ROOT,
    env: { ...process.env, COVEL_HOST: "   " },
    stdio: ["ignore", "ignore", "pipe"],
  });
  assert.notEqual((await once(blankEnvHost, "exit"))[0], 0, "whitespace-only COVEL_HOST must be rejected");

  for (const bad of ["0x10", "1e3", " 3300", "70000", "-1", "abc"]) {
    const proc = spawn(process.execPath, [resolve(REPO_ROOT, "web/serve.ts"), "--public", "--port", bad], {
      cwd: REPO_ROOT,
      stdio: ["ignore", "ignore", "pipe"],
    });
    const [code] = await once(proc, "exit");
    assert.notEqual(code, 0, `invalid port ${JSON.stringify(bad)} must be rejected`);
  }
});

test("COVEL_HEALTH_FILE preserves unrelated sentinels/symlinks, survives EADDRINUSE or duplicate instances, recovers stale dead-PID markers, and probe fails cleanly on truncated HTTP", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "covel-health-safe-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. Existing unrelated sentinel file and symlink to sentinel are never overwritten or deleted.
  const sentinel = join(dir, "sentinel.txt");
  const linkPath = join(dir, "link-health.json");
  await writeFile(sentinel, "do-not-overwrite-sentinel\n");
  await symlink(sentinel, linkPath);
  for (const targetFile of [sentinel, linkPath]) {
    const srv = await spawnServer(t, ["--public", "--host", "127.0.0.1", "--port", "0"], { PORT: undefined, COVEL_HEALTH_FILE: targetFile });
    assert.equal(await readFile(sentinel, "utf8"), "do-not-overwrite-sentinel\n");
    assert.equal(await runHealthcheck({ COVEL_HEALTH_FILE: targetFile }), 1);
    assert.equal(await srv.stop(), 0);
    assert.equal(await readFile(sentinel, "utf8"), "do-not-overwrite-sentinel\n");
  }

  // 2. Second instance hitting EADDRINUSE OR binding another port while Instance 1 is alive leaves Instance 1's probe intact.
  const sharedHealth = join(dir, "shared-health.json");
  const port1 = await freePort();
  const srv1 = await spawnServer(t, ["--public", "--host", "127.0.0.1", "--port", String(port1)], { PORT: undefined, COVEL_HEALTH_FILE: sharedHealth });
  assert.equal(await runHealthcheck({ COVEL_HEALTH_FILE: sharedHealth }), 0);

  // Duplicate instance on same port hits EADDRINUSE before touching sharedHealth.
  const dupSamePort = spawn(process.execPath, [resolve(REPO_ROOT, "web/serve.ts"), "--public", "--host", "127.0.0.1", "--port", String(port1)], {
    cwd: REPO_ROOT,
    env: { ...process.env, COVEL_HEALTH_FILE: sharedHealth },
    stdio: ["ignore", "ignore", "pipe"],
  });
  assert.notEqual((await once(dupSamePort, "exit"))[0], 0);
  assert.equal(await runHealthcheck({ COVEL_HEALTH_FILE: sharedHealth }), 0, "EADDRINUSE duplicate must leave live instance probe intact");

  // Second instance on another port refuses to overwrite live Instance 1's health file and leaves it intact on shutdown.
  const srv2 = await spawnServer(t, ["--public", "--host", "127.0.0.1", "--port", "0"], { PORT: undefined, COVEL_HEALTH_FILE: sharedHealth });
  assert.equal(await runHealthcheck({ COVEL_HEALTH_FILE: sharedHealth }), 0);
  assert.equal(await srv2.stop(), 0);
  assert.equal(await runHealthcheck({ COVEL_HEALTH_FILE: sharedHealth }), 0, "stopping non-owner instance must not unlink Instance 1's probe");

  // 3. After abnormal SIGKILL crash (stale marker with dead PID), probe fails immediately and restarted instance reclaims it cleanly.
  const killed = once(srv1.proc, "exit");
  srv1.proc.kill("SIGKILL");
  await killed;
  assert.equal(await runHealthcheck({ COVEL_HEALTH_FILE: sharedHealth }), 1, "stale dead-PID marker must report unhealthy");
  const srv3 = await spawnServer(t, ["--public", "--host", "127.0.0.1", "--port", "0"], { PORT: undefined, COVEL_HEALTH_FILE: sharedHealth });
  assert.equal(await runHealthcheck({ COVEL_HEALTH_FILE: sharedHealth }), 0, "restarted instance must cleanly reclaim stale dead-PID marker");
  assert.equal(await srv3.stop(), 0);

  // 4. Same-PID stale container-restart marker (e.g. PID 1 after SIGKILL) is reclaimed while live in-process claims are protected.
  const pid1File = join(dir, "pid1-health.json");
  await writeFile(pid1File, JSON.stringify({ marker: "covel-health", pid: process.pid, token: "stale-prior-container-token", host: "127.0.0.1", port: 3300 }) + "\n");
  const firstClaim = claimHealthFile(pid1File, "127.0.0.1", 3406);
  assert.ok(firstClaim, "stale same-PID marker not owned by this live process must be reclaimed");
  assert.equal(claimHealthFile(pid1File, "127.0.0.1", 3407), undefined, "active in-process claim must not be overwritten");
  assert.equal(resolveHealthTarget({ COVEL_HEALTH_FILE: pid1File })?.port, 3406);
  firstClaim!();
  assert.equal(resolveHealthTarget({ COVEL_HEALTH_FILE: pid1File }), undefined);
  const reclaimed = claimHealthFile(pid1File, "127.0.0.1", 3407);
  assert.ok(reclaimed, "released health file must be claimable again");
  reclaimed!();

  // 5. Truncated HTTP 200 response resolves false promptly and standalone web/healthcheck.ts exits 1 (not 13).
  const truncServer = createServer((socket) => {
    socket.once("data", () => {
      socket.write("HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n{", () => socket.destroy());
    });
  });
  truncServer.listen(0, "127.0.0.1");
  await once(truncServer, "listening");
  t.after(() => new Promise<void>((res) => truncServer.close(() => res())));
  const truncPort = (truncServer.address() as AddressInfo).port;

  const started = Date.now();
  assert.equal(await probeHealth({ host: "127.0.0.1", port: truncPort }, 2000), false);
  assert.ok(Date.now() - started < 1500, "truncated response must settle immediately without waiting for timeout");
  assert.equal(await runHealthcheck({ COVEL_HOST: "127.0.0.1", PORT: String(truncPort) }), 1, "standalone probe must exit 1 (not 13) on truncated HTTP");
});

test("graceful shutdown during multi-step PostgreSQL POST /restore completes one atomic BEGIN..COMMIT before pool.end()", async (t) => {
  const packs = findPacks();
  const { plugins, texts } = await loadPlugins(packs);

  // Build a real 2-step saved game in a throwaway memory kernel.
  const seedSteps: Step[] = [];
  const clean = cleanup(t);
  const seedDir = await mkdtemp(join(tmpdir(), "covel-pg-seed-"));
  clean.dir(seedDir);
  const seedProg = await createProgram({ games: join(seedDir, "seed.db"), models: join(seedDir, "models.json"), packs: join(seedDir, "packs") });
  clean.add(() => seedProg.close());
  const world = packs.worlds.get("mistport")!;
  const loaded = await loadWorld(world.folder, "en", [], packs);
  const seedGame = await seedProg.kernel.create({ id: "seed-pg", ...loaded.start });
  await seedGame.call("main@1/respond", { text: "Step one" }, "r1", 0);
  const exported = await save(seedProg.kernel, seedGame.id);
  assert.ok(exported.steps.length >= 2, "save must contain at least 2 steps");
  seedSteps.push(...exported.steps);

  // Mock PgPool that pauses inside the FIRST INSERT of POST /restore until released.
  const events: string[] = [];
  let insertCount = 0;
  let releaseFirstInsert!: () => void;
  const firstInsertGate = new Promise<void>((res) => { releaseFirstInsert = res; });
  let enteredFirstInsert!: () => void;
  const firstInsertEntered = new Promise<void>((res) => { enteredFirstInsert = res; });
  let poolEnded = false;
  const stored = new Map<string, Step[]>();

  const runSql = (sql: string, values: unknown[], pending: Map<string, Step[]>): PgQueryResult => {
    const trimmed = sql.trim();
    if (trimmed.startsWith("INSERT INTO steps")) {
      const [game, seq, , stepJson] = values as [string, number, string, string];
      const list = pending.get(game) ?? [];
      if (seq !== list.length) return { rows: [], rowCount: 0 };
      list.push(JSON.parse(stepJson) as Step);
      pending.set(game, list);
      return { rows: [], rowCount: 1 };
    }
    if (trimmed.startsWith("SELECT step FROM steps")) {
      const [game] = values as [string];
      return { rows: (pending.get(game) ?? []).map((s) => ({ step: s })), rowCount: (pending.get(game) ?? []).length };
    }
    if (trimmed.startsWith("SELECT latest.game")) return { rows: [], rowCount: 0 };
    return { rows: [], rowCount: 0 };
  };

  const pool: PgPool = {
    async query(sql, values = []) { return runSql(sql, values, stored); },
    async connect() {
      let draft = new Map<string, Step[]>();
      const client: PgClient = {
        async query(sql, values = []) {
          const trimmed = sql.trim();
          if (trimmed === "BEGIN") {
            events.push("BEGIN");
            draft = new Map([...stored.entries()].map(([k, v]) => [k, [...v]]));
            return { rows: [], rowCount: 0 };
          }
          if (trimmed === "COMMIT") {
            events.push("COMMIT");
            stored.clear();
            for (const [k, v] of draft) stored.set(k, v);
            return { rows: [], rowCount: 0 };
          }
          if (trimmed === "ROLLBACK") {
            events.push("ROLLBACK");
            return { rows: [], rowCount: 0 };
          }
          if (trimmed.startsWith("INSERT INTO steps")) {
            insertCount += 1;
            events.push(`INSERT:${insertCount}`);
            if (insertCount === 1) {
              enteredFirstInsert();
              await firstInsertGate;
            }
          }
          return runSql(trimmed, values, draft);
        },
        release() {},
      };
      return client;
    },
    async end() {
      poolEnded = true;
      events.push("POOL_END");
    },
  };

  const pgStore = storagePostgres("postgres://u:p@localhost/covel", { pool });
  const kernel = createKernel({ texts, plugins: [pgStore, modelDemo(), ...plugins] });
  const server = createWeb({ kernel, packs, hasModel: false, models: {} });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  // Start POST /restore (pauses inside 1st INSERT).
  const restorePromise = fetch(`${baseUrl}/restore`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(exported),
  });
  await firstInsertEntered;

  // Trigger graceful shutdown just like web/serve.ts (`server.close(() => store.close())`).
  let closeDone!: () => void;
  const closed = new Promise<void>((res) => { closeDone = res; });
  server.close(() => { void pgStore.close().finally(closeDone); });

  // Give the event loop a tick: pool.end() MUST wait until the in-flight HTTP /restore completes!
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(poolEnded, false, "pool.end() must not run while multi-step POST /restore is still in flight");

  releaseFirstInsert();
  const res = await restorePromise;
  assert.equal(res.status, 200);
  const { id } = (await res.json()) as { id: string };
  await closed;

  assert.equal(poolEnded, true);
  assert.equal(stored.get(id)?.length, seedSteps.length, "all steps must be committed atomically");
  assert.equal(events.includes("ROLLBACK"), false, "no rollback should occur");
  const restoreInserts = events.filter((e) => e.startsWith("INSERT:"));
  assert.equal(restoreInserts.length, seedSteps.length);
  const commitIdx = events.lastIndexOf("COMMIT");
  const poolEndIdx = events.indexOf("POOL_END");
  assert.ok(commitIdx > events.indexOf(`INSERT:${seedSteps.length}`), "COMMIT must follow all INSERTs in the transaction");
  assert.ok(poolEndIdx > commitIdx, "pool.end() must run strictly after COMMIT");
});
