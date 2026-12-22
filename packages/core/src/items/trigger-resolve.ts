/** Library-time resolution and checking of trigger `when` and `do`, via locate(). */
import { formatRef, parseRef } from "../refs.js";
import type {
  Comparison,
  Condition,
  Json,
  Library,
  Problem,
  StateItem,
  TriggerAction,
  TriggerItem,
  ValueSpec,
} from "../types.js";
import { misfit, misfitFields } from "../values.js";
import { locate } from "./resolve.js";
import { hintOf, nearest } from "./near.js";
import { createReporter, subReport, type Report } from "./report.js";

export const ABILITY_NAME = /^[a-z][a-zA-Z0-9_-]{0,40}$/;
interface Ctx {
  readonly from: string;
  readonly library: Library;
  readonly uncheckedCode: ReadonlySet<string>;
}

export function resolveTrigger(
  trigger: TriggerItem,
  library: Library,
  uncheckedCode: ReadonlySet<string>,
  problems: Problem[],
): TriggerItem | undefined {
  const rep = createReporter(problems, {
    package: trigger.package,
    item: trigger.id,
    source: trigger.source,
  });
  const ctx: Ctx = { from: trigger.package, library, uncheckedCode };
  const when =
    typeof trigger.when === "string"
      ? trigger.when
      : resolveCond(trigger.when, ctx, subReport(rep.report, "when"));
  const actions: TriggerAction[] = [];
  trigger.do.forEach((a, i) => {
    const next = resolveAction(a, ctx, subReport(rep.report, `do[${i}]`));
    if (next) actions.push(next);
  });
  return rep.failed() ? undefined : { ...trigger, when, do: actions };
}

function resolveCond(cond: Condition, ctx: Ctx, report: Report): Condition {
  if ("all" in cond)
    return {
      all: cond.all.map((s, i) =>
        resolveCond(s, ctx, subReport(report, `all[${i}]`)),
      ),
    };
  if ("any" in cond)
    return {
      any: cond.any.map((s, i) =>
        resolveCond(s, ctx, subReport(report, `any[${i}]`)),
      ),
    };
  if ("not" in cond)
    return { not: resolveCond(cond.not, ctx, subReport(report, "not")) };

  const sr = subReport(report, cond.state);
  if (cond.state === "turn") {
    checkComp(cond.test, { kind: "number" }, false, "turn", sr);
    return cond;
  }
  const t = resolveState(cond.state, ctx, true, sr);
  if (!t) return cond;
  if (t.spec)
    checkComp(
      cond.test,
      t.spec,
      t.state.initial === null && !t.path.length,
      t.ref,
      sr,
    );
  return { state: t.ref, test: cond.test };
}

function resolveAction(
  action: TriggerAction,
  ctx: Ctx,
  report: Report,
): TriggerAction | undefined {
  if (action.kind === "tell") return action;
  if (action.kind === "set" || action.kind === "add") {
    const sr = subReport(report, `${action.kind}.${action.state}`);
    const t = resolveState(action.state, ctx, false, sr);
    if (!t) return undefined;
    if (t.state.byCode && t.state.package !== ctx.from)
      return sr(
        `state "${t.state.ref}" has by: code and can only be changed by "${t.state.package}"`,
      );
    if (action.kind === "add")
      return t.spec && t.spec.kind !== "number"
        ? sr(`"add" requires a number state, but "${t.ref}" is ${t.spec.kind}`)
        : { kind: "add", state: t.ref, value: action.value };
    const reason = t.spec ? misfit(t.spec, action.value) : undefined;
    return reason
      ? sr(`value for "${t.ref}" ${reason}`, {
          hint: optionHint(t.spec!, action.value),
        })
      : { kind: "set", state: t.ref, value: action.value };
  }

  const cr = subReport(report, "call");
  const p = parseRef(action.ability);
  const owner = p?.package ?? ctx.from;
  if (p && !p.key && !p.path.length && ctx.uncheckedCode.has(owner))
    return ABILITY_NAME.test(p.id)
      ? { kind: "call", ability: `${owner}#${p.id}`, input: action.input }
      : cr(`ability name "${p.id}" is not valid`, { field: "ability" });

  const res = ctx.library.resolveAbility(action.ability, ctx.from);
  if (!res.ok) {
    const amb = res.reason === "ambiguous";
    return cr(
      amb
        ? `ability "${action.ability}" is ambiguous`
        : `unknown ability "${action.ability}"`,
      {
        field: "ability",
        hint: amb
          ? `use a full name: ${res.candidates.join(", ")}`
          : hintOf(res.candidates),
      },
    );
  }
  const ability = ctx.library.abilities.get(res.ref)!;
  const err = misfitFields(ability.input, action.input);
  if (!err) return { kind: "call", ability: ability.ref, input: action.input };
  const bad = Object.keys(action.input).find(
    (k) => !Object.hasOwn(ability.input, k),
  );
  return cr(`input for ability "${ability.ref}" ${err}`, {
    field: "input",
    hint: bad ? hintOf(nearest(bad, Object.keys(ability.input), 1)) : undefined,
  });
}

