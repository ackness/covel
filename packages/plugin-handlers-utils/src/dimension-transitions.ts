import {
  compareCondition3,
  conditionOperatorOf,
  evaluateConditionTree3,
  parseConditionPath,
  readConditionPathStrict,
  type ConditionStatus3,
} from "./conditions.js";
import {
  applyDimensionDerivations,
  derivedDimensionFields,
  type DimensionDerivationSources,
} from "./dimension-derive.js";
import { validateDimensionValue } from "./dimension-schemas.js";
import {
  DIMENSION_MAX_TRANSITION_EXPR_DEPTH,
  childTransitionExprs,
  crossDimensionDependencies,
  pathsOverlap,
  topologicalOrderDimensions,
} from "./dimension-transition-schemas.js";
import type {
  DimensionRecord,
  DimensionTransition,
  DimensionTransitionCondition,
  DimensionTransitionExpr,
  DimensionTransitionRef,
  DimensionTransitionState,
  DimensionUpdate,
  DimensionValueSchema,
  WorldDimensionDefinition,
} from "./dimension-types.js";
import { dimensionsJsonEqual } from "./json-equal.js";
import type { JsonValue } from "./types.js";

export {
  DIMENSION_MAX_TRANSITIONS,
  DIMENSION_MAX_TRANSITION_ASSIGNMENTS,
  DIMENSION_MAX_TRANSITION_EXPR_DEPTH,
  DIMENSION_MAX_TRANSITION_EXPR_NODES,
  dimensionTransitionAssignmentSchema,
  dimensionTransitionConditionSchema,
  dimensionTransitionExprSchema,
  dimensionTransitionSchema,
  dimensionTransitionStateSchema,
  validateDimensionTransitions,
  validateWorldDimensionTransitionCycles,
  validateWorldDimensionTransitions,
} from "./dimension-transition-schemas.js";

const UNSAFE_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const FLOAT_SNAP_EPSILON = 1e-9;

function conditionUsesClock(
  condition: DimensionTransitionCondition | undefined,
): boolean {
  if (!condition) return false;
  if ("all" in condition) return condition.all.some(conditionUsesClock);
  if ("any" in condition) return condition.any.some(conditionUsesClock);
  if ("not" in condition) return conditionUsesClock(condition.not);
  return "clock" in condition && condition.clock !== undefined;
}

function exprUsesClock(expr: DimensionTransitionExpr): boolean {
  if (expr === null || typeof expr !== "object") return false;
  if ("ref" in expr) return "clock" in expr.ref && expr.ref.clock !== undefined;
  return childTransitionExprs(expr).some(exprUsesClock);
}

function transitionsUseClock(
  transitions: readonly DimensionTransition[],
): boolean {
  return transitions.some(
    (transition) =>
      conditionUsesClock(transition.when) ||
      transition.set.some((assignment) => exprUsesClock(assignment.value)),
  );
}

// ── Runtime Evaluation ─────────────────────────────────────────

export interface DimensionTransitionSources extends DimensionDerivationSources {
  /** Pre-turn values of dimensions (before tracker updates), for `{ prev }` refs. */
  readonly prevValues?: Readonly<Record<string, JsonValue>>;
}

interface EvalContext {
  readonly dimensionId: string;
  readonly workingValues: Readonly<Record<string, JsonValue>>;
  readonly selfValue: JsonValue;
  readonly prevValue: JsonValue;
  readonly clockElapsed: number | undefined;
  readonly clockDelta: number | undefined;
  readonly remainders: Record<string, number>;
}

function resolveRefLookup(ref: DimensionTransitionRef, ctx: EvalContext) {
  if ("clock" in ref && ref.clock !== undefined) {
    const val =
      ref.clock === "elapsedSinceStart" ? ctx.clockElapsed : ctx.clockDelta;
    if (val === undefined || !Number.isFinite(val)) {
      return {
        containerAvailable: false as const,
        reason: "clock unavailable",
      };
    }
    return {
      containerAvailable: true as const,
      found: true as const,
      value: val,
    };
  }
  if ("self" in ref && ref.self !== undefined) {
    const path = ref.self === true ? ref.path : ref.self;
    return readConditionPathStrict(ctx.selfValue, path);
  }
  if ("prev" in ref && ref.prev !== undefined) {
    const path = ref.prev === true ? ref.path : ref.prev;
    return readConditionPathStrict(ctx.prevValue, path);
  }
  if ("dimension" in ref && typeof ref.dimension === "string") {
    if (!Object.hasOwn(ctx.workingValues, ref.dimension)) {
      return {
        containerAvailable: false as const,
        reason: `unknown dimension: ${ref.dimension}`,
      };
    }
    return readConditionPathStrict(ctx.workingValues[ref.dimension], ref.path);
  }
  return { containerAvailable: false as const, reason: "invalid reference" };
}

