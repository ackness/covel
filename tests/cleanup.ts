import { rm } from "node:fs/promises";
import type { TestContext } from "node:test";

/** Runs registered cleanups in LIFO order inside one t.after hook so servers and SQLite DBs always close before temp dirs are removed. */
export function cleanup(t: TestContext) {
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
  return {
    add: (fn: () => unknown) => {
      tasks.push(fn);
    },
    dir: (path: string) => {
      tasks.push(() => rm(path, { recursive: true, force: true }));
    },
  };
}

/** Closes an HTTP/HTTPS server immediately without stalling on keep-alive sockets. */
export function closeHttp(server: { closeAllConnections?: () => void; close: (cb?: () => void) => unknown }): Promise<void> {
  return new Promise<void>((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}
