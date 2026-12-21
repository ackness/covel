import { z } from "zod";
import {
  CONDITION_OPERATORS,
  CONDITION_TREE_MAX_DEPTH,
  CONDITION_TREE_MAX_NODES,
  conditionOperatorOf,
  parseConditionPath,
} from "./conditions.js";
import { derivedDimensionFields } from "./dimension-derive.js";
import type {
  DimensionTransition,
  DimensionTransitionCondition,
  DimensionTransitionExpr,
  DimensionTransitionPathInput,
  DimensionTransitionRef,
  DimensionTransitionState,
  DimensionValueSchema,
  WorldDimensions,
} from "./dimension-types.js";

export const DIMENSION_MAX_TRANSITIONS = 16;
export const DIMENSION_MAX_TRANSITION_ASSIGNMENTS = 16;
export const DIMENSION_MAX_TRANSITION_EXPR_NODES = 64;
export const DIMENSION_MAX_TRANSITION_EXPR_DEPTH = 8;

export interface DimensionTransitionIssue {
  readonly path: readonly (string | number)[];
  readonly message: string;
}

const UNSAFE_KEYS = new Set(["__proto__", "prototype", "constructor"]);

const safeDimensionIdSchema = z
  .string()
  .regex(/^[a-z][a-zA-Z0-9_-]{0,63}$/)
  .refine((id) => !UNSAFE_KEYS.has(id), { message: "Unsafe dimension ID" });

const transitionIdSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_-]{0,63}$/)
  .refine((id) => !UNSAFE_KEYS.has(id), { message: "Unsafe transition ID" });

const remainderKeySchema = z
  .string()
  .regex(/^[a-zA-Z0-9_-]{1,64}$/)
  .refine((key) => !UNSAFE_KEYS.has(key), { message: "Unsafe remainder key" });

const transitionTextSchema = z.union([
  z.string(),
  z.record(z.string(), z.string()),
]);

const finiteNumberSchema = z
  .number()
  .refine((n) => Number.isFinite(n), { message: "Number must be finite" });

const transitionLiteralSchema = z.union([
  z.string(),
  finiteNumberSchema,
  z.boolean(),
  z.null(),
]);

const pathInputSchema: z.ZodType<DimensionTransitionPathInput> = z
  .union([
    z.string().min(1),
    z.array(z.union([z.string().min(1), z.number().int().nonnegative()])),
  ])
  .superRefine((value, ctx) => {
    const parsed = parseConditionPath(value);
    if (!parsed.ok) {
      ctx.addIssue({ code: "custom", message: parsed.reason });
    }
  });

const fixedPropertyPathSchema = z
  .array(
    z
      .string()
      .min(1)
      .refine((seg) => !UNSAFE_KEYS.has(seg), {
        message: "Forbidden property segment",
      }),
  )
  .max(16);

const clockFieldSchema = z.enum(["elapsedSinceStart", "deltaElapsed"]);

const refBaseSchema = z
  .strictObject({
    dimension: safeDimensionIdSchema.optional(),
    self: z.union([z.literal(true), pathInputSchema]).optional(),
    prev: z.union([z.literal(true), pathInputSchema]).optional(),
    clock: clockFieldSchema.optional(),
    path: pathInputSchema.optional(),
  })
  .superRefine((ref, ctx) => {
    const sources = [
      ref.dimension !== undefined,
      ref.self !== undefined,
      ref.prev !== undefined,
      ref.clock !== undefined,
    ].filter(Boolean).length;
    if (sources !== 1) {
      ctx.addIssue({
        code: "custom",
        message:
          "Reference must name exactly one source: dimension, self, prev, or clock",
      });
      return;
    }
    if (ref.clock !== undefined && ref.path !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["path"],
        message: "clock reference cannot specify path",
      });
    }
    if (ref.self !== undefined && ref.self !== true && ref.path !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["path"],
        message: "Specify path either on self or in path, not both",
      });
    }
    if (ref.prev !== undefined && ref.prev !== true && ref.path !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["path"],
        message: "Specify path either on prev or in path, not both",
      });
    }
  });