function evaluateTransitionCondition(
  condition: DimensionTransitionCondition,
  ctx: EvalContext,
): ConditionStatus3 {
  const { status } = evaluateConditionTree3(condition, (leaf) => {
    const operator = conditionOperatorOf(leaf);
    if (!operator) return "undecided";
    const lookup = resolveRefLookup(
      leaf as unknown as DimensionTransitionRef,
      ctx,
    );
    return compareCondition3(operator, lookup, leaf[operator]);
  });
  return status;
}

type ExprResult =
  | { readonly ok: true; readonly value: JsonValue }
  | { readonly ok: false };

const FAIL: ExprResult = { ok: false };

function snapNearInteger(n: number): number {
  const rounded = Math.round(n);
  return Math.abs(n - rounded) <= FLOAT_SNAP_EPSILON ? rounded : n;
}

function cleanZero(n: number): number {
  return Object.is(n, -0) || Math.abs(n) <= FLOAT_SNAP_EPSILON ? 0 : n;
}

function evaluateExpr(
  expr: DimensionTransitionExpr,
  ctx: EvalContext,
  depth = 0,
): ExprResult {
  if (depth > DIMENSION_MAX_TRANSITION_EXPR_DEPTH) return FAIL;
  if (expr === null || typeof expr === "boolean" || typeof expr === "string")
    return { ok: true, value: expr };
  if (typeof expr === "number")
    return Number.isFinite(expr) ? { ok: true, value: cleanZero(expr) } : FAIL;

  if ("ref" in expr) {
    const lookup = resolveRefLookup(expr.ref, ctx);
    if (
      !lookup.containerAvailable ||
      !lookup.found ||
      lookup.value === undefined
    )
      return FAIL;
    if (typeof lookup.value === "number" && !Number.isFinite(lookup.value))
      return FAIL;
    return { ok: true, value: lookup.value as JsonValue };
  }

  const evalNumber = (node: DimensionTransitionExpr): number | undefined => {
    const res = evaluateExpr(node, ctx, depth + 1);
    if (!res.ok || typeof res.value !== "number" || !Number.isFinite(res.value))
      return undefined;
    return res.value;
  };

  if ("add" in expr) {
    const a = evalNumber(expr.add[0]);
    const b = evalNumber(expr.add[1]);
    if (a === undefined || b === undefined) return FAIL;
    const out = a + b;
    return Number.isFinite(out) ? { ok: true, value: cleanZero(out) } : FAIL;
  }
  if ("sub" in expr) {
    const a = evalNumber(expr.sub[0]);
    const b = evalNumber(expr.sub[1]);
    if (a === undefined || b === undefined) return FAIL;
    const out = a - b;
    return Number.isFinite(out) ? { ok: true, value: cleanZero(out) } : FAIL;
  }
  if ("mul" in expr) {
    const a = evalNumber(expr.mul[0]);
    const b = evalNumber(expr.mul[1]);
    if (a === undefined || b === undefined) return FAIL;
    const out = a * b;
    return Number.isFinite(out) ? { ok: true, value: cleanZero(out) } : FAIL;
  }
  if ("div" in expr) {
    const a = evalNumber(expr.div[0]);
    const b = evalNumber(expr.div[1]);
    if (a === undefined || b === undefined || b === 0) return FAIL;
    const out = a / b;
    return Number.isFinite(out) ? { ok: true, value: cleanZero(out) } : FAIL;
  }
  if ("min" in expr) {
    let best = Infinity;
    for (const child of expr.min) {
      const val = evalNumber(child);
      if (val === undefined) return FAIL;
      if (val < best) best = val;
    }
    return Number.isFinite(best) ? { ok: true, value: cleanZero(best) } : FAIL;
  }
  if ("max" in expr) {
    let best = -Infinity;
    for (const child of expr.max) {
      const val = evalNumber(child);
      if (val === undefined) return FAIL;
      if (val > best) best = val;
    }
    return Number.isFinite(best) ? { ok: true, value: cleanZero(best) } : FAIL;
  }
  if ("sum" in expr) {
    let total = 0;
    for (const child of expr.sum) {
      const val = evalNumber(child);
      if (val === undefined) return FAIL;
      total += val;
    }
    return Number.isFinite(total)
      ? { ok: true, value: cleanZero(total) }
      : FAIL;
  }
  if ("clamp" in expr) {
    const val = evalNumber(expr.clamp.value);
    if (
      val === undefined ||
      !Number.isFinite(expr.clamp.min) ||
      !Number.isFinite(expr.clamp.max) ||
      expr.clamp.min > expr.clamp.max
    )
      return FAIL;
    const out = Math.min(expr.clamp.max, Math.max(expr.clamp.min, val));
    return { ok: true, value: cleanZero(out) };
  }
  if ("round" in expr) {
    const val = evalNumber(expr.round);
    return val === undefined
      ? FAIL
      : { ok: true, value: cleanZero(Math.round(val)) };
  }
  if ("floor" in expr) {
    const val = evalNumber(expr.floor);
    return val === undefined
      ? FAIL
      : { ok: true, value: cleanZero(Math.floor(val)) };
  }
  if ("ceil" in expr) {
    const val = evalNumber(expr.ceil);
    return val === undefined
      ? FAIL
      : { ok: true, value: cleanZero(Math.ceil(val)) };
  }
  if ("trunc" in expr) {
    const val = evalNumber(expr.trunc);
    return val === undefined
      ? FAIL
      : { ok: true, value: cleanZero(Math.trunc(val)) };
  }
  if ("match" in expr) {
    const target = evaluateExpr(expr.match.value, ctx, depth + 1);
    if (!target.ok) return FAIL;
    if (target.value !== null && typeof target.value === "object") return FAIL;
    const key = String(target.value);
    if (!UNSAFE_KEYS.has(key) && Object.hasOwn(expr.match.cases, key)) {
      return { ok: true, value: expr.match.cases[key]! };
    }
    if (
      Object.hasOwn(expr.match, "default") &&
      expr.match.default !== undefined
    ) {
      return { ok: true, value: expr.match.default };
    }
    return FAIL;
  }
  if ("applyRate" in expr) {
    const base = evalNumber(expr.applyRate.base);
    const delta = evalNumber(expr.applyRate.delta);
    if (base === undefined || delta === undefined) return FAIL;
    const key = expr.applyRate.remainderKey;
    if (UNSAFE_KEYS.has(key)) return FAIL;
    const prevRem =
      Object.hasOwn(ctx.remainders, key) && Number.isFinite(ctx.remainders[key])
        ? ctx.remainders[key]!
        : 0;
    const totalDelta = snapNearInteger(delta + prevRem);
    if (!Number.isFinite(totalDelta)) return FAIL;
    const step = cleanZero(Math.trunc(totalDelta));
    let nextRem = cleanZero(totalDelta - step);
    if (nextRem !== 0) {
      nextRem = cleanZero(Number(nextRem.toFixed(12)));
    }
    const unclamped = base + step;
    const clamped = Math.min(
      expr.applyRate.max ?? Infinity,
      Math.max(expr.applyRate.min ?? -Infinity, unclamped),
    );
    if (!Number.isFinite(clamped)) return FAIL;
    ctx.remainders[key] = clamped !== unclamped ? 0 : nextRem;
    return { ok: true, value: cleanZero(clamped) };
  }
  return FAIL;
}

