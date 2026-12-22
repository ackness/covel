/**
 * Library-time resolution of trigger `when` and `do`: expands names to full
 * refs, enforces `by: code` ownership and checks ability call inputs.
 */
import { parseRef } from "../refs.js";
import type {
  Condition,
  Json,
  Problem,
  TriggerAction,
  TriggerItem,
} from "../types.js";
import { misfit, misfitFields } from "../values.js";
import { ABILITY_NAME } from "./library-parts.js";
import { didYouMean, formatDidYouMean } from "./near.js";
import {
  resolveStateTarget,
  validateComparison,
  type TriggerErrorSink,
  type TriggerResolveContext,
} from "./trigger-check.js";
import { fieldLine, storedLines, type LineMap } from "./yaml-doc.js";

export function resolveTrigger(
  trigger: TriggerItem,
  ctx: TriggerResolveContext,
):
  | { readonly ok: true; readonly item: TriggerItem }
  | { readonly ok: false; readonly problems: readonly Problem[] } {
  const problems: Problem[] = [];
  const lines = storedLines(trigger);
  const addError: TriggerErrorSink = (code, field, message, hint, lineHint) => {
    const line = lineHint ?? fieldLine(trigger, field, trigger.source?.line);
    problems.push({
      level: "error",
      code,
      message,
      ...(hint ? { hint } : {}),
      package: trigger.package,
      ...(trigger.source?.file ? { file: trigger.source.file } : {}),
      ...(line !== undefined ? { line } : {}),
      item: trigger.id,
      field,
    });
  };

  const resolvedWhen =
    typeof trigger.when === "string"
      ? trigger.when
      : resolveCondition(trigger.when, trigger.package, ctx, lines, addError);

  const resolvedDo: TriggerAction[] = [];
  for (const action of trigger.do) {
    const next = resolveAction(action, trigger.package, ctx, lines, addError);
    if (next) resolvedDo.push(next);
  }

  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, item: { ...trigger, when: resolvedWhen, do: resolvedDo } };
}

function resolveCondition(
  cond: Condition,
  from: string,
  ctx: TriggerResolveContext,
  lines: LineMap | undefined,
  addError: TriggerErrorSink,
): Condition {
  if ("all" in cond)
    return {
      all: cond.all.map((sub) =>
        resolveCondition(sub, from, ctx, lines, addError),
      ),
    };
  if ("any" in cond)
    return {
      any: cond.any.map((sub) =>
        resolveCondition(sub, from, ctx, lines, addError),
      ),
    };
  if ("not" in cond)
    return { not: resolveCondition(cond.not, from, ctx, lines, addError) };

  const lineHint = findNestedLine(lines, "when", cond.state);
  if (cond.state === "turn") {
    validateComparison(
      cond.test,
      { kind: "number" },
      false,
      "turn",
      lineHint,
      addError,
    );
    return cond;
  }

  const resolved = resolveStateTarget(
    cond.state,
    from,
    true,
    ctx,
    "when",
    lineHint,
    addError,
  );
  if (!resolved) return cond;

  if (resolved.spec) {
    const nullable =
      resolved.state.initial === null && resolved.pathLength === 0;
    validateComparison(
      cond.test,
      resolved.spec,
      nullable,
      resolved.ref,
      lineHint,
      addError,
    );
  }
  return { state: resolved.ref, test: cond.test };
}

function resolveAction(
  action: TriggerAction,
  from: string,
  ctx: TriggerResolveContext,
  lines: LineMap | undefined,
  addError: TriggerErrorSink,
): TriggerAction | undefined {
  if (action.kind === "tell") return action;

  if (action.kind === "set" || action.kind === "add") {
    const lineHint = findNestedLine(lines, "do", action.state);
    const resolved = resolveStateTarget(
      action.state,
      from,
      false,
      ctx,
      "do",
      lineHint,
      addError,
    );
    if (!resolved) return undefined;

    if (resolved.state.byCode && resolved.state.package !== from) {
      addError(
        "by-code-state",
        "do",
        `state "${resolved.state.ref}" has by: code and can only be changed by "${resolved.state.package}"`,
        undefined,
        lineHint,
      );
      return undefined;
    }

    if (action.kind === "add") {
      if (resolved.spec && resolved.spec.kind !== "number") {
        addError(
          "incompatible-action",
          "do",
          `"add" requires a number state, but "${resolved.ref}" is ${resolved.spec.kind}`,
          undefined,
          lineHint,
        );
        return undefined;
      }
      return { kind: "add", state: resolved.ref, value: action.value };
    }

    if (resolved.spec) {
      const reason = misfit(resolved.spec, action.value);
      if (reason) {
        const hint =
          resolved.spec.kind === "text" &&
          resolved.spec.options &&
          typeof action.value === "string"
            ? didYouMean(action.value, resolved.spec.options)
            : undefined;
        addError(
          "incompatible-value",
          "do",
          `value for "${resolved.ref}" ${reason}`,
          hint,
          lineHint,
        );
        return undefined;
      }
    }
    return { kind: "set", state: resolved.ref, value: action.value };
  }

  const lineHint = findNestedLine(lines, "do", "call");
  const parsedAbility = parseRef(action.ability);
  const owner = parsedAbility?.package ?? from;
  if (
    parsedAbility &&
    parsedAbility.key === undefined &&
    parsedAbility.path.length === 0 &&
    ctx.uncheckedCodePackages.has(owner)
  ) {
    if (!ABILITY_NAME.test(parsedAbility.id)) {
      addError(
        "invalid-ability-name",
        "do",
        `ability name "${parsedAbility.id}" is not valid`,
        undefined,
        lineHint,
      );
      return undefined;
    }
    return {
      kind: "call",
      ability: `${owner}#${parsedAbility.id}`,
      input: action.input,
    };
  }

  const res = ctx.resolveAbility(action.ability, from);
  if (!res.ok) {
    const hint =
      res.reason === "ambiguous"
        ? `use a full name: ${res.candidates.join(", ")}`
        : formatDidYouMean(res.candidates);
    addError(
      res.reason === "ambiguous" ? "ambiguous-ability" : "unknown-ability",
      "do",
      res.reason === "ambiguous"
        ? `ability "${action.ability}" is ambiguous`
        : `unknown ability "${action.ability}"`,
      hint,
      lineHint,
    );
    return undefined;
  }

  const ability = ctx.abilities.get(res.ref)!;
  const inputErr = misfitFields(ability.input, action.input);
  if (inputErr) {
    addError(
      "invalid-call-input",
      "do",
      `input for ability "${ability.ref}" ${inputErr}`,
      unknownFieldHint(action.input, ability.input),
      lineHint,
    );
    return undefined;
  }
  return { kind: "call", ability: ability.ref, input: action.input };
}

function unknownFieldHint(
  value: Readonly<Record<string, Json>>,
  fields: Readonly<Record<string, unknown>>,
): string | undefined {
  const known = Object.keys(fields);
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(fields, key)) return didYouMean(key, known);
  }
  return undefined;
}

function findNestedLine(
  lines: LineMap | undefined,
  root: string,
  leaf: string,
): number | undefined {
  if (!lines) return undefined;
  const suffix = `.${leaf}`;
  for (const [path, line] of lines) {
    if (
      (path === root ||
        path.startsWith(`${root}.`) ||
        path.startsWith(`${root}[`)) &&
      path.endsWith(suffix)
    )
      return line;
  }
  return lines.get(root);
}
