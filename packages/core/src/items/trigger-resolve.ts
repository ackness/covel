/** Library-time resolution and checking of trigger `when` and `outcomes`, via locate(). */
import { formatRef, parseRef } from "../refs.js";
import type {
  Comparison,
  Condition,
  Json,
  Library,
  Outcome,
  PackageInfo,
  Problem,
  StateItem,
  TriggerAction,
  TriggerItem,
  TypeItem,
  ValueSpec,
} from "../types.js";
import { misfit } from "../values.js";
import { fieldHint, hintOf, nearest } from "./near.js";
import { locate, resolveHolder, resolvePlace, unresolved } from "./resolve.js";
import { createReporter, subReport, type Report } from "./report.js";
import { findType, formatScopedTypeError } from "./type-lookup.js";

const WORLD_TRIGGER_HINT = 'in a world, use "tell" or write a "rule"';

/** What the triggers of one package may name; the same for all of them. */
export interface TriggerScope {
  readonly from: string;
  readonly kind: PackageInfo["kind"];
  readonly needs: ReadonlySet<string>;
  readonly library: Library;
}

export function resolveTrigger(
  trigger: TriggerItem,
  ctx: TriggerScope,
  types: readonly TypeItem[],
  problems: Problem[],
): TriggerItem | undefined {
  const rep = createReporter(problems, {
    package: trigger.package,
    item: trigger.id,
    source: trigger.source,
  });

  let eachType: TypeItem | undefined;
  if (trigger.each !== undefined) {
    if (ctx.kind === "world") {
      rep.report('a world package cannot use "each" in a trigger', {
        field: "each",
        hint: WORLD_TRIGGER_HINT,
      });
    } else {
      const allowed = new Set([ctx.from, ...ctx.needs]);
      const found = findType(types, trigger.each.type, ctx.from, {
        allowedPackages: allowed,
      });
      if (!found.ok) {
        const { message, hint } = formatScopedTypeError(
          trigger.each.type,
          found,
        );
        rep.report(message, { field: "each", hint });
      } else {
        eachType = found.type;
        const field = Object.hasOwn(eachType.fields, trigger.each.event)
          ? eachType.fields[trigger.each.event]
          : undefined;
        if (!field) {
          rep.report(
            `type "${eachType.ref}" has no field "${trigger.each.event}"`,
            {
              field: "event",
              hint: fieldHint(trigger.each.event, eachType.fields),
            },
          );
        } else if (field.means !== "event") {
          rep.report(
            `field "${trigger.each.event}" of type "${eachType.ref}" is not an "event" field`,
            { field: "event" },
          );
        }
      }
    }
  }

  const when = trigger.when
    ? resolveCond(trigger.when, ctx, rep.report)
    : undefined;
  const outcomes: Outcome[] = trigger.outcomes.map((outcome) => ({
    ...(outcome.if !== undefined ? { if: outcome.if } : {}),
    do: outcome.do.flatMap(
      (action) => resolveAction(action, ctx, rep.report, eachType) ?? [],
    ),
  }));
  return rep.failed()
    ? undefined
    : {
        ...trigger,
        ...(eachType && trigger.each
          ? { each: { type: eachType.ref, event: trigger.each.event } }
          : {}),
        ...(when ? { when } : {}),
        outcomes,
      };
}

/**
 * Merges a resolved extension trigger with the world trigger it replaces:
 * keeps the original ref for bookkeeping and the extension's package for
 * execution permissions, inherits omitted `event`/`when`/`repeat`/`chance`
 * (keeping the world's permissions for inherited `when`), and forbids relaxing
 * `repeat: "once"`.
 */
