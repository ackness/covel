import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { createKernel, type Step } from "#kernel";
import { findPacks } from "../cli/packs.ts";
import { loadPlugins } from "../cli/plugins.ts";
import { createProgram, loadWorld, save } from "../cli/program.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { storagePostgres, type PgClient, type PgPool, type PgQueryResult } from "../plugins/storage-postgres/index.ts";
import { claimHealthFile, parseListenHost, probeHealth, probeHostFor, resolveHealthTarget } from "../web/healthcheck.ts";
import { createWeb } from "../web/server.ts";
import { createPublicVisitors } from "../web/visitors.ts";
import { cleanup } from "./cleanup.ts";
import { rawHttp, startWeb, tempDir } from "./http-harness.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");

// Only the two tests that verify a specific nonzero port need a probe before spawning.
async function onFreePort(start: (port: number) => ReturnType<typeof spawnServer>) {
  for (let attempt = 1; ; attempt++) {
    const probe = createServer().listen(0, "127.0.0.1");
    await once(probe, "listening");
    const { port } = probe.address() as AddressInfo;
    await new Promise<void>((res, rej) => probe.close((err) => (err ? rej(err) : res())));
    try {
      return { port, server: await start(port) };
    } catch (error) {
      // Another process may have bound the port between close and listen.
      if (attempt === 3 || !(error instanceof Error && error.message.includes("EADDRINUSE"))) throw error;
    }
  }
}

async function spawnServer(t: TestContext, args: string[], env: Record<string, string | undefined> = {}) {
  const useStdinEof = process.platform === "win32";
  const merged: NodeJS.ProcessEnv = { ...process.env, ...(useStdinEof ? { COVEL_EXIT_ON_STDIN_EOF: "1" } : {}) };
  for (const [k, v] of Object.entries(env)) { if (v === undefined) delete merged[k]; else merged[k] = v; }
  const proc = spawn(process.execPath, [resolve(REPO_ROOT, "web/serve.ts"), ...args], { cwd: REPO_ROOT, env: merged, stdio: ["pipe", "pipe", "pipe"] });
  cleanup(t).add(async () => {
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    const exited = once(proc, "exit");
    proc.kill("SIGKILL");
    await exited;
  });
  let stdout = "";
  let stderr = "";
  const url = await new Promise<string>((res, rej) => {
    const timer = setTimeout(() => rej(new Error(`Server did not print URL\n${stderr}`)), 15_000);
    timer.unref();
    proc.stdout.setEncoding("utf8");
    proc.stderr.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      const hit = stdout.match(/^(http:\/\/\S+)\r?\n/m);
      if (!hit) return;
      clearTimeout(timer);
      res(hit[1]!);
    });
    proc.stderr.on("data", (d: string) => { stderr += d; });
    proc.once("exit", (c) => { clearTimeout(timer); rej(new Error(`Exited early (${c}): ${stderr}`)); });
  });
  const stop = async () => {
    if (proc.exitCode !== null) return proc.exitCode;
    const exited = once(proc, "exit");
    if (useStdinEof) proc.stdin?.end(); else proc.kill("SIGTERM");
    return (await exited)[0] as number | null;
  };
  return { proc, url, stop };
}

async function runHealthcheck(env: Record<string, string | undefined>): Promise<number | null> {
  const merged = { ...process.env };
  delete merged.COVEL_HEALTH_FILE;
  delete merged.COVEL_HOST;
  delete merged.PORT;
  for (const [k, v] of Object.entries(env)) { if (v === undefined) delete merged[k]; else merged[k] = v; }
  const proc = spawn(process.execPath, [resolve(REPO_ROOT, "web/healthcheck.ts")], { cwd: REPO_ROOT, env: merged, stdio: "ignore" });
  return (await once(proc, "exit"))[0] as number | null;
}

