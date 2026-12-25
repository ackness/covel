import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { join, resolve } from "node:path";

export type StartServerOptions = {
  serverRoot: string;
  dataDir: string;
  execPath?: string;
  env?: NodeJS.ProcessEnv;
  port?: number;
};

export type RunningServer = {
  url: string;
  port: number;
  token: string;
  dataDir: string;
  stop: () => Promise<void>;
};

export async function freePort(): Promise<number> {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((done, fail) => probe.close((error) => (error ? fail(error) : done())));
  return port;
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }, 3000);
  timer.unref();
  try {
    await exited;
  } finally {
    clearTimeout(timer);
  }
}

/** Spawns V3's web/serve.ts on 127.0.0.1 with an isolated data directory and per-run auth token. */
export async function startCovelServer(options: StartServerOptions): Promise<RunningServer> {
  const serverRoot = resolve(options.serverRoot);
  const dataDir = resolve(options.dataDir);
  const packsDir = join(dataDir, "packs");
  const gamesPath = join(dataDir, "games.db");
  const modelsPath = join(dataDir, "models.json");
  await mkdir(packsDir, { recursive: true });

  const token = randomBytes(24).toString("hex");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...options.env,
    COVEL_PASSWORD: token,
  };

  const attempts = options.port ? 1 : 3;
  let child: ChildProcess | undefined;
  let port = options.port ?? 0;
  let lastError: unknown;

  for (let attempt = 0; attempt < attempts; attempt++) {
    if (!options.port) port = await freePort();
    const readyLine = `http://localhost:${port}`;
    const proc = spawn(
      options.execPath ?? process.execPath,
      [
        join(serverRoot, "web/serve.ts"),
        "--port",
        String(port),
        "--games",
        gamesPath,
        "--models",
        modelsPath,
        "--packs",
        packsDir,
      ],
      { cwd: serverRoot, env, stdio: ["ignore", "pipe", "pipe"] },
    );

    let stdout = "";
    let stderr = "";
    try {
      await new Promise<void>((done, fail) => {
        const timer = setTimeout(() => fail(new Error(`Covel server timed out on ${readyLine}\n${stderr}`)), 15_000);
        timer.unref();
        proc.stdout.setEncoding("utf8");
        proc.stderr.setEncoding("utf8");
        proc.stdout.on("data", (chunk: string) => {
          stdout += chunk;
          if (stdout.split(/\r?\n/).includes(readyLine)) {
            clearTimeout(timer);
            done();
          }
        });
        proc.stderr.on("data", (chunk: string) => {
          stderr += chunk;
        });
        proc.once("error", (error) => {
          clearTimeout(timer);
          fail(error);
        });
        proc.once("exit", (code, signal) => {
          clearTimeout(timer);
          fail(new Error(`Covel server exited early (code=${code}, signal=${signal}): ${stderr}`));
        });
      });
      child = proc;
      break;
    } catch (error) {
      await stopChild(proc);
      lastError = error;
      if (!stderr.includes("EADDRINUSE")) break;
    }
  }

  if (!child) throw lastError;
  const running = child;
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await stopChild(running);
  };

  return { url: `http://127.0.0.1:${port}`, port, token, dataDir, stop };
}