export function mergeReplacedTrigger(
  ext: TriggerItem,
  orig: TriggerItem,
  report: Report,
): TriggerItem | undefined {
  let ok = true;
  const fail = (message: string, field?: string) => {
    ok = false;
    report(message, field ? { field } : undefined);
  };

  if (
    orig.repeat === "once" &&
    ext.repeat !== undefined &&
    ext.repeat !== "once"
  ) {
    fail(
      `cannot relax "repeat: once" of replaced trigger "${orig.ref}"`,
      "repeat",
    );
  }
  const inheritedWhen = ext.when === undefined && orig.when !== undefined;
  const when = ext.when ?? orig.when;
  const whenPackage = inheritedWhen ? orig.package : undefined;

  if (ext.forbid !== undefined) {
    if (orig.event !== undefined) {
      fail('cannot replace an "event" trigger with "forbid"', "forbid");
    }
    if (orig.repeat === "once") {
      fail(
        `cannot replace a "repeat: once" trigger ("${orig.ref}") with "forbid"`,
        "forbid",
      );
    }
    if (when === undefined) {
      fail('"forbid" requires "when"', "forbid");
    }
    if (!ok) return undefined;
    return {
      ...ext,
      ref: orig.ref,
      id: orig.id,
      replaces: orig.ref,
      when,
      ...(whenPackage !== undefined ? { whenPackage } : {}),
      event: undefined,
      repeat: undefined,
      chance: undefined,
      outcomes: [],
      forbid: ext.forbid,
    };
  }

  const inheritedEvent = ext.event === undefined && orig.event !== undefined;
  const event = ext.event ?? orig.event;
  const eventPackage = inheritedEvent ? orig.package : undefined;
  const repeat = ext.repeat ?? orig.repeat;
  const chance = ext.chance ?? orig.chance;

  if (when === undefined && event === undefined) {
    fail('trigger needs "when" or "event"');
  }
  if (ext.outcomes.length > 1 && event === undefined) {
    fail('"cases" requires "event"', "cases");
  }
  if (repeat === "every-turn") {
    if (event !== undefined) {
      fail('"every-turn" cannot be used with "event"', "repeat");
    }
    for (const outcome of ext.outcomes) {
      for (const action of outcome.do) {
        if (action.kind === "reveal" || action.kind === "end") {
          fail(
            `"every-turn" trigger cannot use "${action.kind}"`,
            action.field,
          );
        }
      }
    }
  }

  if (!ok) return undefined;
  return {
    ...ext,
    ref: orig.ref,
    id: orig.id,
    replaces: orig.ref,
    ...(when !== undefined ? { when } : {}),
    ...(whenPackage !== undefined ? { whenPackage } : {}),
    ...(event !== undefined ? { event } : {}),
    ...(eventPackage !== undefined ? { eventPackage } : {}),
    ...(repeat !== undefined ? { repeat } : {}),
    ...(chance !== undefined ? { chance } : {}),
    outcomes: ext.outcomes,
    forbid: undefined,
  };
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

export function resolveCond(
  cond: Condition,
  ctx: TriggerScope,
  report: Report,
): Condition {
  if ("all" in cond)
    return { all: cond.all.map((c) => resolveCond(c, ctx, report)) };
  if ("any" in cond)
    return { any: cond.any.map((c) => resolveCond(c, ctx, report)) };
  if ("not" in cond) return { not: resolveCond(cond.not, ctx, report) };

  if ("has" in cond) {
    const sr = subReport(report, cond.field ?? "when.has");
    const thingRef = resolveThingRef(cond.has.thing, ctx, sr, false);

    let whoRef: string | undefined;
    const wp = parseRef(cond.has.who);
    if (checkScope(cond.has.who, wp?.package, ctx, sr, "who")) {
      const res = resolveHolder(ctx.library, cond.has.who, {
        from: ctx.from,
        allowNone: false,
        places: true,
      });
      if (!res.ok) sr(res.reason, { field: "who", hint: res.hint });
      else whoRef = res.ref;
    }

    return thingRef && whoRef
      ? {
          has: {
            who: whoRef,
            thing: thingRef,
            ...(cond.has.min !== undefined ? { min: cond.has.min } : {}),
            ...(cond.has.max !== undefined ? { max: cond.has.max } : {}),
          },
        }
      : cond;
  }

  if ("at" in cond) {
    const sr = subReport(report, cond.field ?? "when.at");
    let whoRef: string | undefined;
    const wp = parseRef(cond.at.who);
    if (checkScope(cond.at.who, wp?.package, ctx, sr, "who")) {
      const res = resolveHolder(ctx.library, cond.at.who, {
        from: ctx.from,
        allowNone: false,
        places: false,
      });
      if (!res.ok) sr(res.reason, { field: "who", hint: res.hint });
      else whoRef = res.ref;
    }

    let placeRef: string | undefined;
    const pp = parseRef(cond.at.place);
    if (checkScope(cond.at.place, pp?.package, ctx, sr, "place")) {
      const res = resolvePlace(ctx.library, cond.at.place, {
        from: ctx.from,
        allowNone: false,
      });
      if (!res.ok) sr(res.reason, { field: "place", hint: res.hint });
      else placeRef = res.ref;
    }

    return whoRef && placeRef ? { at: { who: whoRef, place: placeRef } } : cond;
  }

  const { state, test } = cond;
  const sr = subReport(report, cond.field ?? "when");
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

export function resolveAction(
  action: TriggerAction,
  ctx: TriggerScope,
  report: Report,
  eachType?: TypeItem,
): TriggerAction | undefined {
  const sr = subReport(report, action.field ?? "do");
  if (action.kind === "tell") {
    if (action.to === undefined) return { kind: "tell", text: action.text };
    const tp = parseRef(action.to);
    if (tp?.package && tp.package !== ctx.from) {
      return sr(
        `"tell" with "to" can only target a character of "${ctx.from}", not "${tp.package}"`,
      );
    }
    const res = ctx.library.resolve(action.to, ctx.from, ["character"]);
    if (!res.ok) {
      const { reason, hint } = unresolved("character", action.to, res);
      return sr(reason, { hint });
    }
    const item = ctx.library.items.get(res.ref)!;
    if (item.package !== ctx.from) {
      return sr(
        `"tell" with "to" can only target a character of "${ctx.from}"`,
      );
    }
    if (item.type !== "character") {
      return sr(`"${action.to}" is a ${item.type}, not a character`);
    }
    if (!item.acts) {
      return sr(
        `character "${item.ref}" has no "acts" and is played by the host`,
        { hint: 'remove "to" to tell the host instead' },
      );
    }
    return { kind: "tell", text: action.text, to: item.ref };
  }
  if (action.kind === "end") return { kind: "end", text: action.text };
  if (action.kind === "notice") {
    if (ctx.kind === "world") {
      return sr('a world trigger cannot use "notice"', {
        hint: WORLD_TRIGGER_HINT,
      });
    }
    return { kind: "notice", text: action.text };
  }
  if (action.kind === "apply") {
    if (ctx.kind === "world") {
      return sr('a world trigger cannot use "apply"', {
        hint: WORLD_TRIGGER_HINT,
      });
    }
    if (!eachType) {
      return sr('"apply" can only be used in a trigger with "each"');
    }
    const field = Object.hasOwn(eachType.fields, action.effect)
      ? eachType.fields[action.effect]
      : undefined;
    if (!field) {
      return sr(`type "${eachType.ref}" has no field "${action.effect}"`, {
        hint: fieldHint(action.effect, eachType.fields),
      });
    }
    if (field.means !== "effect") {
      return sr(
        `field "${action.effect}" of type "${eachType.ref}" is not an "effect" field`,
      );
    }
    return { kind: "apply", effect: action.effect };
  }
  if (action.kind === "reveal") {
    const rp = parseRef(action.item);
    if (rp?.package && rp.package !== ctx.from) {
      return sr(
        `"reveal" can only target an item of "${ctx.from}", not "${rp.package}"`,
      );
    }
    const res = ctx.library.resolve(action.item, ctx.from);
    if (!res.ok) {
      const { reason, hint } = unresolved("item", action.item, res);
      return sr(reason, { hint });
    }
    const item = ctx.library.items.get(res.ref)!;
    if (item.package !== ctx.from) {
      return sr(`"reveal" can only target an item of "${ctx.from}"`);
    }
    if (item.type === "trigger" || item.type === "type") {
      return sr(`"reveal" cannot target a ${item.type} ("${item.ref}")`);
    }
    if (!item.secret) {
      return sr(`"reveal" target "${item.ref}" is not secret`);
    }
    return { kind: "reveal", item: item.ref };
  }
  if (action.kind === "set" || action.kind === "add") {
    const t = resolveState(action.state, ctx, false, sr);
    if (!t) return undefined;
    // Plugin triggers/effects may write public locked states in `needs` (gated by player consent).
    if (
      t.state.byOwner &&
      t.state.package !== ctx.from &&
      !(ctx.kind === "plugin" && ctx.needs.has(t.state.package))
    )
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
  // give
  const thingRef = resolveThingRef(action.thing, ctx, sr, true);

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

function resolveThingRef(
  raw: string,
  ctx: TriggerScope,
  sr: Report,
  checkOwner: boolean,
): string | undefined {
  const tp = parseRef(raw);
  if (!checkScope(raw, tp?.package, ctx, sr, "thing")) return undefined;
  const res = ctx.library.resolve(raw, ctx.from);
  if (!res.ok) {
    const { reason, hint } = unresolved("thing", raw, res);
    sr(reason, { field: "thing", hint });
    return undefined;
  }
  const item = ctx.library.items.get(res.ref)!;
  if (item.type !== "thing") {
    sr(`"${raw}" is a ${item.type}, not a thing`, { field: "thing" });
    return undefined;
  }
  if (
    checkOwner &&
    item.byOwner &&
    item.package !== ctx.from &&
    !(ctx.kind === "plugin" && ctx.needs.has(item.package))
  ) {
    sr(
      `thing "${item.ref}" has by: owner and can only be given by "${item.package}"`,
      { field: "thing" },
    );
    return undefined;
  }
  return item.ref;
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