async function spawnExitStatus(args: string[], env?: Record<string, string | undefined>): Promise<number | null> {
  const merged = env ? { ...process.env } : process.env;
  if (env) for (const [k, v] of Object.entries(env)) { if (v === undefined) delete merged[k]; else merged[k] = v; }
  const proc = spawn(process.execPath, [resolve(REPO_ROOT, "web/serve.ts"), ...args], { cwd: REPO_ROOT, env: merged, stdio: "ignore" });
  return (await once(proc, "exit"))[0] as number | null;
}

// Measure the probe before this file starts its concurrent child processes.
test("truncated HTTP 200 settles promptly as false and healthcheck exits 1", async (t) => {
  const truncServer = createServer((socket) => {
    socket.once("data", () => { socket.write("HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n{", () => socket.destroy()); });
  }).listen(0, "127.0.0.1");
  await once(truncServer, "listening");
  t.after(() => new Promise<void>((res) => truncServer.close(() => res())));
  const truncPort = (truncServer.address() as AddressInfo).port;
  const started = Date.now();
  assert.equal(await probeHealth({ host: "127.0.0.1", port: truncPort }, 2000), false);
  assert.ok(Date.now() - started < 1500);
  assert.equal(await runHealthcheck({ COVEL_HOST: "127.0.0.1", PORT: String(truncPort) }), 1);
});

describe("health", { concurrency: true }, () => {
test("/healthz works without auth/host/rate-limit cost in private and public modes while protecting other routes", async (t) => {
  const clean = cleanup(t);
  const dir = await tempDir(clean, "covel-health-priv-");
  const program = await createProgram({ games: join(dir, "games.db"), models: join(dir, "models.json"), packs: join(dir, "packs") });
  clean.add(() => program.close());
  const locked = await startWeb(clean, { ...program, password: "secret-password" });

  const res = await fetch(`${locked.base}/healthz`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /^application\/json/);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(res.headers.get("set-cookie"), null);
  assert.deepEqual(await res.json(), { ok: true, mode: "private" });
  const head = await fetch(`${locked.base}/healthz`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  assert.equal((await fetch(`${locked.base}/healthz`, { method: "POST" })).status, 401);
  assert.equal((await fetch(`${locked.base}/start`)).status, 401);

  const noPw = await startWeb(clean, { ...program });
  const extHealth = await rawHttp(noPw.port, { method: "GET", path: "/healthz", headers: { host: "probe.example.com" } });
  assert.equal(extHealth.status, 200);
  assert.deepEqual(JSON.parse(extHealth.body), { ok: true, mode: "private" });
  assert.equal((await rawHttp(noPw.port, { method: "GET", path: "/start", headers: { host: "probe.example.com" } })).status, 403);
  assert.equal((await rawHttp(noPw.port, { method: "GET", path: "/start", headers: { host: "[::2]:3300" } })).status, 403);
  assert.equal((await rawHttp(noPw.port, { method: "GET", path: "/start", headers: { host: "[::1]:3300" } })).status, 200);
  assert.equal((await rawHttp(noPw.port, { method: "GET", path: "/start", headers: { host: "[::1]" } })).status, 200);

  // Public mode: repeated probes allocate 0 sessions, set 0 cookies, and spend 0 rate-limit quota.
  const visitors = await createPublicVisitors({ maxVisitors: 1, ipRateLimit: 2, visitorRateLimit: 2 });
  clean.add(() => visitors.disposeAll());
  const pub = await startWeb(clean, { public: visitors });
  for (let i = 0; i < 5; i++) {
    const r = await fetch(`${pub.base}/healthz`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("set-cookie"), null);
    assert.deepEqual(await r.json(), { ok: true, mode: "public" });
  }
  const pHead = await fetch(`${pub.base}/healthz`, { method: "HEAD" });
  assert.equal(pHead.status, 200);
  assert.equal(pHead.headers.get("set-cookie"), null);
  assert.equal(visitors.stats().visitors, 0);
  assert.equal((await fetch(`${pub.base}/games`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ world: "mistport", language: "en" }) })).status, 200);
  assert.equal(visitors.stats().visitors, 1);
});

