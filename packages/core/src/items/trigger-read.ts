/** Load-time reading of trigger `when` conditions and `do` action lists. */
import { parseRef } from "../refs.js";
import type { Comparison, Condition, Json, TriggerAction } from "../types.js";
import { isRecord } from "../values.js";
import { hintOf, nearest } from "./near.js";
import { reader, subReport, type Report } from "./report.js";

const ACTION_KINDS = ["set", "add", "tell", "call"] as const;

export function readWhen(
  raw: Json,
  report: Report,
): Condition | string | undefined {
  if (typeof raw === "string")
    return raw.trim() || report('"when" cannot be empty');
  return isRecord(raw)
    ? readCond(raw, report)
    : report('"when" must be a condition object or a sentence');
}

function readCond(
  raw: Readonly<Record<string, Json>>,
  report: Report,
): Condition | undefined {
  const entries = Object.entries(raw);
  if (!entries.length) return report("condition object cannot be empty");
  const parts: Condition[] = [];
  for (const [key, val] of entries) {
    const sub = subReport(report, key);
    if (key === "all" || key === "any") {
      if (!Array.isArray(val) || !val.length)
        return sub(`"${key}" must be a non-empty list of conditions`);
      const list: Condition[] = [];
      for (let i = 0; i < val.length; i++) {
        const er = subReport(sub, `[${i}]`);
        const child = isRecord(val[i])
          ? readCond(val[i]!, er)
          : er(`entry in "${key}" must be a condition object`);
        if (!child) return undefined;
        list.push(child);
      }
      parts.push(key === "all" ? { all: list } : { any: list });
    } else if (key === "not") {
      const child = isRecord(val)
        ? readCond(val, sub)
        : sub('"not" must be a condition object');
      if (!child) return undefined;
      parts.push({ not: child });
    } else {
      if (key !== "turn" && !parseRef(key))
        return sub(`invalid state reference "${key}"`);
      const test = readComp(val, sub);
      if (!test) return undefined;
      parts.push({ state: key.trim(), test });
    }
  }
  return parts.length === 1 ? parts[0] : { all: parts };
}

function readComp(raw: Json, report: Report): Comparison | undefined {
  if (!isRecord(raw)) return { is: raw };
  if (!Object.keys(raw).length)
    return report("comparison object cannot be empty");
  const r = reader(raw, report);
  const [isVal, notVal, hasVal, inRaw] = [
    r.raw("is"),
    r.raw("not"),
    r.raw("has"),
    r.raw("in"),
  ];
  const [min, max] = [r.number("min"), r.number("max")];
  r.unknown("all", true);
  if (min !== undefined && max !== undefined && min > max)
    return report(`min (${min}) cannot exceed max (${max})`, { field: "min" });
  if (inRaw !== undefined && (!Array.isArray(inRaw) || !inRaw.length))
    return report('"in" must be a non-empty list', { field: "in" });
  return {
    ...(Object.hasOwn(raw, "is") ? { is: isVal } : {}),
    ...(Object.hasOwn(raw, "not") ? { not: notVal } : {}),
    min,
    max,
    in: inRaw as readonly Json[] | undefined,
    ...(Object.hasOwn(raw, "has") ? { has: hasVal } : {}),
  };
}

export function readDo(
  raw: Json,
  report: Report,
): readonly TriggerAction[] | undefined {
  if (!Array.isArray(raw) || !raw.length)
    return report('"do" must be a non-empty list of actions');
  const actions: TriggerAction[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i]!;
    const er = subReport(report, `[${i}]`);
    if (!isRecord(entry)) return er('each action in "do" must be a mapping');
    const keys = Object.keys(entry);
    if (keys.length !== 1)
      return er(
        'each action in "do" must have exactly one of: set, add, tell, call',
      );
    const kind = keys[0]!;
    const ar = subReport(er, kind);
    if (!(ACTION_KINDS as readonly string[]).includes(kind))
      return ar(`unknown trigger action "${kind}"`, {
        hint: hintOf(nearest(kind, ACTION_KINDS, 1)),
      });

    const body = entry[kind]!;
    if (kind === "tell") {
      if (typeof body !== "string" || !body.trim())
        return ar('"tell" must be non-empty text');
      actions.push({ kind: "tell", text: body });
    } else if (kind === "set" || kind === "add") {
      if (!isRecord(body) || !Object.keys(body).length)
        return ar(`"${kind}" must map at least one state to a value`);
      for (const [name, val] of Object.entries(body)) {
        const sr = subReport(ar, name);
        if (!parseRef(name)) return sr(`invalid state reference "${name}"`);
        if (
          kind === "add" &&
          (typeof val !== "number" || !Number.isFinite(val))
        )
          return sr(`"add" value for "${name}" must be a number`);
        actions.push(
          kind === "add"
            ? { kind: "add", state: name.trim(), value: val as number }
            : { kind: "set", state: name.trim(), value: val },
        );
      }
    } else {
      if (!isRecord(body)) return ar('"call" must be a mapping with "ability"');
      const r = reader(body, ar);
      const [ability, rawInput] = [r.ref("ability"), r.raw("input")];
      r.unknown("all", true);
      if (!ability)
        return r.raw("ability") === undefined
          ? ar('"call" needs "ability"', { field: "ability" })
          : undefined;
      if (rawInput !== undefined && !isRecord(rawInput))
        return ar('"call.input" must be a record', { field: "input" });
      actions.push({ kind: "call", ability, input: rawInput ?? {} });
    }
  }
  return actions;
}
