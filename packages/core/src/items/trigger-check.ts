/**
 * Target resolution and comparison checking helpers for triggers.
 */
import { formatRef, parseRef } from "../refs.js";
import type {
  Ability,
  Comparison,
  Item,
  Json,
  Resolution,
  StateItem,
  ValueSpec,
} from "../types.js";
import { misfit } from "../values.js";
import { didYouMean, findNearNames, formatDidYouMean } from "./near.js";

export interface TriggerResolveContext {
  readonly items: ReadonlyMap<string, Item>;
  readonly abilities: ReadonlyMap<string, Ability>;
  readonly uncheckedCodePackages: ReadonlySet<string>;
  readonly resolve: (name: string, from?: string) => Resolution;
  readonly resolveAbility: (name: string, from?: string) => Resolution;
}

export type TriggerErrorSink = (
  code: string,
  field: string,
  message: string,
  hint?: string,
  lineHint?: number,
) => void;

export interface ResolvedStateTarget {
  readonly ref: string;
  readonly state: StateItem;
  readonly spec: ValueSpec | undefined;
  readonly pathLength: number;
}

export function resolveStateTarget(
  rawState: string,
  from: string,
  allowWildcard: boolean,
  ctx: TriggerResolveContext,
  field: "when" | "do",
  lineHint: number | undefined,
  addError: TriggerErrorSink,
): ResolvedStateTarget | undefined {
  const parsed = parseRef(rawState);
  if (!parsed) {
    addError(
      "invalid-ref",
      field,
      `invalid state reference "${rawState}"`,
      undefined,
      lineHint,
    );
    return undefined;
  }
  const baseName = parsed.package
    ? `${parsed.package}#${parsed.id}`
    : parsed.id;
  const res = ctx.resolve(baseName, from);
  if (!res.ok) {
    const hint =
      res.reason === "ambiguous"
        ? `use a full name: ${res.candidates.join(", ")}`
        : typedHint(baseName, from, ctx.items, "state", res.candidates);
    addError(
      res.reason === "ambiguous" ? "ambiguous-ref" : "unknown-ref",
      field,
      res.reason === "ambiguous"
        ? `state "${baseName}" is ambiguous`
        : `unknown state "${baseName}"`,
      hint,
      lineHint,
    );
    return undefined;
  }

  const target = ctx.items.get(res.ref)!;
  if (target.type !== "state") {
    addError(
      "not-a-state",
      field,
      `"${baseName}" is a ${target.type}, not a state`,
      undefined,
      lineHint,
    );
    return undefined;
  }

  const keyRes = resolveCharacterKey(
    target,
    baseName,
    parsed.key,
    from,
    allowWildcard,
    ctx,
    field,
    lineHint,
    addError,
  );
  if (!keyRes.ok) return undefined;

  let spec: ValueSpec | undefined = target.spec;
  for (const seg of parsed.path) {
    if (!spec) break;
    if (spec.kind !== "record") {
      addError(
        "invalid-path",
        field,
        `state "${target.ref}" is ${spec.kind} and has no field ".${seg}"`,
        undefined,
        lineHint,
      );
      return undefined;
    }
    if (!spec.fields) {
      spec = undefined;
      break;
    }
    if (!Object.hasOwn(spec.fields, seg)) {
      addError(
        "unknown-field",
        field,
        `state "${target.ref}" has no field "${seg}"`,
        didYouMean(seg, Object.keys(spec.fields)),
        lineHint,
      );
      return undefined;
    }
    spec = spec.fields[seg]!.spec;
  }

  return {
    ref: formatRef({
      package: target.package,
      id: target.id,
      ...(keyRes.key !== undefined ? { key: keyRes.key } : {}),
      path: parsed.path,
    }),
    state: target,
    spec,
    pathLength: parsed.path.length,
  };
}

