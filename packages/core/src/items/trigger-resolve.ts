/** Library-time resolution and checking of trigger `when` and `do`, via locate(). */
import { formatRef, parseRef } from "../refs.js";
import type {
  Comparison,
  Condition,
  Json,
  Library,
  PackageInfo,
  Problem,
  StateItem,
  TriggerAction,
  TriggerItem,
  ValueSpec,
} from "../types.js";
import { allMisfits, misfit } from "../values.js";
import { fieldHint, hintOf, nearest } from "./near.js";
import { locate, resolveHolder, unresolved } from "./resolve.js";
import { createReporter, subReport, type Report } from "./report.js";

export const ABILITY_NAME = /^[a-z][a-zA-Z0-9_-]{0,40}$/;

/** What the triggers of one package may name; the same for all of them. */
export interface TriggerScope {
  readonly from: string;
  readonly kind: PackageInfo["kind"];
  readonly needs: ReadonlySet<string>;
  readonly library: Library;
  readonly uncheckedCode: ReadonlySet<string>;
}

export function resolveTrigger(
  trigger: TriggerItem,
  ctx: TriggerScope,
  problems: Problem[],
): TriggerItem | undefined {
  const rep = createReporter(problems, {
    package: trigger.package,
    item: trigger.id,
    source: trigger.source,
  });
  const when =
    typeof trigger.when === "string"
      ? trigger.when
      : resolveCond(trigger.when, ctx, rep.report);
  const actions = trigger.do.flatMap(
    (action) => resolveAction(action, ctx, rep.report) ?? [],
  );
  return rep.failed() ? undefined : { ...trigger, when, do: actions };
}

/** Checks package scope before lookup so out-of-scope errors never leak secrets. */
function checkScope(
  rawRef: string,
  pkg: string | undefined,
  ctx: TriggerScope,
  report: Report,
  field?: string,
): boolean {
  if (!pkg || pkg === ctx.from) return true;
  if (ctx.kind === "world") {
    report(
      `world trigger cannot reference "${rawRef}" from package "${pkg}"; world triggers can only use items of "${ctx.from}"`,
      { field },
    );
    return false;
  }
  if (!ctx.needs.has(pkg)) {
    report(
      `trigger in "${ctx.from}" cannot reference "${rawRef}" because "${pkg}" is not in "needs"`,
      { field, hint: hintOf(nearest(pkg, [ctx.from, ...ctx.needs], 1)) },
    );
    return false;
  }
  return true;
}

function resolveCond(
  cond: Condition,
  ctx: TriggerScope,
  report: Report,
): Condition {
  if ("all" in cond)
    return { all: cond.all.map((c) => resolveCond(c, ctx, report)) };
  if ("any" in cond)
    return { any: cond.any.map((c) => resolveCond(c, ctx, report)) };
  if ("not" in cond) return { not: resolveCond(cond.not, ctx, report) };

  const { state, test } = cond;
  const sr = subReport(report, cond.at ?? "when");
  if (state === "turn") {
    checkComp(test, { kind: "number" }, false, "turn", sr);
    return { state, test };
  }
  const t = resolveState(state, ctx, true, sr);
  if (!t) return cond;
  if (t.spec)
    checkComp(
      test,
      t.spec,
      t.state.initial === null && !t.path.length,
      t.ref,
      sr,
    );
  return { state: t.ref, test };
}