type JsonObject = { [key: string]: JsonValue };

const isPlainObject = (value: unknown): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function writeFixedPath(
  root: JsonValue,
  path: readonly string[],
  value: JsonValue,
): { readonly ok: true; readonly value: JsonValue } | { readonly ok: false } {
  if (path.length === 0) return { ok: true, value: structuredClone(value) };
  let cursor: JsonValue = root;
  for (let i = 0; i < path.length - 1; i++) {
    const seg = path[i]!;
    if (
      !isPlainObject(cursor) ||
      UNSAFE_KEYS.has(seg) ||
      !Object.hasOwn(cursor, seg)
    )
      return { ok: false };
    cursor = cursor[seg]!;
  }
  const leaf = path[path.length - 1]!;
  if (!isPlainObject(cursor) || UNSAFE_KEYS.has(leaf)) return { ok: false };
  (cursor as JsonObject)[leaf] = structuredClone(value);
  return { ok: true, value: root };
}

/**
 * Evaluate `x-derive` fields and embedded `transitions` across all dimension
 * records in topological order, returning atomic `DimensionUpdate` entries
 * (including updated `transitionState` when applicable).
 */
export function applyDimensionTransitions(
  records: Readonly<Record<string, DimensionRecord>>,
  sources: DimensionTransitionSources = {},
): readonly DimensionUpdate[] {
  const ids = Object.keys(records);
  if (ids.length === 0) return [];
  const { order } = topologicalOrderDimensions(ids, (id) =>
    crossDimensionDependencies(records[id]?.definition.transitions),
  );

  const hasFiniteClock =
    sources.clock !== undefined &&
    typeof sources.clock.elapsedSinceStart === "number" &&
    Number.isFinite(sources.clock.elapsedSinceStart);
  const elapsedSinceStart = hasFiniteClock
    ? sources.clock!.elapsedSinceStart
    : undefined;

  const workingValues: Record<string, JsonValue> = Object.fromEntries(
    ids.map((id) => [id, structuredClone(records[id]!.value)]),
  );
  const updates: DimensionUpdate[] = [];

  for (const id of order) {
    const record = records[id]!;
    const { definition } = record;
    let currentValue = structuredClone(record.value);

    if (hasFiniteClock) {
      currentValue = applyDimensionDerivations(
        definition.schema,
        currentValue,
        { clock: { elapsedSinceStart: elapsedSinceStart! } },
      );
    }
    workingValues[id] = currentValue;

    const transitions = definition.transitions;
    let nextTransitionState: DimensionTransitionState | undefined =
      record.transitionState;

    if (transitions && transitions.length > 0) {
      const prevElapsed = record.transitionState?.lastElapsed ?? 0;
      const clockDelta =
        elapsedSinceStart !== undefined
          ? Math.max(0, elapsedSinceStart - prevElapsed)
          : undefined;
      let workingRemainders: Record<string, number> = {
        ...(record.transitionState?.remainders ?? {}),
      };
      const prevValue = sources.prevValues?.[id] ?? record.value;

      for (const transition of transitions) {
        const evalCtxBase: EvalContext = {
          dimensionId: id,
          workingValues,
          selfValue: currentValue,
          prevValue,
          clockElapsed: elapsedSinceStart,
          clockDelta,
          remainders: { ...workingRemainders },
        };

        if (transition.when !== undefined) {
          const status = evaluateTransitionCondition(
            transition.when,
            evalCtxBase,
          );
          if (status !== "true") continue;
        }

        const evaluated: { path: readonly string[]; value: JsonValue }[] = [];
        let failed = false;
        for (const assignment of transition.set) {
          const res = evaluateExpr(assignment.value, evalCtxBase, 0);
          if (!res.ok) {
            failed = true;
            break;
          }
          evaluated.push({ path: assignment.path, value: res.value });
        }
        if (failed) continue;

        let candidateValue = structuredClone(currentValue);
        for (const item of evaluated) {
          const written = writeFixedPath(candidateValue, item.path, item.value);
          if (!written.ok) {
            failed = true;
            break;
          }
          candidateValue = written.value;
        }
        if (failed) continue;

        const issues = validateDimensionValue(
          definition.schema,
          candidateValue,
          { localized: "resolved" },
        );
        if (issues.length > 0) continue;

        currentValue = candidateValue;
        workingRemainders = evalCtxBase.remainders;
      }

      workingValues[id] = currentValue;

      const usesClock = transitionsUseClock(transitions);
      const nextLastElapsed =
        usesClock &&
        elapsedSinceStart !== undefined &&
        elapsedSinceStart > prevElapsed
          ? elapsedSinceStart
          : record.transitionState?.lastElapsed;
      const hasRemainders = Object.keys(workingRemainders).length > 0;

      if (nextLastElapsed !== undefined || hasRemainders) {
        nextTransitionState = {
          ...(nextLastElapsed !== undefined
            ? { lastElapsed: nextLastElapsed }
            : {}),
          ...(hasRemainders ? { remainders: workingRemainders } : {}),
        };
      }
    }

    const finalIssues = validateDimensionValue(
      definition.schema,
      currentValue,
      { localized: "resolved" },
    );
    if (finalIssues.length > 0) {
      workingValues[id] = structuredClone(record.value);
      continue;
    }

    const valueChanged = !dimensionsJsonEqual(currentValue, record.value);
    const stateChanged = !dimensionsJsonEqual(
      nextTransitionState,
      record.transitionState,
    );
    if (valueChanged || stateChanged) {
      updates.push({
        id,
        expectedVersion: record.version,
        value: currentValue,
        ...(nextTransitionState !== undefined
          ? { transitionState: nextTransitionState }
          : {}),
      });
    }
  }

  return updates;
}

