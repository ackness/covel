import { dimensionsJsonEqual } from "./json-equal.js";
import { isLocaleMap, resolveI18nText } from "./i18n.js";

/** Operators a condition leaf can name. Data sources belong to the caller. */
export const CONDITION_OPERATORS = [
  "equals",
  "notEquals",
  "in",
  "gte",
  "gt",
  "lte",
  "lt",
  "exists",
] as const;

/** One supported condition comparison. */
export type ConditionOperator = (typeof CONDITION_OPERATORS)[number];

/** Operators that compare a numeric actual value against a bound. */
export const NUMERIC_CONDITION_OPERATORS: readonly ConditionOperator[] = [
  "gte",
  "gt",
  "lte",
  "lt",
];

/** Kleene three-valued condition outcome. */
export type ConditionStatus3 = "true" | "false" | "undecided";

export const CONDITION_PATH_MAX_DEPTH = 16;
export const CONDITION_TREE_MAX_DEPTH = 16;
export const CONDITION_TREE_MAX_NODES = 128;

const UNSAFE_PATH_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);
const NON_NEGATIVE_INT_RE = /^(0|[1-9]\d*)$/;

const CONDITION_RESERVED_KEYS = new Set<string>([
  "all",
  "any",
  "not",
  "judge",
  "id",
  "scope",
  "sticky",
  "watch",
  "dimension",
  "self",
  "prev",
  "clock",
  "path",
  "time",
  "turn",
  "item",
  "attribute",
  "revealed",
  "selected",
  "turnsSinceGte",
  "turnsSinceLte",
  "turnGte",
  "turnLte",
  ...CONDITION_OPERATORS,
]);

export type ConditionPathParseResult =
  | { readonly ok: true; readonly segments: readonly (string | number)[] }
  | { readonly ok: false; readonly reason: string };

export type ConditionPathLookup =
  | {
      readonly containerAvailable: true;
      readonly found: true;
      readonly value: unknown;
    }
  | {
      readonly containerAvailable: true;
      readonly found: false;
      readonly value?: undefined;
    }
  | { readonly containerAvailable: false; readonly reason?: string };

export interface EvaluateConditionTree3Options {
  readonly maxDepth?: number;
  readonly maxNodes?: number;
}

export interface EvaluateConditionTree3Result {
  readonly status: ConditionStatus3;
  readonly issues: readonly string[];
}

export type ConditionLeafResolver3 = (
  leaf: Readonly<Record<string, unknown>>,
  issues: string[],
) => ConditionStatus3;

/**
 * Parse and validate a condition path.
 *
 * `undefined` selects the root container (`segments: []`). Empty strings,
 * empty dot segments, non-string/non-integer array elements, negative indices,
 * prototype keys, and paths deeper than 16 segments are rejected.
 */
export function parseConditionPath(
  path?: string | readonly (string | number)[],
): ConditionPathParseResult {
  if (path === undefined) return { ok: true, segments: [] };
  if (typeof path === "string") {
    if (path.length === 0)
      return { ok: false, reason: "path must not be empty" };
    const segments = path.split(".");
    if (segments.length > CONDITION_PATH_MAX_DEPTH)
      return {
        ok: false,
        reason: `path exceeds maximum depth of ${CONDITION_PATH_MAX_DEPTH}`,
      };
    for (const segment of segments) {
      if (segment.length === 0)
        return { ok: false, reason: "path contains an empty segment" };
      if (UNSAFE_PATH_SEGMENTS.has(segment))
        return { ok: false, reason: `forbidden path segment: ${segment}` };
    }
    return { ok: true, segments };
  }
  if (Array.isArray(path)) {
    if (path.length > CONDITION_PATH_MAX_DEPTH)
      return {
        ok: false,
        reason: `path exceeds maximum depth of ${CONDITION_PATH_MAX_DEPTH}`,
      };
    const segments: (string | number)[] = [];
    for (const segment of path) {
      if (typeof segment === "string") {
        if (segment.length === 0)
          return { ok: false, reason: "path contains an empty segment" };
        if (UNSAFE_PATH_SEGMENTS.has(segment))
          return { ok: false, reason: `forbidden path segment: ${segment}` };
        segments.push(segment);
      } else if (typeof segment === "number") {
        if (!Number.isInteger(segment) || segment < 0)
          return {
            ok: false,
            reason: "array index must be a non-negative integer",
          };
        segments.push(segment);
      } else {
        return {
          ok: false,
          reason: "path segment must be a string or non-negative integer",
        };
      }
    }
    return { ok: true, segments };
  }
  return { ok: false, reason: "path must be a string or segment array" };
}

