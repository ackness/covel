import { rm } from "node:fs/promises";
import type { TestContext } from "node:test";

type CleanerHandle = { add: (fn: () => unknown) => void; dir: (path: string) => void };
const cleaners = new WeakMap<TestContext, CleanerHandle>();

/** Runs registered cleanups in LIFO order inside one t.after hook per test so servers and SQLite DBs always close before temp dirs are removed. */
export function cleanup(t: TestContext): CleanerHandle {
  const existing = cleaners.get(t);
  if (existing) return existing;
  const tasks: (() => unknown)[] = [];
  t.after(async () => {
    let firstErr: unknown;
    for (let i = tasks.length - 1; i >= 0; i--) {
      try {
        await tasks[i]!();
      } catch (err) {
        firstErr ??= err;
      }
    }
    if (firstErr !== undefined) throw firstErr;
  });
  const handle: CleanerHandle = {
    add: (fn: () => unknown) => {
      tasks.push(fn);
    },
    dir: (path: string) => {
      tasks.push(() => rm(path, { recursive: true, force: true }));
    },
  };
  cleaners.set(t, handle);
  return handle;
}

/** Closes an HTTP/HTTPS server immediately without stalling on keep-alive sockets. */
export function closeHttp(server: { closeAllConnections?: () => void; close: (cb?: () => void) => unknown }): Promise<void> {
  return new Promise<void>((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}
