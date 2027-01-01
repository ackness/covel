import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { join, resolve } from "node:path";

export const MAX_STARTUP_LOG_BYTES = 16 * 1024;
const MAX_RUNTIME_STDERR_BYTES = 4 * 1024;

export type ServerExitInfo = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
};

export type StartServerOptions = {
  serverRoot: string;
  dataDir: string;
  execPath?: string;
  serverEntry?: string;
  env?: NodeJS.ProcessEnv;
  port?: number;
  stopTimeoutMs?: number;
  signal?: AbortSignal;
  onExit?: (info: ServerExitInfo) => void;
};

export type RunningServer = {
  url: string;
  port: number;
  token: string;
  dataDir: string;
  isAlive: () => boolean;
  stop: () => Promise<void>;
};

export function appendBoundedLog(prev: string, chunk: string, limit = MAX_STARTUP_LOG_BYTES): string {
  const combined = prev + chunk;
  return combined.length <= limit ? combined : combined.slice(combined.length - limit);
}

export async function freePort(): Promise<number> {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((done, fail) => probe.close((error) => (error ? fail(error) : done())));
  return port;
}

async function stopChild(child: ChildProcess, timeoutMs = 5000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  // Close stdin first for cross-platform graceful shutdown (including Windows), then signal SIGTERM on POSIX.
  try { child.stdin?.end(); } catch {}
  if (process.platform !== "win32") {
    try { child.kill("SIGTERM"); } catch {}
  }
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill("SIGKILL"); } catch {}
    }
  }, timeoutMs);
  timer.unref();
  try {
    await exited;
  } finally {
    clearTimeout(timer);
    child.stdin?.destroy();
    child.stdout?.destroy();
    child.stderr?.destroy();
  }
}

/** Spawns web/serve.ts on 127.0.0.1 with an isolated data directory and per-run auth token. */
export async function startCovelServer(options: StartServerOptions): Promise<RunningServer> {
  if (options.signal?.aborted) throw new Error("Covel server startup aborted");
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
    COVEL_EXIT_ON_STDIN_EOF: "1",
  };
  delete env.COVEL_HEALTH_FILE;

  const attempts = options.port ? 1 : 3;
  let child: ChildProcess | undefined;
  let port = options.port ?? 0;
  let lastError: unknown;
  let recentStderr = "";

  for (let attempt = 0; attempt < attempts; attempt++) {
    if (options.signal?.aborted) throw new Error("Covel server startup aborted");
    if (!options.port) port = await freePort();
    if (options.signal?.aborted) throw new Error("Covel server startup aborted");
    const readyLine = `http://localhost:${port}`;
    const proc = spawn(
      options.execPath ?? process.execPath,
      [
        options.serverEntry ?? join(serverRoot, "web/serve.ts"),
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "--games",
        gamesPath,
        "--models",
        modelsPath,
        "--packs",
        packsDir,
      ],
      { cwd: serverRoot, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
    );

    let pendingLine = "";
    let startupStderr = "";
    try {
      await new Promise<void>((done, fail) => {
        const timer = setTimeout(() => fail(new Error(`Covel server timed out on ${readyLine}\n${startupStderr}`)), 15_000);
        timer.unref();
        proc.stdout.setEncoding("utf8");
        proc.stderr.setEncoding("utf8");

        const cleanupStartup = () => {
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", onAbort);
          proc.stdout.off("data", onStdout);
          proc.stderr.off("data", onStderr);
          proc.off("error", onError);
          proc.off("exit", onEarlyExit);
        };
        const onAbort = () => {
          cleanupStartup();
          fail(new Error("Covel server startup aborted"));
        };
        const onStdout = (chunk: string) => {
          const lines = (pendingLine + chunk).split(/\r?\n/);
          const tail = lines.pop() ?? "";
          pendingLine = tail.length <= MAX_STARTUP_LOG_BYTES ? tail : tail.slice(-MAX_STARTUP_LOG_BYTES);
          if (lines.includes(readyLine)) {
            cleanupStartup();
            done();
          }
        };
        const onStderr = (chunk: string) => {
          startupStderr = appendBoundedLog(startupStderr, chunk, MAX_STARTUP_LOG_BYTES);
        };
        const onError = (error: Error) => {
          cleanupStartup();
          fail(error);
        };
        const onEarlyExit = (code: number | null, signal: NodeJS.Signals | null) => {
          cleanupStartup();
          fail(new Error(`Covel server exited early (code=${code}, signal=${signal}): ${startupStderr}`));
        };

        options.signal?.addEventListener("abort", onAbort, { once: true });
        proc.stdout.on("data", onStdout);
        proc.stderr.on("data", onStderr);
        proc.once("error", onError);
        proc.once("exit", onEarlyExit);
      });
      recentStderr = startupStderr.slice(-MAX_RUNTIME_STDERR_BYTES);
      child = proc;
      break;
    } catch (error) {
      await stopChild(proc, options.stopTimeoutMs);
      lastError = error;
      if (options.signal?.aborted || !startupStderr.includes("EADDRINUSE")) break;
    }
  }

  if (!child) throw lastError;
  const running = child;
  let stopped = false;
  let exited = false;

  // After ready: keep draining stdio without unbounded accumulation, and report unexpected exits.
  running.stdout?.resume();
  running.stderr?.on("data", (chunk: string) => {
    recentStderr = appendBoundedLog(recentStderr, chunk, MAX_RUNTIME_STDERR_BYTES);
  });
  running.once("exit", (code, signal) => {
    exited = true;
    if (!stopped) options.onExit?.({ code, signal, stderr: recentStderr });
  });

  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await stopChild(running, options.stopTimeoutMs);
  };

  return { url: `http://127.0.0.1:${port}`, port, token, dataDir, isAlive: () => !stopped && !exited, stop };
}
