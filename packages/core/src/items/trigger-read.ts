/** Load-time reading of trigger `when` conditions and `do` action lists. */
import { parseRef } from "../refs.js";
import {
  NONE,
  type Comparison,
  type Condition,
  type Json,
  type TriggerAction,
} from "../types.js";
import { isRecord, MAX_THING_COUNT } from "../values.js";
import { hintOf, nearest } from "./near.js";
import { reader, subReport, type Report } from "./report.js";

const ACTION_KINDS = ["set", "add", "give", "tell", "call"] as const;
const MAX_SENTENCE = 300;
const MAX_TELL = 1_000;

export function readWhen(
  raw: Json,
  report: Report,
): Condition | string | undefined {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return report('"when" cannot be empty', { field: "when" });
    if (trimmed.length > MAX_SENTENCE)
      return report(
        `"when" sentence must be at most ${MAX_SENTENCE} characters`,
        { field: "when" },
      );
    return trimmed;
  }
  return isRecord(raw)
    ? readCond(raw, "when", report)
    : report('"when" must be a condition object or a sentence', {
        field: "when",
      });
}

/** `at` is the field a part was written in, kept for reports after resolution. */
function readCond(
  raw: Json,
  at: string,
  report: Report,
): Condition | undefined {
  if (!isRecord(raw))
    return report("a condition must be an object", { field: at });
  const entries = Object.entries(raw);
  if (!entries.length)
    return report("condition object cannot be empty", { field: at });
  const parts = entries.map(([key, val]): Condition | undefined => {
    const field = `${at}.${key}`;
    if (key === "all" || key === "any") {
      if (!Array.isArray(val) || !val.length)
        return report(`"${key}" must be a non-empty list of conditions`, {
          field,
        });
      const list = complete(
        val.map((entry, i) => readCond(entry, `${field}[${i}]`, report)),
      );
      return list && (key === "all" ? { all: list } : { any: list });
    }
    if (key === "not") {
      const not = readCond(val, field, report);
      return not && { not };
    }
    if (key !== "turn" && !parseRef(key))
      return report(`invalid state reference "${key}"`, { field });
    const test = readComp(val, subReport(report, field));
    return test && { state: key.trim(), test, at: field };
  });
  const all = complete(parts);
  return all?.length === 1 ? all[0] : all && { all };
}

/** The list when nothing in it failed. Every entry has reported by then. */
function complete<T>(list: readonly (T | undefined)[]): T[] | undefined {
  const good = list.filter((entry): entry is T & {} => entry !== undefined);
  return good.length === list.length ? good : undefined;
}

function readComp(raw: Json, report: Report): Comparison | undefined {
  if (!isRecord(raw)) return { is: raw };
  if (!Object.keys(raw).length)
    return report("comparison object cannot be empty");
  const r = reader(raw, report);
  const test = {
    is: r.raw("is"),
    not: r.raw("not"),
    min: r.number("min"),
    max: r.number("max"),
    has: r.raw("has"),
  };
  const oneOf = r.raw("in");
  r.unknown("all", true);
  const { min, max } = test;
  if (min !== undefined && max !== undefined && min > max)
    return report(`min (${min}) cannot exceed max (${max})`, { field: "min" });
  if (oneOf === undefined) return test;
  return Array.isArray(oneOf) && oneOf.length
    ? { ...test, in: oneOf }
    : report('"in" must be a non-empty list', { field: "in" });
}

export function readDo(
  raw: Json,
  report: Report,
): readonly TriggerAction[] | undefined {
  if (!Array.isArray(raw) || !raw.length)
    return report('"do" must be a non-empty list of actions', { field: "do" });
  return complete(
    raw.flatMap((entry, i) => readAction(entry, `do[${i}]`, report)),
  );
}

function readAction(
  entry: Json,
  at: string,
  report: Report,
): (TriggerAction | undefined)[] {
  const fail = (message: string, field: string, hint?: string) => [
    report(message, { field, hint }),
  ];
  const [only, ...others] = isRecord(entry) ? Object.entries(entry) : [];
  if (!only || others.length)
    return fail(
      'each action in "do" must have exactly one of: set, add, give, tell, call',
      at,
    );
  const [kind, body] = only;
  const field = `${at}.${kind}`;
  if (kind === "tell") {
    if (typeof body !== "string" || !body.trim())
      return fail('"tell" must be non-empty text', field);
    if (body.length > MAX_TELL)
      return fail(`"tell" must be at most ${MAX_TELL} characters`, field);
    return [{ kind, text: body, at: field }];
  }
  if (kind === "set" || kind === "add") {
    if (!isRecord(body) || !Object.keys(body).length)
      return fail(`"${kind}" must map at least one state to a value`, field);
    return Object.entries(body).map(([name, value]) => {
      const own = `${field}.${name}`;
      if (!parseRef(name))
        return report(`invalid state reference "${name}"`, { field: own });
      const state = name.trim();
      if (kind === "set") return { kind, state, value, at: own };
      return typeof value === "number"
        ? { kind, state, value, at: own }
        : report(`"add" value for "${name}" must be a number`, {
            field: own,
          });
    });
  }
  if (kind === "give") {
    if (!isRecord(body))
      return fail(
        '"give" must be a mapping with "thing", "from" and "to"',
        field,
      );
    const r = reader(body, subReport(report, field));
    const thing = r.ref("thing");
    const from = r.ref("from");
    const to = r.ref("to");
    const hasCount = r.raw("count") !== undefined;
    const count = r.number("count", true, 1, MAX_THING_COUNT);
    r.unknown("all", true);
    if (r.raw("thing") === undefined)
      report('"give" needs "thing"', { field: `${field}.thing` });
    if (r.raw("from") === undefined)
      report('"give" needs "from"', { field: `${field}.from` });
    if (r.raw("to") === undefined)
      report('"give" needs "to"', { field: `${field}.to` });
    if (from === NONE && to === NONE)
      report('"give" cannot have "none" for both "from" and "to"', { field });
    if (
      !thing ||
      !from ||
      !to ||
      (from === NONE && to === NONE) ||
      (hasCount && count === undefined)
    )
      return [undefined];
    return [{ kind: "give", thing, from, to, count: count ?? 1, at: field }];
  }
  if (kind !== "call")
    return fail(
      `unknown trigger action "${kind}"`,
      field,
      hintOf(nearest(kind, ACTION_KINDS, 1)),
    );

  if (!isRecord(body))
    return fail('"call" must be a mapping with "ability"', field);
  const r = reader(body, subReport(report, field));
  const ability = r.ref("ability");
  const input = r.raw("input");
  r.unknown("all", true);
  if (r.raw("ability") === undefined)
    return fail('"call" needs "ability"', `${field}.ability`);
  if (input !== undefined && !isRecord(input))
    return fail('"call.input" must be a record', `${field}.input`);
  return [
    ability ? { kind, ability, input: input ?? {}, at: field } : undefined,
  ];
}