test("Dockerfile and .dockerignore pin --public in ENTRYPOINT and exclude runtime data in isolated BuildKit context", async (t) => {
  const dockerfile = await readFile(resolve(REPO_ROOT, "Dockerfile"), "utf8");
  const dockerignore = await readFile(resolve(REPO_ROOT, ".dockerignore"), "utf8");
  for (const re of [/FROM node:26-slim/, /pnpm install --frozen-lockfile --prod/, /USER node/, /HEALTHCHECK[\s\S]*web\/healthcheck\.ts/, /ENTRYPOINT \["node", "web\/serve\.ts", "--public"\]/, /CMD \["--trust-proxy"\]/])
    assert.match(dockerfile, re);
  const lines = dockerignore.split(/\r?\n/);
  for (const entry of [
    "progress", "tests", "desktop", "site", "**/media", "**/assets", "!plugins/assets", "!plugins/assets/**",
    "**/*.db", "**/*.db-*", "**/*.sqlite*", "**/*.jsonl", "**/*.summary.json", "**/*.log",
    "**/.env", "**/.env.*", "**/.covel-*", "**/models.json", "**/keys.json", "**/*.keys.json",
    "**/trusted.json", "**/sources.json", "**/installed.json", "**/network.json", "**/*.network.json", "**/network.keys.json", "**/*.network.keys.json",
  ]) assert.ok(lines.includes(entry), entry);

  const run = promisify(execFile);
  if (await run("docker", ["buildx", "version"]).then(() => true, () => false)) {
    const tmp = await tempDir(t, "covel-dockerignore-");
    const ctx = join(tmp, "ctx");
    const out = join(tmp, "out");
    for (const d of ["web/assets", "web/media", "plugins/assets"]) await mkdir(join(ctx, d), { recursive: true });
    await writeFile(join(ctx, ".dockerignore"), dockerignore);
    await writeFile(join(ctx, "Dockerfile.ctx"), "FROM scratch\nCOPY . /\n");
    for (const [f, c] of [
      ["web/serve.ts", "// ok\n"], ["web/custom.json.keys.json", "{}\n"], ["web/custom.json.network.json", "{}\n"],
      ["web/custom.json.network.keys.json", "{}\n"], ["web/record.jsonl", "{}\n"], ["web/record.jsonl.summary.json", "{}\n"],
      ["web/.covel-tmp-1234", "tmp\n"], ["web/assets/user.png", "png\n"], ["web/media/clip.mp3", "mp3\n"],
      ["plugins/assets/index.ts", "// keep\n"], ["plugins/assets/leaked.keys.json", "{}\n"],
    ] as const) await writeFile(join(ctx, f), c);
    await run("docker", ["buildx", "build", "--network=none", "-f", join(ctx, "Dockerfile.ctx"), "--output", `type=local,dest=${out}`, ctx]);
    const walk = async (dir: string, prefix = ""): Promise<string[]> => {
      const found: string[] = [];
      for (const e of await readdir(dir, { withFileTypes: true })) {
        const rel = prefix ? `${prefix}/${e.name}` : e.name;
        found.push(e.isDirectory() ? `${rel}/` : rel);
        if (e.isDirectory()) found.push(...(await walk(join(dir, e.name), rel)));
      }
      return found;
    };
    const copied = await walk(out);
    assert.ok(copied.includes("web/serve.ts") && copied.includes("plugins/assets/index.ts"));
    for (const forbidden of [
      "web/custom.json.keys.json", "web/custom.json.network.json", "web/custom.json.network.keys.json",
      "web/record.jsonl", "web/record.jsonl.summary.json", "web/.covel-tmp-1234",
      "web/assets/", "web/assets/user.png", "web/media/", "web/media/clip.mp3", "plugins/assets/leaked.keys.json",
    ]) assert.equal(copied.includes(forbidden), false, forbidden);
  }
});