// ── Tracker Read-Only Stripping for Unconditionally Computed Fields ──

function exprReadsSelfPath(
  expr: DimensionTransitionExpr,
  targetPath: readonly string[],
): boolean {
  if (expr === null || typeof expr !== "object") return false;
  if ("ref" in expr) {
    if ("self" in expr.ref && expr.ref.self !== undefined) {
      const pathInput = expr.ref.self === true ? expr.ref.path : expr.ref.self;
      const parsed = parseConditionPath(pathInput);
      if (!parsed.ok) return true;
      const segs = parsed.segments.map(String);
      return pathsOverlap(segs, targetPath);
    }
    return false;
  }
  return childTransitionExprs(expr).some((child) =>
    exprReadsSelfPath(child, targetPath),
  );
}

/**
 * Fixed property paths overwritten unconditionally by `transitions` (no `when`
 * guard and expression does not depend on `self` at that path).
 */
export function unconditionallyComputedTransitionPaths(
  definition: Pick<WorldDimensionDefinition, "schema" | "transitions">,
): readonly (readonly string[])[] {
  const paths: (readonly string[])[] = [];
  for (const transition of definition.transitions ?? []) {
    if (transition.when !== undefined) continue;
    for (const assignment of transition.set) {
      if (exprReadsSelfPath(assignment.value, assignment.path)) continue;
      if (!paths.some((p) => pathsOverlap(p, assignment.path))) {
        paths.push(assignment.path);
      }
    }
  }
  return paths;
}