const transitionConditionLeafSchema = z
  .strictObject({
    dimension: safeDimensionIdSchema.optional(),
    self: z.union([z.literal(true), pathInputSchema]).optional(),
    prev: z.union([z.literal(true), pathInputSchema]).optional(),
    clock: clockFieldSchema.optional(),
    path: pathInputSchema.optional(),
    equals: z.unknown().optional(),
    notEquals: z.unknown().optional(),
    in: z.array(z.unknown()).optional(),
    gte: finiteNumberSchema.optional(),
    gt: finiteNumberSchema.optional(),
    lte: finiteNumberSchema.optional(),
    lt: finiteNumberSchema.optional(),
    exists: z.boolean().optional(),
  })
  .superRefine((leaf, ctx) => {
    const sources = [
      leaf.dimension !== undefined,
      leaf.self !== undefined,
      leaf.prev !== undefined,
      leaf.clock !== undefined,
    ].filter(Boolean).length;
    if (sources !== 1) {
      ctx.addIssue({
        code: "custom",
        message:
          "Condition leaf must name exactly one source: dimension, self, prev, or clock",
      });
    }
    if (leaf.clock !== undefined && leaf.path !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["path"],
        message: "clock condition cannot specify path",
      });
    }
    if (
      leaf.self !== undefined &&
      leaf.self !== true &&
      leaf.path !== undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["path"],
        message: "Specify path either on self or in path, not both",
      });
    }
    if (
      leaf.prev !== undefined &&
      leaf.prev !== true &&
      leaf.path !== undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["path"],
        message: "Specify path either on prev or in path, not both",
      });
    }
    const op = conditionOperatorOf(leaf as Record<string, unknown>);
    if (!op) {
      ctx.addIssue({
        code: "custom",
        message: `Condition leaf must specify exactly one operator (${CONDITION_OPERATORS.join(", ")})`,
      });
    }
  });

const recursiveTransitionConditionSchema: z.ZodType<DimensionTransitionCondition> =
  z.lazy(() =>
    z.union([
      z.strictObject({
        all: z.array(recursiveTransitionConditionSchema).min(1),
      }),
      z.strictObject({
        any: z.array(recursiveTransitionConditionSchema).min(1),
      }),
      z.strictObject({
        not: recursiveTransitionConditionSchema,
      }),
      transitionConditionLeafSchema as z.ZodType<DimensionTransitionCondition>,
    ]),
  );

function checkConditionBounds(
  condition: DimensionTransitionCondition,
): string | undefined {
  let nodes = 0;
  function visit(
    node: DimensionTransitionCondition,
    depth: number,
  ): string | undefined {
    if (depth > CONDITION_TREE_MAX_DEPTH)
      return `Transition condition exceeds maximum depth of ${CONDITION_TREE_MAX_DEPTH}`;
    if (++nodes > CONDITION_TREE_MAX_NODES)
      return `Transition condition exceeds maximum node count of ${CONDITION_TREE_MAX_NODES}`;
    if ("all" in node) {
      for (const child of node.all) {
        const err = visit(child, depth + 1);
        if (err) return err;
      }
      return undefined;
    }
    if ("any" in node) {
      for (const child of node.any) {
        const err = visit(child, depth + 1);
        if (err) return err;
      }
      return undefined;
    }
    if ("not" in node) return visit(node.not, depth + 1);
    return undefined;
  }
  return visit(condition, 0);
}

export const dimensionTransitionConditionSchema: z.ZodType<DimensionTransitionCondition> =
  recursiveTransitionConditionSchema.superRefine((cond, ctx) => {
    const error = checkConditionBounds(cond);
    if (error) ctx.addIssue({ code: "custom", message: error });
  });