test("web/serve.ts honors PORT and --host and shuts down cleanly", async (t) => {
  assert.equal(probeHostFor("0.0.0.0"), "127.0.0.1");
  assert.equal(probeHostFor("::"), "::1");
  assert.equal(probeHostFor("[::1]"), "::1");
  assert.equal(parseListenHost("[::1]"), "::1");
  assert.deepEqual(resolveHealthTarget({ COVEL_HOST: "::", PORT: "3406" }), { host: "::1", port: 3406 });
  assert.equal(resolveHealthTarget({ COVEL_HOST: "127.0.0.1", PORT: "0x10" }), undefined);

  const { port: envPort, server: envSrv } = await onFreePort((port) =>
    spawnServer(t, ["--public", "--host", "127.0.0.1"], { PORT: String(port), COVEL_HEALTH_FILE: undefined }));
  assert.equal(envSrv.url, `http://localhost:${envPort}`);
  assert.deepEqual(await (await fetch(`http://127.0.0.1:${envPort}/healthz`)).json(), { ok: true, mode: "public" });
  assert.equal(await envSrv.stop(), 0);
});

test("public ENTRYPOINT honors --port over PORT and COVEL_HEALTH_FILE without disk saves", async (t) => {
  const home = await tempDir(t, "covel-pub-home-");
  const healthFile = join(home, "health.json");
  const { port, server: srv } = await onFreePort((port) =>
    spawnServer(t, ["--public", "--allow-model", "https://api.openai.com/v1", "--port", String(port)], {
      HOME: home, PORT: "3300", COVEL_HOST: "127.0.0.1", COVEL_HEALTH_FILE: healthFile,
    }));
  assert.equal(srv.url, `http://localhost:${port}`);
  assert.equal(await runHealthcheck({ PORT: "3300", COVEL_HOST: "127.0.0.1", COVEL_HEALTH_FILE: healthFile }), 0);
  assert.equal(await runHealthcheck({ PORT: String(port), COVEL_HOST: "127.0.0.1" }), 0);
  const start = (await (await fetch(`http://127.0.0.1:${port}/start`)).json()) as { publicMode?: boolean; canEditModels?: boolean; publicModels?: { allowed: { url: string }[] } };
  assert.ok(start.publicMode && !start.canEditModels && start.publicModels?.allowed.some((a) => a.url === "https://api.openai.com/v1"));
  assert.equal((await fetch(`http://127.0.0.1:${port}/games`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ world: "mistport", language: "en" }) })).status, 200);
  assert.deepEqual((await readdir(home)).filter((n) => n !== "health.json"), []);
  assert.equal(await srv.stop(), 0);
  assert.equal(await runHealthcheck({ PORT: "3300", COVEL_HOST: "127.0.0.1", COVEL_HEALTH_FILE: healthFile }), 1);
});

test("--port 0 prints the actual bound IPv4 port", async (t) => {
  const ephem = await spawnServer(t, ["--public", "--host", "127.0.0.1", "--port", "0"], { PORT: undefined, COVEL_HEALTH_FILE: undefined });
  const m4 = ephem.url.match(/^http:\/\/localhost:(\d+)$/);
  assert.ok(m4 && Number(m4[1]) > 0);
  assert.equal((await fetch(`http://127.0.0.1:${m4[1]}/healthz`)).status, 200);
  assert.equal(await ephem.stop(), 0);
});

test("IPv6 prints a bracketed URL and probes cleanly", async (t) => {
  const home = await tempDir(t, "covel-health-ipv6-");
  const healthFile6 = join(home, "health6.json");
  const v6 = await spawnServer(t, ["--public", "--host", "::1", "--port", "0"], { PORT: undefined, COVEL_HEALTH_FILE: healthFile6 });
  const m6 = v6.url.match(/^http:\/\/\[::1\]:(\d+)$/);
  assert.ok(m6 && Number(m6[1]) > 0);
  assert.equal(await runHealthcheck({ COVEL_HEALTH_FILE: healthFile6 }), 0);
  assert.equal(await runHealthcheck({ COVEL_HOST: "::1", PORT: m6[1]! }), 0);
  assert.equal(await v6.stop(), 0);
});