/**
 * Strictly traverse `container` along `path` using `Object.hasOwn` only for
 * objects and bounds-checked non-negative integer indices for arrays.
 *
 * Distinguishes an unavailable container or invalid path
 * (`containerAvailable: false`) from a missing property inside an available
 * container (`containerAvailable: true, found: false`) and from an explicit
 * `null` leaf (`containerAvailable: true, found: true, value: null`).
 */
export function readConditionPathStrict(
  container: unknown,
  path?: string | readonly (string | number)[],
): ConditionPathLookup {
  if (container === undefined)
    return { containerAvailable: false, reason: "container unavailable" };
  const parsed = parseConditionPath(path);
  if (!parsed.ok) return { containerAvailable: false, reason: parsed.reason };
  let current: unknown = container;
  for (const segment of parsed.segments) {
    if (current === null || typeof current !== "object")
      return { containerAvailable: true, found: false };
    if (Array.isArray(current)) {
      let index: number;
      if (typeof segment === "number") {
        index = segment;
      } else if (NON_NEGATIVE_INT_RE.test(segment)) {
        index = Number(segment);
      } else {
        return { containerAvailable: true, found: false };
      }
      if (
        !Number.isSafeInteger(index) ||
        index < 0 ||
        index >= current.length ||
        !Object.hasOwn(current, index)
      )
        return { containerAvailable: true, found: false };
      current = current[index];
    } else {
      const key = String(segment);
      if (UNSAFE_PATH_SEGMENTS.has(key) || !Object.hasOwn(current, key))
        return { containerAvailable: true, found: false };
      current = (current as Record<string, unknown>)[key];
    }
  }
  return { containerAvailable: true, found: true, value: current };
}

/**
 * Read a dot path or an array of keys/indices. An omitted or empty path returns
 * the value itself; missing segments or traversal through non-objects return
 * undefined. Array segments are converted to numeric indices.
 */
export function readConditionPath(
  value: unknown,
  path?: string | readonly (string | number)[],
): unknown {
  if (value === undefined) return undefined;
  if (path === "") return value;
  const lookup = readConditionPathStrict(value, path);
  return lookup.containerAvailable && lookup.found ? lookup.value : undefined;
}

/**
 * Three-valued comparison against a strict lookup result.
 *
 * - Unavailable container / invalid path -> `"undecided"` (including `exists`).
 * - Missing value (`!found || value === undefined`) -> `"undecided"` for value
 *   comparisons (`equals`, `notEquals`, `in`, numeric), so missing data never
 *   satisfies `notEquals`.
 * - Explicit `null` (`found: true, value: null`) compares normally via
 *   `dimensionsJsonEqual` for `equals` / `notEquals` / `in`.
 */
export function compareCondition3(
  operator: ConditionOperator,
  lookup: ConditionPathLookup,
  expected: unknown,
): ConditionStatus3 {
  if (!lookup.containerAvailable) return "undecided";
  switch (operator) {
    case "exists": {
      const present =
        lookup.found && lookup.value !== undefined && lookup.value !== null;
      return present === (expected !== false) ? "true" : "false";
    }
    case "equals":
      if (!lookup.found || lookup.value === undefined) return "undecided";
      return dimensionsJsonEqual(lookup.value, expected) ? "true" : "false";
    case "notEquals":
      if (!lookup.found || lookup.value === undefined) return "undecided";
      return !dimensionsJsonEqual(lookup.value, expected) ? "true" : "false";
    case "in":
      if (
        !lookup.found ||
        lookup.value === undefined ||
        !Array.isArray(expected)
      )
        return "undecided";
      return expected.some((item) => dimensionsJsonEqual(lookup.value, item))
        ? "true"
        : "false";
    case "gte":
      if (
        !lookup.found ||
        typeof lookup.value !== "number" ||
        !Number.isFinite(lookup.value) ||
        typeof expected !== "number" ||
        !Number.isFinite(expected)
      )
        return "undecided";
      return lookup.value >= expected ? "true" : "false";
    case "gt":
      if (
        !lookup.found ||
        typeof lookup.value !== "number" ||
        !Number.isFinite(lookup.value) ||
        typeof expected !== "number" ||
        !Number.isFinite(expected)
      )
        return "undecided";
      return lookup.value > expected ? "true" : "false";
    case "lte":
      if (
        !lookup.found ||
        typeof lookup.value !== "number" ||
        !Number.isFinite(lookup.value) ||
        typeof expected !== "number" ||
        !Number.isFinite(expected)
      )
        return "undecided";
      return lookup.value <= expected ? "true" : "false";
    case "lt":
      if (
        !lookup.found ||
        typeof lookup.value !== "number" ||
        !Number.isFinite(lookup.value) ||
        typeof expected !== "number" ||
        !Number.isFinite(expected)
      )
        return "undecided";
      return lookup.value < expected ? "true" : "false";
    default:
      return "undecided";
  }
}