const recursiveTransitionExprSchema: z.ZodType<DimensionTransitionExpr> = z.lazy(
  () =>
    z.union([
      transitionLiteralSchema,
      z.strictObject({
        ref: refBaseSchema as z.ZodType<DimensionTransitionRef>,
      }),
      z.strictObject({
        add: z.tuple([
          recursiveTransitionExprSchema,
          recursiveTransitionExprSchema,
        ]),
      }),
      z.strictObject({
        sub: z.tuple([
          recursiveTransitionExprSchema,
          recursiveTransitionExprSchema,
        ]),
      }),
      z.strictObject({
        mul: z.tuple([
          recursiveTransitionExprSchema,
          recursiveTransitionExprSchema,
        ]),
      }),
      z.strictObject({
        div: z
          .tuple([recursiveTransitionExprSchema, recursiveTransitionExprSchema])
          .refine((pair) => pair[1] !== 0, {
            message: "Division by literal zero is not allowed",
          }),
      }),
      z.strictObject({
        min: z.array(recursiveTransitionExprSchema).min(2),
      }),
      z.strictObject({
        max: z.array(recursiveTransitionExprSchema).min(2),
      }),
      z.strictObject({
        sum: z.array(recursiveTransitionExprSchema).min(1),
      }),
      z.strictObject({
        clamp: z
          .strictObject({
            value: recursiveTransitionExprSchema,
            min: finiteNumberSchema,
            max: finiteNumberSchema,
          })
          .refine((c) => c.min <= c.max, {
            message: "clamp min must not exceed max",
          }),
      }),
      z.strictObject({ round: recursiveTransitionExprSchema }),
      z.strictObject({ floor: recursiveTransitionExprSchema }),
      z.strictObject({ ceil: recursiveTransitionExprSchema }),
      z.strictObject({ trunc: recursiveTransitionExprSchema }),
      z.strictObject({
        match: z.strictObject({
          value: recursiveTransitionExprSchema,
          cases: z
            .record(z.string(), transitionLiteralSchema)
            .refine(
              (cases) =>
                Object.keys(cases).every((key) => !UNSAFE_KEYS.has(key)),
              { message: "Forbidden key in match cases" },
            ),
          default: transitionLiteralSchema.optional(),
        }),
      }),
      z.strictObject({
        applyRate: z
          .strictObject({
            base: recursiveTransitionExprSchema,
            delta: recursiveTransitionExprSchema,
            remainderKey: remainderKeySchema,
            min: finiteNumberSchema.optional(),
            max: finiteNumberSchema.optional(),
          })
          .refine(
            (r) => r.min === undefined || r.max === undefined || r.min <= r.max,
            { message: "applyRate min must not exceed max" },
          ),
      }),
    ]),
);

export function childTransitionExprs(
  expr: DimensionTransitionExpr,
): readonly DimensionTransitionExpr[] {
  if (expr === null || typeof expr !== "object") return [];
  if ("ref" in expr) return [];
  if ("add" in expr) return expr.add;
  if ("sub" in expr) return expr.sub;
  if ("mul" in expr) return expr.mul;
  if ("div" in expr) return expr.div;
  if ("min" in expr) return expr.min;
  if ("max" in expr) return expr.max;
  if ("sum" in expr) return expr.sum;
  if ("clamp" in expr) return [expr.clamp.value];
  if ("round" in expr) return [expr.round];
  if ("floor" in expr) return [expr.floor];
  if ("ceil" in expr) return [expr.ceil];
  if ("trunc" in expr) return [expr.trunc];
  if ("match" in expr) return [expr.match.value];
  if ("applyRate" in expr) return [expr.applyRate.base, expr.applyRate.delta];
  return [];
}

function checkExprBounds(expr: DimensionTransitionExpr): string | undefined {
  let nodes = 0;
  function visit(
    node: DimensionTransitionExpr,
    depth: number,
  ): string | undefined {
    if (depth > DIMENSION_MAX_TRANSITION_EXPR_DEPTH)
      return `Transition expression exceeds maximum depth of ${DIMENSION_MAX_TRANSITION_EXPR_DEPTH}`;
    if (++nodes > DIMENSION_MAX_TRANSITION_EXPR_NODES)
      return `Transition expression exceeds maximum node count of ${DIMENSION_MAX_TRANSITION_EXPR_NODES}`;
    for (const child of childTransitionExprs(node)) {
      const err = visit(child, depth + 1);
      if (err) return err;
    }
    return undefined;
  }
  return visit(expr, 0);
}

