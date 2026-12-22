/**
 * Append-only JSON Lines GameStore for --save files and trials, plus an
 * in-memory fallback for unsaved terminal play.
 *
 * Each line is one store batch: {"append":[...]} or {"truncate":seq}. The
 * revision is the valid line count so revisions are never reused. Only an
 * unterminated last line (no trailing newline) that fails to parse is treated
 * as torn; complete invalid lines or invalid sequences throw naming the line.
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  truncateSync,
} from "node:fs";
import path from "node:path";
import { StaleGameError, type GameStore, type LogEntry } from "@covel/core";

type StoreRecord =
  { readonly append: readonly LogEntry[] } | { readonly truncate: number };

interface ParsedLog {
  readonly revision: string;
  readonly entries: LogEntry[];
  readonly validEnd: number;
  readonly torn: boolean;
  readonly needsNewline: boolean;
}

function isValidEntry(value: unknown): value is LogEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return (
    typeof rec.seq === "number" &&
    Number.isInteger(rec.seq) &&
    rec.seq >= 1 &&
    typeof rec.turn === "number" &&
    Number.isInteger(rec.turn) &&
    rec.turn >= 0 &&
    Boolean(rec.event) &&
    typeof rec.event === "object" &&
    !Array.isArray(rec.event) &&
    typeof (rec.event as Record<string, unknown>).type === "string"
  );
}

function parseRecord(raw: string): StoreRecord | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const rec = value as Record<string, unknown>;
  if (
    Array.isArray(rec.append) &&
    rec.truncate === undefined &&
    rec.append.every(isValidEntry)
  ) {
    return { append: rec.append };
  }
  if (
    typeof rec.truncate === "number" &&
    Number.isInteger(rec.truncate) &&
    rec.truncate >= 0 &&
    rec.append === undefined
  ) {
    return { truncate: rec.truncate };
  }
  return undefined;
}

function readJsonlFile(filePath: string): ParsedLog {
  if (!existsSync(filePath)) {
    return {
      revision: "0",
      entries: [],
      validEnd: 0,
      torn: false,
      needsNewline: false,
    };
  }
  const buf = readFileSync(filePath);
  const entries: LogEntry[] = [];
  let lines = 0;
  let lineNo = 0;
  let offset = 0;
  let validEnd = 0;
  let torn = false;
  let needsNewline = false;

  while (offset < buf.length) {
    const nl = buf.indexOf(0x0a, offset);
    const hasNewline = nl !== -1;
    const end = hasNewline ? nl : buf.length;
    lineNo += 1;
    const lineText = buf.subarray(offset, end).toString("utf-8").trim();

    if (lineText.length === 0) {
      offset = hasNewline ? nl + 1 : buf.length;
      if (hasNewline) validEnd = offset;
      continue;
    }

    const record = parseRecord(lineText);
    if (!record) {
      // Only a final line without a newline can be a torn write after a crash.
      if (!hasNewline) {
        torn = true;
        break;
      }
      throw new Error(`Corrupt save log at line ${lineNo} of ${filePath}`);
    }

    if ("append" in record) {
      const start = (entries.at(-1)?.seq ?? 0) + 1;
      for (let i = 0; i < record.append.length; i++) {
        if (record.append[i]!.seq !== start + i) {
          throw new Error(
            `Corrupt save log at line ${lineNo} of ${filePath}: expected seq ${start + i}, got ${record.append[i]!.seq}`,
          );
        }
      }
      entries.push(...record.append);
    } else {
      let keep = 0;
      for (const e of entries) {
        if (e.seq <= record.truncate) entries[keep++] = e;
      }
      entries.length = keep;
    }

    lines += 1;
    offset = hasNewline ? nl + 1 : buf.length;
    validEnd = offset;
    needsNewline = !hasNewline;
  }

  return {
    revision: String(lines),
    entries,
    validEnd,
    torn,
    needsNewline,
  };
}

function writeRecord(
  filePath: string,
  parsed: ParsedLog,
  record: StoreRecord,
): string {
  mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
  if (parsed.torn) truncateSync(filePath, parsed.validEnd);
  const prefix = parsed.needsNewline ? "\n" : "";
  appendFileSync(filePath, `${prefix}${JSON.stringify(record)}\n`, "utf-8");
  return String(Number(parsed.revision) + 1);
}

function assertValidSeqs(
  existing: readonly LogEntry[],
  added: readonly LogEntry[],
): void {
  const start = (existing.at(-1)?.seq ?? 0) + 1;
  for (let i = 0; i < added.length; i++) {
    if (added[i]!.seq !== start + i) {
      throw new Error(
        `Invalid log sequence: expected ${start + i}, got ${added[i]!.seq}`,
      );
    }
  }
}

function assertValidTruncateSeq(seq: number): void {
  if (!Number.isInteger(seq) || seq < 0) {
    throw new Error(`Invalid truncate sequence: ${seq}`);
  }
}

/** Creates an append-only JSONL GameStore backed by a single file. */
export function jsonlStore(filePath: string): GameStore {
  return {
    async read() {
      const parsed = readJsonlFile(filePath);
      return { revision: parsed.revision, entries: parsed.entries };
    },
    async append(_game, revision, added) {
      const parsed = readJsonlFile(filePath);
      if (parsed.revision !== revision) throw new StaleGameError();
      assertValidSeqs(parsed.entries, added);
      return writeRecord(filePath, parsed, { append: added });
    },
    async truncate(_game, revision, seq) {
      assertValidTruncateSeq(seq);
      const parsed = readJsonlFile(filePath);
      if (parsed.revision !== revision) throw new StaleGameError();
      return writeRecord(filePath, parsed, { truncate: seq });
    },
  };
}

/** Ephemeral in-memory GameStore for unsaved terminal sessions. */
export function ephemeralStore(): GameStore {
  let rev = 0;
  let entries: LogEntry[] = [];
  return {
    async read() {
      return { revision: String(rev), entries: [...entries] };
    },
    async append(_game, revision, added) {
      if (String(rev) !== revision) throw new StaleGameError();
      assertValidSeqs(entries, added);
      entries = [...entries, ...added];
      return String(++rev);
    },
    async truncate(_game, revision, seq) {
      assertValidTruncateSeq(seq);
      if (String(rev) !== revision) throw new StaleGameError();
      entries = entries.filter((e) => e.seq <= seq);
      return String(++rev);
    },
  };
}