/**
 * Compare a value using JSON equality or a numeric bound. Callers validate
 * expected operands: numeric comparisons retain JavaScript bound coercion but
 * require a numeric actual value. `exists: false` tests for null or undefined;
 * every other expectation tests for presence. Unknown operators return false.
 */
export function compareCondition(
  operator: ConditionOperator,
  actual: unknown,
  expected: unknown,
): boolean {
  switch (operator) {
    case "exists":
      return (actual !== undefined && actual !== null) === (expected !== false);
    case "equals":
      return dimensionsJsonEqual(actual, expected);
    case "notEquals":
      return !dimensionsJsonEqual(actual, expected);
    case "in":
      return (
        Array.isArray(expected) &&
        expected.some((item) => dimensionsJsonEqual(actual, item))
      );
    case "gte":
      return typeof actual === "number" && actual >= (expected as number);
    case "gt":
      return typeof actual === "number" && actual > (expected as number);
    case "lte":
      return typeof actual === "number" && actual <= (expected as number);
    case "lt":
      return typeof actual === "number" && actual < (expected as number);
    default:
      return false;
  }
}

/** The single own operator a leaf names, or null when it names none or several. */
export function conditionOperatorOf(
  leaf: Record<string, unknown>,
): ConditionOperator | null {
  const found = CONDITION_OPERATORS.filter((operator) =>
    Object.hasOwn(leaf, operator),
  );
  return found.length === 1 ? (found[0] ?? null) : null;
}

/** Kleene three-valued NOT (`not("undecided") === "undecided"`). */
export function evalNot3(status: ConditionStatus3): ConditionStatus3 {
  if (status === "true") return "false";
  if (status === "false") return "true";
  return "undecided";
}

/** Kleene three-valued AND (short-circuits on `"false"`). */
export function evalAnd3(
  statuses: readonly ConditionStatus3[],
): ConditionStatus3 {
  let hasUndecided = false;
  for (const status of statuses) {
    if (status === "false") return "false";
    if (status === "undecided") hasUndecided = true;
  }
  return hasUndecided ? "undecided" : "true";
}

/** Kleene three-valued OR (short-circuits on `"true"`). */
export function evalOr3(
  statuses: readonly ConditionStatus3[],
): ConditionStatus3 {
  let hasUndecided = false;
  for (const status of statuses) {
    if (status === "true") return "true";
    if (status === "undecided") hasUndecided = true;
  }
  return hasUndecided ? "undecided" : "false";
}

/**
 * Evaluate a boolean-combinator tree (`all`, `any`, `not`, leaves) under
 * Kleene three-valued logic with bounded depth and node count.
 *
 * `all` short-circuits on `"false"` and `any` short-circuits on `"true"`.
 */
export function evaluateConditionTree3(
  condition: unknown,
  resolveLeaf: ConditionLeafResolver3,
  options: EvaluateConditionTree3Options = {},
): EvaluateConditionTree3Result {
  const maxDepth = options.maxDepth ?? CONDITION_TREE_MAX_DEPTH;
  const maxNodes = options.maxNodes ?? CONDITION_TREE_MAX_NODES;
  const issues: string[] = [];
  let nodes = 0;

  function visit(node: unknown, depth: number): ConditionStatus3 {
    if (depth > maxDepth) {
      issues.push(`condition exceeds maximum depth of ${maxDepth}`);
      return "undecided";
    }
    if (++nodes > maxNodes) {
      issues.push(`condition exceeds maximum node count of ${maxNodes}`);
      return "undecided";
    }
    if (!node || typeof node !== "object" || Array.isArray(node)) {
      issues.push("condition node must be a plain object");
      return "undecided";
    }
    const record = node as Record<string, unknown>;
    const hasAll = Object.hasOwn(record, "all");
    const hasAny = Object.hasOwn(record, "any");
    const hasNot = Object.hasOwn(record, "not");
    const combinatorCount = Number(hasAll) + Number(hasAny) + Number(hasNot);
    if (combinatorCount > 1) {
      issues.push("condition node cannot combine all, any, and not");
      return "undecided";
    }
    if (combinatorCount === 1 && Object.keys(record).length > 1) {
      issues.push("logical combinator node cannot contain extra keys");
      return "undecided";
    }
    if (hasAll) {
      if (!Array.isArray(record.all) || record.all.length === 0) {
        issues.push("all requires a non-empty array");
        return "undecided";
      }
      let hasUndecided = false;
      for (const child of record.all) {
        const status = visit(child, depth + 1);
        if (status === "false") return "false";
        if (status === "undecided") hasUndecided = true;
      }
      return hasUndecided ? "undecided" : "true";
    }
    if (hasAny) {
      if (!Array.isArray(record.any) || record.any.length === 0) {
        issues.push("any requires a non-empty array");
        return "undecided";
      }
      let hasUndecided = false;
      for (const child of record.any) {
        const status = visit(child, depth + 1);
        if (status === "true") return "true";
        if (status === "undecided") hasUndecided = true;
      }
      return hasUndecided ? "undecided" : "false";
    }
    if (hasNot) {
      return evalNot3(visit(record.not, depth + 1));
    }
    return resolveLeaf(record, issues);
  }

  return { status: visit(condition, 0), issues };
}

