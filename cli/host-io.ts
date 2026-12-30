import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { CovelError, fail, type Failure } from "#kernel";

/** Decodes a percent-encoded URL segment, failing with a typed CovelError on malformed input. */
export function safeDecode(value: string, message = "Malformed URL encoding", code: Failure["code"] = "invalid_input"): string {
  try { return decodeURIComponent(value); } catch { throw fail(code, message); }
}

/** Reads a Fetch BodyInit into a bounded Buffer, supporting cancellation via AbortSignal. */
export async function readBodyBuffer(
  raw: BodyInit | AsyncIterable<Uint8Array> | null | undefined,
  maxBytes: number,
  options: { onLimit: () => Error; onUnsupported?: () => Error; onAbort?: (signal: AbortSignal) => Error; signal?: AbortSignal },
): Promise<Buffer | undefined> {
  if (raw === null || raw === undefined) return undefined;
  const { signal, onLimit } = options;
  const abortErr = () => (signal ? (options.onAbort ? options.onAbort(signal) : (signal.reason instanceof Error ? signal.reason : new Error("Aborted"))) : new Error("Aborted"));
  if (signal?.aborted) throw abortErr();
  if (typeof raw === "string" || raw instanceof URLSearchParams) {
    const text = typeof raw === "string" ? raw : raw.toString();
    if (Buffer.byteLength(text, "utf8") > maxBytes) throw onLimit();
    return Buffer.from(text, "utf8");
  }
  if (raw instanceof ArrayBuffer || ArrayBuffer.isView(raw)) {
    if (raw.byteLength > maxBytes) throw onLimit();
    return raw instanceof ArrayBuffer ? Buffer.from(raw) : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (raw instanceof Blob) {
    if (raw.size > maxBytes) throw onLimit();
    const buf = Buffer.from(await raw.arrayBuffer());
    if (buf.byteLength > maxBytes) throw onLimit();
    return buf;
  }

  let onAbort: (() => void) | undefined;
  const makeAbort = (cancel: () => void) =>
    signal
      ? new Promise<never>((_, reject) => {
          onAbort = () => { reject(abortErr()); cancel(); };
          if (signal.aborted) onAbort(); else signal.addEventListener("abort", onAbort, { once: true });
        })
      : undefined;

  const chunks: Uint8Array[] = [];
  let total = 0;
  const pushChunk = (v: unknown, stop: (reason?: unknown) => void) => {
    let len: number;
    if (typeof v === "string") len = Buffer.byteLength(v, "utf8");
    else if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) len = v.byteLength;
    else {
      const err = options.onUnsupported ? options.onUnsupported() : fail("invalid_input", "Unsupported request body");
      stop(err);
      throw err;
    }
    if (len > maxBytes - total) {
      const err = onLimit();
      stop(err);
      throw err;
    }
    total += len;
    chunks.push(
      typeof v === "string"
        ? Buffer.from(v, "utf8")
        : v instanceof ArrayBuffer
          ? Buffer.from(new Uint8Array(v))
          : Buffer.from(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)),
    );
  };
  const readStream = async (
    nextChunk: () => Promise<{ done?: boolean; value?: unknown }>,
    stop: (reason?: unknown) => void,
    cleanup?: () => void,
  ): Promise<Buffer> => {
    const aborted = makeAbort(() => stop(signal?.reason));
    try {
      for (;;) {
        if (signal?.aborted) throw abortErr();
        const step = aborted ? await Promise.race([nextChunk(), aborted]) : await nextChunk();
        if (signal?.aborted) throw abortErr();
        if (step.done) break;
        pushChunk(step.value, stop);
      }
      if (signal?.aborted) throw abortErr();
      return Buffer.concat(chunks, total);
    } finally {
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      cleanup?.();
    }
  };
  if (typeof (raw as ReadableStream<Uint8Array>).getReader === "function") {
    const reader = (raw as ReadableStream<Uint8Array>).getReader();
    return readStream(() => reader.read(), (r) => void reader.cancel(r).catch(() => {}), () => { try { reader.releaseLock(); } catch {} });
  }
  if (Symbol.asyncIterator in Object(raw)) {
    const iter = (raw as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]();
    return readStream(() => iter.next(), () => void Promise.resolve().then(() => iter.return?.()).catch(() => {}));
  }
  throw options.onUnsupported ? options.onUnsupported() : fail("invalid_input", "Unsupported request body");
}

