/**
 * Cross-process PID lock file helper (`<path>.lock`) using temp-file + atomic
 * `link(2)` so no process ever observes an empty lock file, serialized dead-PID
 * takeover via `<path>.lock.takeover`, and shared atomic file writes.
 */
import {
  closeSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { say, type PlainLanguage } from "@covel/core";

export interface FileLock {
  release(): void;
}

export interface LockFileOptions {
  /** Test hook invoked after detecting a dead PID and before claiming `.takeover`. */
  readonly onBeforeTakeover?: () => void;
}

/** Thrown when a lock file is currently held or being claimed by another owner. */
export class LockBusyError extends Error {
  override readonly name = "LockBusyError";
  readonly lockPath: string;
  readonly pid?: number;

  constructor(lockPath: string, pid?: number, detail?: string) {
    super(
      pid !== undefined
        ? `Already locked by running process ${pid} (${lockPath})`
        : detail
          ? `Lock is busy (${lockPath}: ${detail})`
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

function unlinkIfSameInode(
  filePath: string,
  expected: { readonly dev: number | bigint; readonly ino: number | bigint },
): void {
  try {
    if (sameInode(lstatSync(filePath), expected)) unlinkSync(filePath);
  } catch {
    // Already removed or replaced.
  }
}

export function lockFile(targetPath: string, opts?: LockFileOptions): FileLock {
  const lockPath = `${path.resolve(targetPath)}.lock`;
  const takeoverPath = `${lockPath}.takeover`;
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
            unlinkIfSameInode(lockPath, mine);
          },
        };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        const existing = inspectExistingLock(lockPath);
        if (!existing) {
          if (attempt === 0) continue;
          throw new LockBusyError(lockPath);
        }
        if (!Number.isInteger(existing.pid) || existing.pid <= 0) {
          throw new LockBusyError(lockPath);
        }
        if (isPidAlive(existing.pid)) {
          throw new LockBusyError(lockPath, existing.pid);
        }
        if (attempt === 1) throw new LockBusyError(lockPath);

        opts?.onBeforeTakeover?.();

        // Serialize dead-PID takeover so only one process can unlink lockPath at a time.
        try {
          linkSync(tmpPath, takeoverPath);
        } catch (tkErr) {
          if ((tkErr as NodeJS.ErrnoException).code === "EEXIST") {
            throw new LockBusyError(
              lockPath,
              undefined,
              `${takeoverPath} exists`,
            );
          }
          throw tkErr;
        }
        try {
          const recheck = inspectExistingLock(lockPath);
          if (recheck) {
            if (!Number.isInteger(recheck.pid) || recheck.pid <= 0) {
              throw new LockBusyError(lockPath);
            }
            if (isPidAlive(recheck.pid)) {
              throw new LockBusyError(lockPath, recheck.pid);
            }
            if (!sameInode(recheck, existing)) {
              throw new LockBusyError(lockPath);
            }
            try {
              unlinkSync(lockPath);
            } catch (unlinkErr) {
              if ((unlinkErr as NodeJS.ErrnoException).code !== "ENOENT") {
                throw new LockBusyError(lockPath);
              }
            }
          }
        } finally {
          unlinkIfSameInode(takeoverPath, mine);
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

/** One package lock for `covel create`, which holds it for its whole run, and `covel rules`. */
export function packageLockTarget(dir: string): string {
  // Dot-prefixed inside the package so readPackageDir ignores it.
  return path.join(path.resolve(dir), ".covel-rules");
}

export interface PackageLockOptions {
  readonly waitMs?: number;
  readonly retryMs?: number;
  readonly lang?: PlainLanguage;
  /** The command that lists the numbers again, when what was asked for goes by number. */
  readonly thenList?: string;
}

export async function acquirePackageLock(
  dir: string,
  signal?: AbortSignal,
  opts?: PackageLockOptions,
): Promise<FileLock> {
  const lockTarget = packageLockTarget(dir);
  const lockPath = `${lockTarget}.lock`;
  const takeoverPath = `${lockPath}.takeover`;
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
        const list = opts?.thenList;
        throw new Error(
          say(
            opts?.lang ?? "en",
            `另一个 covel 命令正在处理这个目录${err.pid ? `（进程 ${err.pid}）` : ""}，请等它结束再运行。${list ? `编号可能会变，请先重新看一遍：${list}。` : ""}确定没有别的 covel 在运行时，可以删掉 ${lockPath} 和 ${takeoverPath}。`,
            `Another covel command${err.pid ? ` (process ${err.pid})` : ""} is working on this folder; run this again once it is done. ${list ? `The numbers may change, so list them again first: ${list}. ` : ""}If you are sure no other covel process is running, you can delete ${lockPath} and ${takeoverPath}.`,
          ),
        );
      }
      await new Promise((r) => setTimeout(r, Math.min(retryMs, left)));
    }
  }
}

/**
 * Writes UTF-8 content atomically via a same-directory temp file and rename.
 * `beforeSwap` runs right before the rename; when it throws, the file stays as it is.
 */
export function writeFileAtomic(
  filePath: string,
  content: string,
  maxBytes: number,
  beforeSwap?: () => void,
): void {
  const bytes = Buffer.byteLength(content, "utf-8");
  if (bytes > maxBytes) {
    throw new Error(
      `Refusing to write ${path.basename(filePath)}: ${bytes} bytes exceeds the 1 MB limit (${maxBytes} bytes)`,
    );
  }
  const dir = path.dirname(filePath);
  const tmp = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${++lockSeq}.tmp`,
  );
  try {
    // What the author keeps private stays private.
    const mode = statSync(filePath, { throwIfNoEntry: false })?.mode;
    writeFileSync(tmp, content, { encoding: "utf-8", mode });
    beforeSwap?.();
    renameSync(tmp, filePath);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // Best-effort temp cleanup.
    }
    throw err;
  }
}