// ── Canonicalization & Pure-JS SHA-256 ─────────────────────────
// Pure FIPS 180-4 SHA-256 keeps `@covel/plugin-handlers-utils/conditions`
// synchronous and runtime-neutral (Node & browser) with zero Node imports.

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, "0"))
    .join("");
}

function isShorthandJudgeMap(value: unknown): value is Record<string, string> {
  if (!isLocaleMap(value)) return false;
  return Object.keys(value).every((key) => !CONDITION_RESERVED_KEYS.has(key));
}

export function isShorthandJudgeTextMap(
  value: unknown,
): value is Record<string, string> {
  return (
    isShorthandJudgeMap(value) &&
    Object.values(value).every((text) => text.trim().length > 0)
  );
}

function normalizeConditionForFingerprint(
  value: unknown,
  locale: string | undefined,
  inConditionPosition: boolean,
): unknown {
  if (value === undefined) return { $type: "undefined" };
  if (value === null || typeof value === "boolean" || typeof value === "string")
    return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return { $type: "non-finite", value: String(value) };
    return Object.is(value, -0) ? 0 : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) =>
      normalizeConditionForFingerprint(item, locale, inConditionPosition),
    );
  }
  if (typeof value !== "object") return { $type: typeof value };

  if (inConditionPosition && isShorthandJudgeMap(value)) {
    return resolveI18nText(value, locale) ?? "";
  }

  const record = value as Record<string, unknown>;
  const sortedKeys = Object.keys(record).sort();
  const normalized: Record<string, unknown> = {};
  for (const key of sortedKeys) {
    const item = record[key];
    if (item === undefined) continue;
    if (inConditionPosition && key === "judge") {
      normalized[key] =
        typeof item === "string" || isLocaleMap(item)
          ? (resolveI18nText(item, locale) ?? "")
          : normalizeConditionForFingerprint(item, locale, false);
    } else if (
      inConditionPosition &&
      (key === "all" || key === "any" || key === "not")
    ) {
      normalized[key] = normalizeConditionForFingerprint(item, locale, true);
    } else {
      normalized[key] = normalizeConditionForFingerprint(item, locale, false);
    }
  }
  return normalized;
}

/**
 * Deterministic SHA-256 hex digest of a condition tree.
 *
 * Keys are canonically sorted, and localized `judge` prompts (both explicit
 * `{ judge: I18nText }` and shorthand locale maps) are resolved for `locale`
 * so any logic edit or localized prompt edit changes the fingerprint.
 */
export function conditionFingerprint(
  condition: unknown,
  locale?: string,
): string {
  const canonical = normalizeConditionForFingerprint(condition, locale, true);
  return sha256Hex(JSON.stringify(canonical));
}

/** Bind a deferred outcome to the conditions and localized question it will verify. */
export function outcomeConditionFingerprint(
  when: unknown,
  option: Readonly<Record<string, unknown>> | undefined,
  reward: Readonly<Record<string, unknown>>,
  locale?: string,
): string {
  const text = (value: unknown) =>
    typeof value === "string" || isLocaleMap(value)
      ? resolveI18nText(value, locale)?.trim()
      : undefined;
  // With no explicit question, the judge prompt derives from the action and label.
  const question = text(reward.outcome) || {
    action: text(option?.text) ?? "",
    label: text(reward.title) || text(reward.item) || reward.id,
  };
  return conditionFingerprint(
    { all: [when, option?.when, { judge: question }] },
    locale,
  );
}