/** Encodes FormData into multipart bytes (propagating Content-Type) or buffers any Fetch BodyInit safely. */
export async function readRequestBodyBuffer(
  raw: BodyInit | AsyncIterable<Uint8Array> | null | undefined,
  headers: Headers,
  maxBytes: number,
  options: { onLimit: () => Error; onUnsupported?: () => Error; onAbort?: (signal: AbortSignal) => Error; signal?: AbortSignal },
): Promise<Buffer | undefined> {
  if (raw instanceof FormData) {
    const encoded = new Response(raw);
    const ct = encoded.headers.get("content-type");
    if (ct && !headers.has("content-type")) headers.set("content-type", ct);
    return readBodyBuffer(encoded.body, maxBytes, options);
  }
  return readBodyBuffer(raw, maxBytes, options);
}

export function statNoFollow(path: string, label: string, code: Failure["code"] = "internal") {
  try { return lstatSync(path); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw fail(code, `${label} cannot be accessed`);
  }
}

/** Reads and validates an optional regular (non-symlink) JSON file without following symlinks. */
export function readRegularJson<T>(
  path: string,
  parse: (raw: unknown) => T,
  label: string,
  opts?: { statCode?: Failure["code"]; nonFileCode?: Failure["code"]; invalidCode?: Failure["code"]; readMsg?: string },
): T | undefined {
  const st = statNoFollow(path, label, opts?.statCode ?? "internal");
  if (!st) return undefined;
  if (!st.isFile()) throw fail(opts?.nonFileCode ?? "internal", `${label} must be a regular file`);
  let raw: string;
  try { raw = readFileSync(path, "utf8"); }
  catch { throw fail(opts?.statCode ?? "internal", opts?.readMsg ?? `Could not access ${label}`); }
  try { return parse(JSON.parse(raw)); }
  catch { throw fail(opts?.invalidCode ?? "internal", `${label} is invalid`); }
}

function restrictOwnerOnly(path: string, mode: number): void {
  if (process.platform === "win32") {
    let principal = userInfo().username;
    try {
      const sid = /S-\d+(?:-\d+)+/.exec(execFileSync("whoami", ["/user", "/fo", "csv", "/nh"], { encoding: "utf8" }))?.[0];
      if (sid) principal = `*${sid}`;
    } catch {}
    execFileSync("icacls", [path, "/reset"], { stdio: "ignore" });
    execFileSync("icacls", [path, "/inheritance:r", "/grant:r", `${principal}:(F)`], { stdio: "ignore" });
    for (const sid of ["*S-1-5-18", "*S-1-5-32-544", "*S-1-5-32-545", "*S-1-1-0", "*S-1-5-11"]) {
      if (sid !== principal) execFileSync("icacls", [path, "/remove:g", sid], { stdio: "ignore" });
    }
  } else chmodSync(path, mode);
}

export type FileCommitOp = { path: string; content?: string; mode?: number; label?: string };
export type FileCommitHooks = {
  rename?: typeof renameSync;
  rm?: typeof rmSync;
  writeFd?: (fd: number, data: Buffer | string) => void;
  nonFileCode?: Failure["code"];
  fsErrorCode?: Failure["code"];
  folderLabel?: string;
  defaultMode?: number;
};

