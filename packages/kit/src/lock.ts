/**
 * Cross-process PID lock file helper (`<path>.lock`) using atomic O_EXCL (`wx`).
 * Refuses takeover while the owning PID is alive; replaces stale dead-PID locks.
 */
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

export interface FileLock {
  release(): void;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readLockPid(lockPath: string): number {
  try {
    return Number(readFileSync(lockPath, "utf-8").trim());
  } catch {
    return NaN;
  }
}

export function lockFile(targetPath: string): FileLock {
  const lockPath = `${path.resolve(targetPath)}.lock`;
  mkdirSync(path.dirname(lockPath), { recursive: true });

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(lockPath, `${process.pid}\n`, { flag: "wx" });
      let released = false;
      return {
        release() {
          if (released) return;
          released = true;
          try {
            unlinkSync(lockPath);
          } catch {
            // Lock already removed.
          }
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const pid = readLockPid(lockPath);
      if (isPidAlive(pid)) {
        throw new Error(
          `Already locked by running process ${pid} (${lockPath})`,
        );
      }
      if (attempt === 1) {
        throw new Error(`Could not acquire lock (${lockPath})`);
      }
      try {
        unlinkSync(lockPath);
      } catch {
        // Another process removed or replaced it; retry wx once.
      }
    }
  }
  throw new Error(`Could not acquire lock (${lockPath})`);
}