export const dimensionTransitionExprSchema: z.ZodType<DimensionTransitionExpr> =
  recursiveTransitionExprSchema.superRefine((expr, ctx) => {
    const error = checkExprBounds(expr);
    if (error) ctx.addIssue({ code: "custom", message: error });
  });

export const dimensionTransitionAssignmentSchema = z.strictObject({
  path: fixedPropertyPathSchema,
  value: dimensionTransitionExprSchema,
});

export const dimensionTransitionSchema: z.ZodType<DimensionTransition> =
  z.strictObject({
    id: transitionIdSchema,
    description: transitionTextSchema.optional(),
    when: dimensionTransitionConditionSchema.optional(),
    set: z
      .array(dimensionTransitionAssignmentSchema)
      .min(1)
      .max(DIMENSION_MAX_TRANSITION_ASSIGNMENTS),
  });

export const dimensionTransitionStateSchema: z.ZodType<DimensionTransitionState> =
  z.strictObject({
    lastElapsed: finiteNumberSchema.optional(),
    remainders: z
      .record(remainderKeySchema, finiteNumberSchema)
      .refine(
        (rec) => Object.keys(rec).every((key) => !UNSAFE_KEYS.has(key)),
        { message: "Forbidden key in transition remainders" },
      )
      .optional(),
  });