/** Stages temp files and short-named backups first, commits all ops, and restores backups on failure. */
export function commitFilePair(ops: readonly FileCommitOp[], hooks: FileCommitHooks = {}): void {
  const doRename = hooks.rename ?? renameSync, doRm = hooks.rm ?? rmSync;
  const nonFileCode = hooks.nonFileCode ?? "internal", fsCode = hooks.fsErrorCode ?? "internal";
  const folderLabel = hooks.folderLabel ?? "Settings folder";
  const backups: { path: string; existed: boolean; bakPath?: string }[] = [];
  const staged: { path: string; tmp?: string; label: string }[] = [];
  const writeExcl = (file: string, data: Buffer | string, mode: number | undefined, onCreated: () => void) => {
    if (hooks.writeFd) {
      const fd = openSync(file, "wx", mode ?? hooks.defaultMode ?? 0o600);
      onCreated();
      try { hooks.writeFd(fd, data); } finally { try { closeSync(fd); } catch {} }
      return;
    }
    const effMode = mode ?? hooks.defaultMode;
    if (effMode !== undefined) {
      writeFileSync(file, "", { mode: effMode, flag: "wx" });
      onCreated();
      if (effMode === 0o600) restrictOwnerOnly(file, 0o600);
      writeFileSync(file, data);
    } else {
      writeFileSync(file, data, { flag: "wx" });
      onCreated();
    }
  };
  try {
    for (const op of ops) {
      const label = op.label ?? "Settings file", folder = dirname(op.path);
      const folderStat = statNoFollow(folder, folderLabel, fsCode);
      if (folderStat && !folderStat.isDirectory()) throw fail(nonFileCode, `${folderLabel} must be a directory`);
      if (!folderStat) mkdirSync(folder, { recursive: true });
      const existing = statNoFollow(op.path, label, fsCode);
      if (existing && !existing.isFile()) throw fail(nonFileCode, `${label} must be a regular file`);
      if (existing) {
        const bakPath = join(folder, `.covel-bak-${randomBytes(8).toString("hex")}`);
        const bakMode = hooks.defaultMode ?? (existing.mode & 0o777);
        writeExcl(bakPath, readFileSync(op.path), bakMode, () => backups.push({ path: op.path, existed: true, bakPath }));
      } else backups.push({ path: op.path, existed: false });
    }
    for (const op of ops) {
      const label = op.label ?? "Settings file";
      if (op.content === undefined) { staged.push({ path: op.path, label }); continue; }
      const tmp = join(dirname(op.path), `.covel-tmp-${randomBytes(8).toString("hex")}`);
      writeExcl(tmp, op.content, op.mode, () => staged.push({ path: op.path, tmp, label }));
    }
  } catch (error) {
    for (const s of staged) if (s.tmp) try { rmSync(s.tmp, { force: true }); } catch {}
    for (const b of backups) if (b.bakPath) try { rmSync(b.bakPath, { force: true }); } catch {}
    if (error instanceof CovelError) throw error;
    throw fail(fsCode, fsCode === "unavailable" ? "Could not access file" : "Could not save settings");
  }
  let applied = 0;
  try {
    for (let i = 0; i < staged.length; i++) {
      const s = staged[i]!;
      if (s.tmp) { doRename(s.tmp, s.path); s.tmp = undefined; }
      else if (backups[i]!.existed) doRm(s.path, { force: true });
      applied = i + 1;
    }
  } catch (error) {
    for (const s of staged) if (s.tmp) try { rmSync(s.tmp, { force: true }); } catch {}
    let rollbackFailed = false;
    for (let i = applied - 1; i >= 0; i--) {
      const b = backups[i]!;
      try {
        if (!b.existed) rmSync(b.path, { force: true });
        else if (b.bakPath) { renameSync(b.bakPath, b.path); b.bakPath = undefined; }
      } catch { rollbackFailed = true; }
    }
    if (!rollbackFailed) for (const b of backups) if (b.bakPath) try { rmSync(b.bakPath, { force: true }); } catch {}
    if (error instanceof CovelError) throw error;
    throw fail(fsCode, rollbackFailed ? "Could not restore previous settings after failed save" : fsCode === "unavailable" ? "Could not access file" : "Could not save settings");
  }
  for (const b of backups) if (b.bakPath) try { rmSync(b.bakPath, { force: true }); } catch {}
}