function allComputedPaths(
  definition: Pick<WorldDimensionDefinition, "schema" | "transitions">,
): readonly (readonly string[])[] {
  return [
    ...derivedDimensionFields(definition.schema).map((f) => f.path),
    ...unconditionallyComputedTransitionPaths(definition),
  ];
}

function isPathComputed(
  path: readonly string[],
  computed: readonly (readonly string[])[],
): boolean {
  return computed.some(
    (entry) =>
      entry.length <= path.length &&
      entry.every((seg, idx) => seg === path[idx]),
  );
}

/**
 * Schema without `x-derive` fields or unconditionally computed transition
 * fields, so the tracker never attempts to write code-owned values.
 */
export function dimensionSchemaWithoutComputed(
  definition: Pick<WorldDimensionDefinition, "schema" | "transitions">,
): DimensionValueSchema | undefined {
  const computed = allComputedPaths(definition);
  const strip = (
    node: DimensionValueSchema,
    path: readonly string[],
  ): DimensionValueSchema | undefined => {
    if (isPathComputed(path, computed)) return undefined;
    if (!node.properties) return node;
    const properties: Record<string, DimensionValueSchema> = {};
    for (const [key, child] of Object.entries(node.properties)) {
      const kept = strip(child, [...path, key]);
      if (kept) properties[key] = kept;
    }
    return {
      ...node,
      properties,
      ...(node.required
        ? {
            required: node.required.filter((key) =>
              Object.hasOwn(properties, key),
            ),
          }
        : {}),
    };
  };
  return strip(definition.schema, []);
}

/** Value without `x-derive` or unconditionally computed transition fields. */
export function dimensionValueWithoutComputed(
  definition: Pick<WorldDimensionDefinition, "schema" | "transitions">,
  value: JsonValue,
): JsonValue {
  const computed = allComputedPaths(definition);
  const strip = (
    node: DimensionValueSchema,
    input: JsonValue,
    path: readonly string[],
  ): JsonValue => {
    if (!node.properties || !isPlainObject(input)) return input;
    const next: JsonObject = {};
    for (const [key, item] of Object.entries(input)) {
      const childPath = [...path, key];
      if (isPathComputed(childPath, computed)) continue;
      const child = Object.hasOwn(node.properties, key)
        ? node.properties[key]
        : undefined;
      next[key] = child ? strip(child, item, childPath) : item;
    }
    return next;
  };
  return strip(definition.schema, value, []);
}

/** Preserve `x-derive` and unconditionally computed transition fields against tracker writes. */
export function keepComputedDimensionFields(
  definition: Pick<WorldDimensionDefinition, "schema" | "transitions">,
  written: JsonValue,
  current: JsonValue,
): JsonValue {
  let next = structuredClone(written);
  for (const path of allComputedPaths(definition)) {
    const lookup = readConditionPathStrict(current, path);
    if (!lookup.containerAvailable || !lookup.found) continue;
    const updated = writeFixedPath(next, path, lookup.value as JsonValue);
    if (updated.ok) next = updated.value;
  }
  return next;
}