/** Resolves a state ref via locate() and walks its ValueSpec along `.path`. */
function resolveState(
  rawState: string,
  ctx: Ctx,
  allowWildcard: boolean,
  report: Report,
):
  | { ref: string; state: StateItem; spec?: ValueSpec; path: readonly string[] }
  | undefined {
  const loc = locate(ctx.library, rawState, ctx.from);
  if (typeof loc === "string") {
    const m = /^(.*) \(([^()]+)\)$/.exec(loc);
    return m ? report(m[1]!, { hint: m[2] }) : report(loc);
  }
  if (loc.key === "*" && !allowWildcard)
    return report(
      `cannot use [*] on "${loc.state.ref}" here; name a specific character`,
    );

  let spec: ValueSpec | undefined = loc.state.spec;
  for (const seg of loc.path) {
    if (!spec) break;
    if (spec.kind !== "record")
      return report(
        `state "${loc.state.ref}" is ${spec.kind} and has no field ".${seg}"`,
      );
    if (!spec.fields) {
      spec = undefined;
      break;
    }
    if (!Object.hasOwn(spec.fields, seg))
      return report(`state "${loc.state.ref}" has no field "${seg}"`, {
        hint: hintOf(nearest(seg, Object.keys(spec.fields), 1)),
      });
    spec = spec.fields[seg]!.spec;
  }
  return {
    ref: formatRef({
      package: loc.state.package,
      id: loc.state.id,
      key: loc.key,
      path: loc.path,
    }),
    state: loc.state,
    spec,
    path: loc.path,
  };
}

function checkComp(
  test: Comparison,
  spec: ValueSpec,
  nullable: boolean,
  label: string,
  report: Report,
) {
  if (test.min !== undefined || test.max !== undefined) {
    if (spec.kind !== "number")
      report(`"min"/"max" cannot compare ${spec.kind} state "${label}"`);
    else {
      if (
        test.min !== undefined &&
        spec.max !== undefined &&
        test.min > spec.max
      )
        report(
          `min ${test.min} can never hold for "${label}" (max is ${spec.max})`,
        );
      if (
        test.max !== undefined &&
        spec.min !== undefined &&
        test.max < spec.min
      )
        report(
          `max ${test.max} can never hold for "${label}" (min is ${spec.min})`,
        );
    }
  }
  const check = (val: Json, op: string) => {
    const reason = val === null && nullable ? undefined : misfit(spec, val);
    if (reason)
      report(`"${op}" value for "${label}" ${reason}`, {
        hint: optionHint(spec, val),
      });
  };
  if (test.is !== undefined) check(test.is, "is");
  if (test.not !== undefined) check(test.not, "not");
  if (test.in !== undefined) for (const v of test.in) check(v, "in");
  if (test.has !== undefined) {
    if (spec.kind !== "list" && spec.kind !== "record")
      report(`"has" requires a list or record, but "${label}" is ${spec.kind}`);
    else if (spec.kind === "record") {
      if (typeof test.has !== "string")
        report(`"has" on record "${label}" must be a field name`);
      else if (spec.fields && !Object.hasOwn(spec.fields, test.has))
        report(`record "${label}" has no field "${test.has}"`, {
          hint: hintOf(nearest(test.has, Object.keys(spec.fields), 1)),
        });
    }
  }
}

const optionHint = (spec: ValueSpec, val: Json) =>
  spec.kind === "text" && spec.options && typeof val === "string"
    ? hintOf(nearest(val, spec.options, 1))
    : undefined;
