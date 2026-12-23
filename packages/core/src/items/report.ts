/**
 * Unified problem reporter and typed record reader shared by manifest, items,
 * states, triggers and field specs. Known fields are simply the ones read.
 */
import { parseRef } from "../refs.js";
import type { Json, Problem, Source } from "../types.js";
import { hintOf, nearest } from "./near.js";

export type ReportAt = {
  field?: string;
  hint?: string;
  notice?: boolean;
  line?: number;
};
export type Report = (message: string, at?: ReportAt) => undefined;
export type Who = { package?: string; item?: string; source?: Source };

/** The ID a Markdown item gets from its file name. */
export const fileStem = (file: string): string =>
  file.slice(file.lastIndexOf("/") + 1).replace(/\.[^.]+$/, "");

export function lineAt(source?: Source, field?: string): number | undefined {
  const map = source?.fields;
  if (map && field) {
    for (let cur = field; cur;) {
      if (Object.hasOwn(map, cur)) return map[cur];
      const cut = Math.max(cur.lastIndexOf("."), cur.lastIndexOf("["));
      if (cut <= 0) break;
      cur = cur.slice(0, cut);
    }
  }
  return source?.line;
}

export function createReporter(problems: Problem[], init: Who = {}) {
  let failed = false;
  let { package: pkg, item } = init;
  const report: Report = (message, at) => {
    if (!at?.notice) failed = true;
    problems.push({
      level: at?.notice ? "notice" : "error",
      message,
      hint: at?.hint,
      package: pkg,
      file: init.source?.file,
      line: at?.line ?? lineAt(init.source, at?.field),
      item,
      field: at?.field,
    });
    return undefined;
  };
  return {
    report,
    failed: () => failed,
    setItem: (v?: string) => (item = v),
    setPackage: (v?: string) => (pkg = v),
  };
}

export const reportAt = (
  problems: Problem[],
  who: Who,
  message: string,
  at?: ReportAt,
) => createReporter(problems, who).report(message, at);

export const subReport =
  (report: Report, prefix: string): Report =>
  (message, at) =>
    report(message, {
      ...at,
      field: !at?.field
        ? prefix
        : at.field.startsWith("[")
          ? `${prefix}${at.field}`
          : `${prefix}.${at.field}`,
    });

export type RecordReader = ReturnType<typeof reader>;

export function reader(
  data: Readonly<Record<string, Json>>,
  report: Report,
  defaultNotice = false,
) {
  const seen = new Set<string>();
  const get = (k: string): Json | undefined => {
    seen.add(k);
    return Object.hasOwn(data, k) ? data[k] : undefined;
  };
  const bad = (field: string, msg: string, hint?: string) =>
    report(msg, { field, hint, notice: defaultNotice || undefined });

  return {
    raw: get,
    text(k: string, allowEmpty = false) {
      const v = get(k);
      if (v === undefined) return undefined;
      const s =
        typeof v === "string"
          ? v
          : typeof v === "number" && Number.isFinite(v)
            ? String(v)
            : undefined;
      if (s === undefined) return bad(k, `"${k}" must be text`);
      return !allowEmpty && !s.trim() ? bad(k, `"${k}" cannot be empty`) : s;
    },
    flag(k: string) {
      const v = get(k);
      return v === undefined
        ? undefined
        : typeof v === "boolean"
          ? v
          : bad(k, `"${k}" must be true or false`);
    },
    number(k: string, integer = false, min?: number, max?: number) {
      const v = get(k);
      if (v === undefined) return undefined;
      if (typeof v !== "number" || !Number.isFinite(v))
        return bad(k, `"${k}" must be a number`);
      if (integer && !Number.isInteger(v))
        return bad(k, `"${k}" must be a whole number`);
      if (min !== undefined && v < min)
        return bad(k, `"${k}" must be at least ${min}`);
      if (max !== undefined && v > max)
        return bad(k, `"${k}" must be at most ${max}`);
      return v;
    },
    texts(k: string, nonEmpty = false) {
      const v = get(k);
      if (v === undefined) return undefined;
      if (
        !Array.isArray(v) ||
        !v.every((x): x is string => typeof x === "string")
      )
        return bad(k, `"${k}" must be a list of text`);
      return nonEmpty && !v.length
        ? bad(k, `"${k}" must be a non-empty list of text`)
        : [...v];
    },
    oneOf<T extends string>(k: string, allowed: readonly T[]) {
      const v = get(k);
      if (v === undefined) return undefined;
      if (typeof v === "string" && (allowed as readonly string[]).includes(v))
        return v as T;
      const hint =
        typeof v === "string" ? hintOf(nearest(v, allowed, 1)) : undefined;
      return bad(k, `"${k}" must be ${allowed.join(", ")}`, hint);
    },
    ref(k: string) {
      const v = get(k);
      if (v === undefined) return undefined;
      const p = typeof v === "string" ? parseRef(v) : undefined;
      return typeof v === "string" && p && p.key === undefined && !p.path.length
        ? v.trim()
        : bad(k, `"${k}" must be an item reference`);
    },
    rest: (): Readonly<Record<string, Json>> =>
      Object.fromEntries(Object.entries(data).filter(([k]) => !seen.has(k))),
    unknown(
      mode: "all" | "near-only",
      error: boolean | ((value: Json) => boolean) = false,
    ) {
      for (const [key, value] of Object.entries(data)) {
        if (seen.has(key)) continue;
        const hint = hintOf(nearest(key, seen, 1));
        if (mode === "near-only" && !hint) continue;
        report(`unknown field "${key}"`, {
          field: key,
          hint,
          notice: !(typeof error === "function" ? error(value) : error),
        });
      }
    },
  };
}