function resolveCharacterKey(
  target: StateItem,
  baseName: string,
  rawKey: string | undefined,
  from: string,
  allowWildcard: boolean,
  ctx: TriggerResolveContext,
  field: "when" | "do",
  lineHint: number | undefined,
  addError: TriggerErrorSink,
): { readonly ok: true; readonly key?: string } | { readonly ok: false } {
  if (target.each !== "character") {
    if (rawKey !== undefined) {
      addError(
        "unexpected-key",
        field,
        `state "${target.ref}" is not per character and cannot take [${rawKey}]`,
        undefined,
        lineHint,
      );
      return { ok: false };
    }
    return { ok: true };
  }

  if (rawKey === undefined) {
    addError(
      "missing-character-key",
      field,
      `state "${target.ref}" is per character and needs [character]`,
      allowWildcard
        ? `write ${baseName}[character] or ${baseName}[*]`
        : `write ${baseName}[character]`,
      lineHint,
    );
    return { ok: false };
  }
  if (rawKey === "*") {
    if (!allowWildcard) {
      addError(
        "wildcard-not-allowed",
        field,
        `cannot use [*] on "${target.ref}" in "${field}"; name a specific character`,
        undefined,
        lineHint,
      );
      return { ok: false };
    }
    return { ok: true, key: "*" };
  }

  const charRef = parseRef(rawKey);
  if (!charRef || charRef.key !== undefined || charRef.path.length > 0) {
    addError(
      "invalid-ref",
      field,
      `invalid character reference "${rawKey}"`,
      undefined,
      lineHint,
    );
    return { ok: false };
  }
  const charRes = ctx.resolve(rawKey, from);
  if (!charRes.ok) {
    const hint =
      charRes.reason === "ambiguous"
        ? `use a full name: ${charRes.candidates.join(", ")}`
        : typedHint(rawKey, from, ctx.items, "character", charRes.candidates);
    addError(
      charRes.reason === "ambiguous" ? "ambiguous-ref" : "unknown-ref",
      field,
      charRes.reason === "ambiguous"
        ? `character "${rawKey}" is ambiguous`
        : `unknown character "${rawKey}"`,
      hint,
      lineHint,
    );
    return { ok: false };
  }
  const charItem = ctx.items.get(charRes.ref)!;
  if (charItem.type !== "character") {
    addError(
      "not-a-character",
      field,
      `"${rawKey}" is a ${charItem.type}, not a character`,
      undefined,
      lineHint,
    );
    return { ok: false };
  }
  return { ok: true, key: charItem.ref };
}

export function validateComparison(
  test: Comparison,
  spec: ValueSpec,
  nullable: boolean,
  label: string,
  lineHint: number | undefined,
  addError: TriggerErrorSink,
): void {
  if (test.min !== undefined || test.max !== undefined) {
    if (spec.kind !== "number") {
      addError(
        "incompatible-comparison",
        "when",
        `"min"/"max" cannot compare ${spec.kind} state "${label}"`,
        undefined,
        lineHint,
      );
    } else {
      if (
        test.min !== undefined &&
        spec.max !== undefined &&
        test.min > spec.max
      )
        addError(
          "incompatible-comparison",
          "when",
          `min ${test.min} can never hold for "${label}" (max is ${spec.max})`,
          undefined,
          lineHint,
        );
      if (
        test.max !== undefined &&
        spec.min !== undefined &&
        test.max < spec.min
      )
        addError(
          "incompatible-comparison",
          "when",
          `max ${test.max} can never hold for "${label}" (min is ${spec.min})`,
          undefined,
          lineHint,
        );
    }
  }

  const checkEqual = (val: Json, op: string): void => {
    if (val === null && nullable) return;
    const reason = misfit(spec, val);
    if (!reason) return;
    const hint =
      spec.kind === "text" && spec.options && typeof val === "string"
        ? didYouMean(val, spec.options)
        : undefined;
    addError(
      "incompatible-comparison",
      "when",
      `"${op}" value for "${label}" ${reason}`,
      hint,
      lineHint,
    );
  };

  if (test.is !== undefined) checkEqual(test.is, "is");
  if (test.not !== undefined) checkEqual(test.not, "not");
  if (test.in !== undefined) {
    for (const entry of test.in) checkEqual(entry, "in");
  }

  if (test.has !== undefined) {
    if (spec.kind !== "list" && spec.kind !== "record") {
      addError(
        "incompatible-comparison",
        "when",
        `"has" requires a list or record, but "${label}" is ${spec.kind}`,
        undefined,
        lineHint,
      );
    } else if (spec.kind === "record") {
      if (typeof test.has !== "string") {
        addError(
          "incompatible-comparison",
          "when",
          `"has" on record "${label}" must be a field name`,
          undefined,
          lineHint,
        );
      } else if (spec.fields && !Object.hasOwn(spec.fields, test.has)) {
        addError(
          "incompatible-comparison",
          "when",
          `record "${label}" has no field "${test.has}"`,
          didYouMean(test.has, Object.keys(spec.fields)),
          lineHint,
        );
      }
    }
  }
}

function typedHint(
  query: string,
  from: string,
  items: ReadonlyMap<string, Item>,
  type: "state" | "character",
  fallback: readonly string[],
): string | undefined {
  const typed = [...items.values()]
    .filter((item) => item.type === type)
    .sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
  const hasPkg = query.includes("#");
  const pool = typed.map((item) => (hasPkg ? item.ref : item.id));
  const near = findNearNames(query, pool, 3);
  if (near.length === 0) return formatDidYouMean(fallback);
  if (hasPkg) return formatDidYouMean(near);
  const refs = near.map((id) => {
    const own = typed.find((item) => item.package === from && item.id === id);
    if (own) return own.ref;
    const anyMatch = typed.find((item) => item.id === id);
    return anyMatch ? anyMatch.ref : id;
  });
  return formatDidYouMean(refs);
}