function resolveAction(
  action: TriggerAction,
  ctx: TriggerScope,
  report: Report,
): TriggerAction | undefined {
  const sr = subReport(report, action.at ?? "do");
  if (action.kind === "tell") return { kind: "tell", text: action.text };
  if (action.kind === "set" || action.kind === "add") {
    const t = resolveState(action.state, ctx, false, sr);
    if (!t) return undefined;
    if (t.state.byOwner && t.state.package !== ctx.from)
      return sr(
        `state "${t.state.ref}" has by: owner and can only be changed by "${t.state.package}"`,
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
  if (action.kind === "give") {
    let thingRef: string | undefined;
    const tp = parseRef(action.thing);
    if (checkScope(action.thing, tp?.package, ctx, sr, "thing")) {
      const res = ctx.library.resolve(action.thing, ctx.from);
      if (!res.ok) {
        const { reason, hint } = unresolved("thing", action.thing, res);
        sr(reason, { field: "thing", hint });
      } else {
        const item = ctx.library.items.get(res.ref)!;
        if (item.type !== "thing")
          sr(`"${action.thing}" is a ${item.type}, not a thing`, {
            field: "thing",
          });
        else if (item.byOwner && item.package !== ctx.from)
          sr(
            `thing "${item.ref}" has by: owner and can only be given by "${item.package}"`,
            { field: "thing" },
          );
        else thingRef = item.ref;
      }
    }

    const resolveEnd = (
      raw: string,
      field: "from" | "to",
    ): string | undefined => {
      const ep = parseRef(raw);
      if (!checkScope(raw, ep?.package, ctx, sr, field)) return undefined;
      const res = resolveHolder(ctx.library, raw, {
        from: ctx.from,
        allowNone: true,
      });
      if (!res.ok) {
        sr(res.reason, { field, hint: res.hint });
        return undefined;
      }
      return res.ref;
    };
    const from = resolveEnd(action.from, "from");
    const to = resolveEnd(action.to, "to");
    return thingRef && from && to
      ? { kind: "give", thing: thingRef, from, to, count: action.count }
      : undefined;
  }

  if (ctx.kind === "world") return sr('a world trigger cannot use "call"');
  const p = parseRef(action.ability);
  if (!checkScope(action.ability, p?.package, ctx, sr, "ability"))
    return undefined;
  const owner = p?.package ?? ctx.from;
  if (p && !p.key && !p.path.length && ctx.uncheckedCode.has(owner))
    return ABILITY_NAME.test(p.id)
      ? { kind: "call", ability: `${owner}#${p.id}`, input: action.input }
      : sr(`ability name "${p.id}" is not valid`, { field: "ability" });

  const res = ctx.library.resolveAbility(action.ability, ctx.from);
  if (!res.ok) {
    const { reason, hint } = unresolved("ability", action.ability, res);
    return sr(reason, { field: "ability", hint });
  }
  const ability = ctx.library.abilities.get(res.ref)!;
  const misfits = allMisfits(ability.input, action.input);
  for (const { field, reason } of misfits)
    sr(`input for ability "${ability.ref}" ${reason}`, {
      field: `input.${field}`,
      hint: fieldHint(field, ability.input),
    });
  return misfits.length
    ? undefined
    : { kind: "call", ability: ability.ref, input: action.input };
}

/** Resolves a state ref via locate() and walks its ValueSpec along `.path`. */
function resolveState(
  rawState: string,
  ctx: TriggerScope,
  allowWildcard: boolean,
  report: Report,
):
  | { ref: string; state: StateItem; spec?: ValueSpec; path: readonly string[] }
  | undefined {
  const p = parseRef(rawState);
  if (p) {
    const base = p.package ? `${p.package}#${p.id}` : p.id;
    if (!checkScope(base, p.package, ctx, report)) return undefined;
    if (p.key && p.key !== "*") {
      const kp = parseRef(p.key);
      if (kp?.package && !checkScope(p.key, kp.package, ctx, report))
        return undefined;
    }
  }
  const loc = locate(ctx.library, rawState, ctx.from);
  if (!loc.ok) return report(loc.reason, { hint: loc.hint });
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
        hint: fieldHint(seg, spec.fields),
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
          hint: fieldHint(test.has, spec.fields),
        });
    }
  }
}

const optionHint = (spec: ValueSpec, val: Json) =>
  spec.kind === "text" && spec.options && typeof val === "string"
    ? hintOf(nearest(val, spec.options, 1))
    : undefined;