// Bound the burst of Node processes while the other server tests start.
describe("web/serve.ts rejects invalid listen options", { concurrency: 4 }, () => {
  for (const host of ["", "   ", "[]", "[ ]", "[::1", "::1]", "[[::1]]"]) test(`--host ${JSON.stringify(host)}`, async () => {
    assert.throws(() => parseListenHost(host), host);
    assert.notEqual(await spawnExitStatus(["--public", "--host", host]), 0);
  });
  test("blank COVEL_HOST", async () => {
    assert.notEqual(await spawnExitStatus(["--public"], { COVEL_HOST: "   " }), 0);
  });
  for (const port of ["0x10", "1e3", " 3300", "70000", "-1", "abc"]) test(`--port ${JSON.stringify(port)}`, async () => {
    assert.notEqual(await spawnExitStatus(["--public", "--port", port]), 0);
  });
});

test("COVEL_HEALTH_FILE protects sentinels and symlinks", async (t) => {
  const dir = await tempDir(t, "covel-health-safe-");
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
});

test("COVEL_HEALTH_FILE protects live owners and recovers after SIGKILL", async (t) => {
  const dir = await tempDir(t, "covel-health-owner-");
  const sharedHealth = join(dir, "shared-health.json");
  const srv1 = await spawnServer(t, ["--public", "--host", "127.0.0.1", "--port", "0"], { PORT: undefined, COVEL_HEALTH_FILE: sharedHealth });
  const port1 = new URL(srv1.url).port;
  assert.equal(await runHealthcheck({ COVEL_HEALTH_FILE: sharedHealth }), 0);
  assert.notEqual(await spawnExitStatus(["--public", "--host", "127.0.0.1", "--port", port1], { COVEL_HEALTH_FILE: sharedHealth }), 0);
  assert.equal(await runHealthcheck({ COVEL_HEALTH_FILE: sharedHealth }), 0);

  const srv2 = await spawnServer(t, ["--public", "--host", "127.0.0.1", "--port", "0"], { PORT: undefined, COVEL_HEALTH_FILE: sharedHealth });
  assert.equal(await srv2.stop(), 0);
  assert.equal(await runHealthcheck({ COVEL_HEALTH_FILE: sharedHealth }), 0);

  const killed = once(srv1.proc, "exit");
  srv1.proc.kill("SIGKILL");
  await killed;
  assert.equal(await runHealthcheck({ COVEL_HEALTH_FILE: sharedHealth }), 1);
  const srv3 = await spawnServer(t, ["--public", "--host", "127.0.0.1", "--port", "0"], { PORT: undefined, COVEL_HEALTH_FILE: sharedHealth });
  assert.equal(await runHealthcheck({ COVEL_HEALTH_FILE: sharedHealth }), 0);
  assert.equal(await srv3.stop(), 0);
});

test("same-PID stale markers are reclaimed while active in-process claims stay protected", async (t) => {
  const dir = await tempDir(t, "covel-health-pid-");
  const pid1File = join(dir, "pid1-health.json");
  await writeFile(pid1File, JSON.stringify({ marker: "covel-health", pid: process.pid, token: "stale-prior-container-token", host: "127.0.0.1", port: 3300 }) + "\n");
  const firstClaim = claimHealthFile(pid1File, "127.0.0.1", 3406);
  assert.ok(firstClaim);
  assert.equal(claimHealthFile(pid1File, "127.0.0.1", 3407), undefined);
  assert.equal(resolveHealthTarget({ COVEL_HEALTH_FILE: pid1File })?.port, 3406);
  firstClaim!();
  assert.equal(resolveHealthTarget({ COVEL_HEALTH_FILE: pid1File }), undefined);
  const reclaimed = claimHealthFile(pid1File, "127.0.0.1", 3407);
  assert.ok(reclaimed);
  reclaimed!();
});

