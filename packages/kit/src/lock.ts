/**
 * Cross-process PID lock file helper (`<path>.lock`) using temp-file + atomic
 * `link(2)` so no process ever observes an empty lock file, plus inode checks
 * before releasing or taking over a dead PID's lock.
 */
import {
  closeSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

export interface FileLock {
  release(): void;
}

/** Thrown when a lock file is currently held or being claimed by another owner. */
export class LockBusyError extends Error {
  override readonly name = "LockBusyError";
  readonly lockPath: string;
  readonly pid?: number;

  constructor(lockPath: string, pid?: number) {
    super(
      pid !== undefined
        ? `Already locked by running process ${pid} (${lockPath})`
        : `Lock is busy (${lockPath})`,
    );
    this.lockPath = lockPath;
    this.pid = pid;
  }
}

const LOCK_RETRY_MS = 100;
const LOCK_WAIT_MS = 5_000;
let lockSeq = 0;

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

interface LockSnapshot {
  readonly dev: number | bigint;
  readonly ino: number | bigint;
  readonly pid: number;
}

/** Reads inode identity and PID from the exact same open file descriptor. */
function inspectExistingLock(lockPath: string): LockSnapshot | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(lockPath, "r");
    const st = fstatSync(fd);
    const raw = readFileSync(fd, "utf-8").trim();
    const pid = /^\d+$/.test(raw) ? Number(raw) : NaN;
    return { dev: st.dev, ino: st.ino, pid };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return { dev: -1, ino: -1, pid: NaN };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function sameInode(
  a: { readonly dev: number | bigint; readonly ino: number | bigint },
  b: { readonly dev: number | bigint; readonly ino: number | bigint },
): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

export function lockFile(targetPath: string): FileLock {
  const lockPath = `${path.resolve(targetPath)}.lock`;
  const dir = path.dirname(lockPath);
  mkdirSync(dir, { recursive: true });

  // Write PID into a private temp file first, then claim lockPath with atomic link(2).
  const tmpPath = path.join(
    dir,
    `.${path.basename(lockPath)}.${process.pid}.${Date.now()}.${++lockSeq}.tmp`,
  );
  writeFileSync(tmpPath, `${process.pid}\n`, { flag: "wx" });
  const mine = statSync(tmpPath);

  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        linkSync(tmpPath, lockPath);
        let released = false;
        return {
          release() {
            if (released) return;
            released = true;
            try {
              const cur = lstatSync(lockPath);
              if (sameInode(cur, mine)) unlinkSync(lockPath);
            } catch {
              // Lock was already removed or replaced.
            }
          },
        };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        const existing = inspectExistingLock(lockPath);
        if (!existing) {
          // Released right between linkSync and inspect; retry once.
          if (attempt === 0) continue;
          throw new LockBusyError(lockPath);
        }
        // Treat empty or unreadable lock content as busy so we never steal a lock mid-write.
        if (!Number.isInteger(existing.pid) || existing.pid <= 0) {
          throw new LockBusyError(lockPath);
        }
        if (isPidAlive(existing.pid)) {
          throw new LockBusyError(lockPath, existing.pid);
        }
        if (attempt === 1) {
          throw new LockBusyError(lockPath);
        }
        // Verify lockPath still points to the exact dead-PID inode before unlinking.
        try {
          const cur = lstatSync(lockPath);
          if (!sameInode(cur, existing)) {
            throw new LockBusyError(lockPath);
          }
          unlinkSync(lockPath);
        } catch (unlinkErr) {
          if (unlinkErr instanceof LockBusyError) throw unlinkErr;
          if ((unlinkErr as NodeJS.ErrnoException).code !== "ENOENT") {
            throw new LockBusyError(lockPath);
          }
        }
      }
    }
    throw new LockBusyError(lockPath);
  } finally {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Temp file cleanup is best-effort.
    }
  }
}

/** Shared short package write lock used by both `covel rules` and `covel create`. */
export function packageLockTarget(dir: string): string {
  // Dot-prefixed inside the package so readPackageDir ignores it.
  return path.join(path.resolve(dir), ".covel-rules");
}

export async function acquirePackageLock(
  dir: string,
  signal?: AbortSignal,
  opts?: { readonly waitMs?: number; readonly retryMs?: number },
): Promise<FileLock> {
  const lockTarget = packageLockTarget(dir);
  const lockPath = `${lockTarget}.lock`;
  const waitMs = opts?.waitMs ?? LOCK_WAIT_MS;
  const retryMs = opts?.retryMs ?? LOCK_RETRY_MS;
  const deadline = Date.now() + waitMs;

  for (;;) {
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new Error("Aborted");
    }
    try {
      return lockFile(lockTarget);
    } catch (err) {
      if (!(err instanceof LockBusyError)) throw err;
      const left = deadline - Date.now();
      if (left <= 0) {
        throw new Error(
          `Timed out waiting for package lock (${lockPath}): ${err.message}. If you are sure no other covel process is running, you can delete ${lockPath}.`,
        );
      }
      await new Promise((r) => setTimeout(r, Math.min(retryMs, left)));
    }
  }
}