export function pathsOverlap(
  a: readonly string[],
  b: readonly string[],
): boolean {
  const minLen = Math.min(a.length, b.length);
  for (let i = 0; i < minLen; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function resolveFixedSchemaTarget(
  schema: DimensionValueSchema,
  path: readonly string[],
): DimensionValueSchema | undefined {
  let node: DimensionValueSchema = schema;
  for (const segment of path) {
    if (
      !node.properties ||
      !Object.hasOwn(node.properties, segment) ||
      UNSAFE_KEYS.has(segment)
    )
      return undefined;
    node = node.properties[segment]!;
  }
  return node;
}

function collectConditionDimensionRefs(
  condition: DimensionTransitionCondition | undefined,
  out: Set<string>,
): void {
  if (!condition) return;
  if ("all" in condition) {
    for (const child of condition.all) collectConditionDimensionRefs(child, out);
    return;
  }
  if ("any" in condition) {
    for (const child of condition.any) collectConditionDimensionRefs(child, out);
    return;
  }
  if ("not" in condition) {
    collectConditionDimensionRefs(condition.not, out);
    return;
  }
  if ("dimension" in condition && typeof condition.dimension === "string") {
    out.add(condition.dimension);
  }
}

function collectExprDimensionRefs(
  expr: DimensionTransitionExpr,
  out: Set<string>,
): void {
  if (expr === null || typeof expr !== "object") return;
  if ("ref" in expr) {
    if ("dimension" in expr.ref && typeof expr.ref.dimension === "string") {
      out.add(expr.ref.dimension);
    }
    return;
  }
  for (const child of childTransitionExprs(expr)) {
    collectExprDimensionRefs(child, out);
  }
}

export function crossDimensionDependencies(
  transitions: readonly DimensionTransition[] | undefined,
): Set<string> {
  const deps = new Set<string>();
  for (const transition of transitions ?? []) {
    collectConditionDimensionRefs(transition.when, deps);
    for (const assignment of transition.set) {
      collectExprDimensionRefs(assignment.value, deps);
    }
  }
  return deps;
}

export function topologicalOrderDimensions(
  ids: readonly string[],
  depsOf: (id: string) => ReadonlySet<string>,
): { readonly order: readonly string[]; readonly cyclic: readonly string[] } {
  const idSet = new Set(ids);
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const id of ids) {
    inDegree.set(id, 0);
    dependents.set(id, []);
  }
  for (const id of ids) {
    for (const dep of depsOf(id)) {
      if (dep === id || !idSet.has(dep)) continue;
      inDegree.set(id, (inDegree.get(id) ?? 0) + 1);
      dependents.get(dep)!.push(id);
    }
  }
  const ready = ids
    .filter((id) => inDegree.get(id) === 0)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const order: string[] = [];
  while (ready.length > 0) {
    const current = ready.shift()!;
    order.push(current);
    const nextReady: string[] = [];
    for (const dependent of dependents.get(current) ?? []) {
      const nextDeg = (inDegree.get(dependent) ?? 1) - 1;
      inDegree.set(dependent, nextDeg);
      if (nextDeg === 0) nextReady.push(dependent);
    }
    if (nextReady.length > 0) {
      ready.push(...nextReady);
      ready.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    }
  }
  const orderedSet = new Set(order);
  const cyclic = ids
    .filter((id) => !orderedSet.has(id))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return { order, cyclic };
}

/** Validate a single dimension's `transitions` against its schema and `x-derive` fields. */
export function validateDimensionTransitions(
  schema: DimensionValueSchema,
  transitions: readonly DimensionTransition[] | undefined,
): readonly DimensionTransitionIssue[] {
  if (!transitions || transitions.length === 0) return [];
  const issues: DimensionTransitionIssue[] = [];
  if (transitions.length > DIMENSION_MAX_TRANSITIONS) {
    issues.push({
      path: ["transitions"],
      message: `At most ${DIMENSION_MAX_TRANSITIONS} transitions are allowed per dimension`,
    });
  }
  const derivedPaths = derivedDimensionFields(schema).map((f) => f.path);
  const seenIds = new Set<string>();
  for (const [tIndex, transition] of transitions.entries()) {
    if (seenIds.has(transition.id)) {
      issues.push({
        path: ["transitions", tIndex, "id"],
        message: `Duplicate transition ID "${transition.id}"`,
      });
    } else {
      seenIds.add(transition.id);
    }
    const parsed = dimensionTransitionSchema.safeParse(transition);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        issues.push({
          path: [
            "transitions",
            tIndex,
            ...issue.path.map((p) => (typeof p === "symbol" ? String(p) : p)),
          ],
          message: issue.message,
        });
      }
      continue;
    }
    for (const [aIndex, assignment] of transition.set.entries()) {
      const target = resolveFixedSchemaTarget(schema, assignment.path);
      if (!target) {
        issues.push({
          path: ["transitions", tIndex, "set", aIndex, "path"],
          message: `Transition target path "${assignment.path.join(".")}" must resolve to a fixed property in schema.properties`,
        });
        continue;
      }
      if (derivedPaths.some((dp) => pathsOverlap(dp, assignment.path))) {
        issues.push({
          path: ["transitions", tIndex, "set", aIndex, "path"],
          message: `Transition target path "${assignment.path.join(".")}" overlaps an x-derive field`,
        });
      }
    }
  }
  return issues;
}

/** Check only cross-dimension transition cycles across a world dimension map. */
export function validateWorldDimensionTransitionCycles(
  dimensions: WorldDimensions,
): readonly DimensionTransitionIssue[] {
  const ids = Object.keys(dimensions);
  const { cyclic } = topologicalOrderDimensions(ids, (id) =>
    crossDimensionDependencies(dimensions[id]?.transitions),
  );
  if (cyclic.length === 0) return [];
  return cyclic.map((id) => ({
    path: [id, "transitions"],
    message: `Cyclic dimension transition dependency involving: ${cyclic.join(", ")}`,
  }));
}

/**
 * Validate every dimension's `transitions` (fixed schema targets, no `x-derive`
 * overlap, AST bounds) AND strict acyclicity across cross-dimension reads.
 */
export function validateWorldDimensionTransitions(
  dimensions: WorldDimensions,
): readonly DimensionTransitionIssue[] {
  const issues: DimensionTransitionIssue[] = [];
  for (const [id, definition] of Object.entries(dimensions)) {
    for (const issue of validateDimensionTransitions(
      definition.schema,
      definition.transitions,
    )) {
      issues.push({ path: [id, ...issue.path], message: issue.message });
    }
  }
  issues.push(...validateWorldDimensionTransitionCycles(dimensions));
  return issues;
}