test("graceful shutdown during multi-step PostgreSQL POST /restore completes atomic BEGIN..COMMIT before pool.end()", async (t) => {
  const packs = findPacks();
  const { plugins, texts } = await loadPlugins(packs);
  const clean = cleanup(t);
  const seedDir = await tempDir(clean, "covel-pg-seed-");
  const seedProg = await createProgram({ games: join(seedDir, "seed.db"), models: join(seedDir, "models.json"), packs: join(seedDir, "packs") });
  clean.add(() => seedProg.close());
  const loaded = await loadWorld(packs.worlds.get("mistport")!.folder, "en", [], packs);
  const seedGame = await seedProg.kernel.create({ id: "seed-pg", ...loaded.start });
  await seedGame.call("main@1/respond", { text: "Step one" }, "r1", 0);
  const exported = await save(seedProg.kernel, seedGame.id);
  assert.ok(exported.steps.length >= 2);

  const events: string[] = [];
  let insertCount = 0;
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((res) => { releaseFirst = res; });
  let enteredFirst!: () => void;
  const firstEntered = new Promise<void>((res) => { enteredFirst = res; });
  let poolEnded = false;
  const stored = new Map<string, Step[]>();
  const runSql = (sql: string, values: unknown[], target: Map<string, Step[]>): PgQueryResult => {
    const trimmed = sql.trim();
    if (trimmed.startsWith("INSERT INTO steps")) {
      const [game, seq, , stepJson] = values as [string, number, string, string];
      const list = target.get(game) ?? [];
      if (seq !== list.length) return { rows: [], rowCount: 0 };
      list.push(JSON.parse(stepJson) as Step);
      target.set(game, list);
      return { rows: [], rowCount: 1 };
    }
    if (trimmed.startsWith("SELECT step FROM steps")) {
      const rows = (target.get(values[0] as string) ?? []).map((s) => ({ step: s }));
      return { rows, rowCount: rows.length };
    }
    return { rows: [], rowCount: 0 };
  };
  const pool: PgPool = {
    async query(sql, values = []) { return runSql(sql, values, stored); },
    async connect() {
      let draft = new Map<string, Step[]>();
      const client: PgClient = {
        async query(sql, values = []) {
          const trimmed = sql.trim();
          if (trimmed === "BEGIN") { events.push("BEGIN"); draft = new Map([...stored.entries()].map(([k, v]) => [k, [...v]])); return { rows: [], rowCount: 0 }; }
          if (trimmed === "COMMIT") { events.push("COMMIT"); stored.clear(); for (const [k, v] of draft) stored.set(k, v); return { rows: [], rowCount: 0 }; }
          if (trimmed === "ROLLBACK") { events.push("ROLLBACK"); return { rows: [], rowCount: 0 }; }
          if (trimmed.startsWith("INSERT INTO steps")) {
            events.push(`INSERT:${++insertCount}`);
            if (insertCount === 1) { enteredFirst(); await firstGate; }
          }
          return runSql(trimmed, values, draft);
        },
        release() {},
      };
      return client;
    },
    async end() { poolEnded = true; events.push("POOL_END"); },
  };

  const pgStore = storagePostgres("postgres://u:p@localhost/covel", { pool });
  const server = createWeb({ kernel: createKernel({ texts, plugins: [pgStore, modelDemo(), ...plugins] }), packs, hasModel: false, models: {} }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const restorePromise = fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/restore`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(exported),
  });
  await firstEntered;

  let closeDone!: () => void;
  const closed = new Promise<void>((res) => { closeDone = res; });
  server.close(() => { void pgStore.close().finally(closeDone); });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(poolEnded, false);

  releaseFirst();
  const res = await restorePromise;
  assert.equal(res.status, 200);
  const { id } = (await res.json()) as { id: string };
  await closed;

  assert.equal(poolEnded, true);
  assert.equal(stored.get(id)?.length, exported.steps.length);
  assert.equal(events.includes("ROLLBACK"), false);
  assert.equal(events.filter((e) => e.startsWith("INSERT:")).length, exported.steps.length);
  const commitIdx = events.lastIndexOf("COMMIT");
  assert.ok(commitIdx > events.indexOf(`INSERT:${exported.steps.length}`) && events.indexOf("POOL_END") > commitIdx);
});
});
