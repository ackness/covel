/** Load-time reading of trigger `each`, `when`, `do`/`cases` outcomes and `forbid`. */
import { isItemId, parseRef } from "../refs.js";
import {
  MINE,
  NONE,
  type Comparison,
  type Condition,
  type Effect,
  type Json,
  type Outcome,
  type PackageInfo,
  type TriggerAction,
  type TriggerItem,
} from "../types.js";
import { isRecord, MAX_THING_COUNT } from "../values.js";
import { hintOf, nearest } from "./near.js";
import { reader, subReport, type RecordReader, type Report } from "./report.js";

const ACTION_KINDS = [
  "set",
  "add",
  "give",
  "tell",
  "reveal",
  "end",
  "notice",
  "apply",
] as const;
const TRIGGER_ALLOWED_FIELDS = [
  "type",
  "id",
  "name",
  "text",
  "secret",
  "about",
  "keys",
  "each",
  "replaces",
  "when",
  "event",
  "repeat",
  "chance",
  "do",
  "cases",
  "forbid",
] as const;
const MAX_EVENT = 300;
const MAX_IF = 120;
const MAX_FORBID = 300;
const MAX_TELL = 1_000;
const MAX_END = 1_000;
const MAX_NOTICE = 300;
const MIN_CASES = 2;
const MAX_CASES = 6;
const WORLD_TRIGGER_HINT = 'in a world, use "tell" or write a "rule"';

export type TriggerFields = Pick<
  TriggerItem,
  | "each"
  | "replaces"
  | "when"
  | "event"
  | "repeat"
  | "chance"
  | "outcomes"
  | "forbid"
>;

export interface ReadDoOptions {
  readonly pkgKind?: PackageInfo["kind"];
  readonly pkg?: string;
  readonly hasEach?: boolean;
}

/** Unknown fields on a trigger are errors so a mistyped `repeat` or `once` never silently changes behavior. */
export function reportUnknownTriggerFields(
  r: RecordReader,
  report: Report,
): void {
  const allowed = TRIGGER_ALLOWED_FIELDS.join(", ");
  for (const key of Object.keys(r.rest())) {
    const hint =
      key === "once"
        ? 'use "repeat: once"'
        : hintOf(nearest(key, TRIGGER_ALLOWED_FIELDS, 1));
    report(`unknown field "${key}" on trigger; allowed fields: ${allowed}`, {
      field: key,
      hint,
    });
  }
}

/** Reads all trigger-specific fields from `r` and validates their combinations. */
export function readTriggerFields(
  r: RecordReader,
  report: Report,
  pkgKind?: PackageInfo["kind"],
  pkg?: string,
): TriggerFields | undefined {
  const rawEach = r.raw("each");
  const rawReplaces = r.raw("replaces");
  const rawWhen = r.raw("when");
  const rawEvent = r.raw("event");
  const rawRepeat = r.raw("repeat");
  const rawChance = r.raw("chance");
  const rawDo = r.raw("do");
  const rawCases = r.raw("cases");
  const rawForbid = r.raw("forbid");

  if (rawEach !== undefined) {
    return readEachTriggerFields(
      {
        rawEach,
        rawReplaces,
        rawWhen,
        rawEvent,
        rawRepeat,
        rawChance,
        rawDo,
        rawCases,
        rawForbid,
      },
      report,
      pkgKind,
      pkg,
    );
  }

  let replaces: string | undefined;
  if (rawReplaces !== undefined) {
    if (pkgKind === "world") {
      report('a world package cannot use "replaces" in a trigger', {
        field: "replaces",
        hint: WORLD_TRIGGER_HINT,
      });
    } else {
      const rp =
        typeof rawReplaces === "string" ? parseRef(rawReplaces) : undefined;
      if (
        typeof rawReplaces !== "string" ||
        !rp ||
        !rp.package ||
        rp.key !== undefined ||
        rp.path.length > 0
      ) {
        report(
          '"replaces" must be a full trigger reference like "world#trigger-id"',
          { field: "replaces" },
        );
      } else if (pkg !== undefined && rp.package === pkg) {
        report(
          `"replaces" cannot target a trigger of the same package "${pkg}"`,
          {
            field: "replaces",
          },
        );
      } else {
        replaces = `${rp.package}#${rp.id}`;
      }
    }
  }
  const hasReplaces = rawReplaces !== undefined;

  const repeat = r.oneOf("repeat", ["every-turn", "once"] as const);
  const when = rawWhen !== undefined ? readWhen(rawWhen, report) : undefined;
  const event =
    rawEvent !== undefined
      ? readBoundedText(rawEvent, "event", "event", MAX_EVENT, report)
      : undefined;
  const chance =
    rawChance !== undefined ? readChance(rawChance, report) : undefined;

  if (!hasReplaces && rawWhen === undefined && rawEvent === undefined) {
    report('trigger needs "when" or "event"');
  }

  const hasDo = rawDo !== undefined;
  const hasCases = rawCases !== undefined;
  const hasForbid = rawForbid !== undefined;
  const effectCount = Number(hasDo) + Number(hasCases) + Number(hasForbid);
  if (effectCount === 0) {
    report('trigger needs one of "do", "cases" or "forbid"');
  } else if (effectCount > 1) {
    if (hasDo && hasCases)
      report('trigger cannot have both "do" and "cases"', { field: "cases" });
    if (hasForbid)
      report('trigger cannot combine "forbid" with "do" or "cases"', {
        field: "forbid",
      });
  }

  let outcomes: readonly Outcome[] | undefined;
  let forbid: string | undefined;

  const doOpts: ReadDoOptions = { pkgKind, pkg, hasEach: false };
  if (hasDo) {
    const actions = readDo(rawDo, report, "do", doOpts);
    if (actions) outcomes = [{ do: actions }];
  }
  if (hasCases) {
    if (!hasReplaces && rawEvent === undefined)
      report('"cases" requires "event"', { field: "cases" });
    const parsed = readCases(rawCases, report, doOpts);
    if (parsed && !hasDo) outcomes = parsed;
  }
  if (hasForbid) {
    forbid = readBoundedText(rawForbid, "forbid", "forbid", MAX_FORBID, report);
    if (!hasReplaces && rawWhen === undefined)
      report('"forbid" requires "when"', { field: "forbid" });
    if (rawEvent !== undefined)
      report('"forbid" cannot be used with "event"', { field: "event" });
    if (rawRepeat !== undefined)
      report('"forbid" cannot be used with "repeat"', { field: "repeat" });
    if (rawChance !== undefined)
      report('"forbid" cannot be used with "chance"', { field: "chance" });
  }

  if (repeat === "every-turn") {
    if (rawEvent !== undefined)
      report('"every-turn" cannot be used with "event"', { field: "repeat" });
    for (const outcome of outcomes ?? []) {
      for (const action of outcome.do) {
        if (action.kind === "reveal" || action.kind === "end") {
          report(`"every-turn" trigger cannot use "${action.kind}"`, {
            field: action.field,
          });
        }
      }
    }
  }

  if (hasReplaces && replaces === undefined) return undefined;

  if (hasForbid && effectCount === 1 && forbid !== undefined) {
    return {
      ...(replaces !== undefined ? { replaces } : {}),
      ...(when !== undefined ? { when } : {}),
      outcomes: [],
      forbid,
    };
  }
  if (effectCount === 1 && outcomes !== undefined) {
    return {
      ...(replaces !== undefined ? { replaces } : {}),
      ...(when !== undefined ? { when } : {}),
      ...(event !== undefined ? { event } : {}),
      ...(repeat !== undefined ? { repeat } : {}),
      ...(chance !== undefined ? { chance } : {}),
      outcomes,
    };
  }
  return undefined;
}

function readEachTriggerFields(
  raw: {
    readonly rawEach: Json;
    readonly rawReplaces: Json | undefined;
    readonly rawWhen: Json | undefined;
    readonly rawEvent: Json | undefined;
    readonly rawRepeat: Json | undefined;
    readonly rawChance: Json | undefined;
    readonly rawDo: Json | undefined;
    readonly rawCases: Json | undefined;
    readonly rawForbid: Json | undefined;
  },
  report: Report,
  pkgKind?: PackageInfo["kind"],
  pkg?: string,
): TriggerFields | undefined {
  let ok = true;
  if (pkgKind === "world") {
    report('a world package cannot use "each" in a trigger', {
      field: "each",
      hint: WORLD_TRIGGER_HINT,
    });
    ok = false;
  }

  const ep =
    typeof raw.rawEach === "string" ? parseRef(raw.rawEach) : undefined;
  let eachType: string | undefined;
  if (
    typeof raw.rawEach === "string" &&
    ep &&
    ep.key === undefined &&
    ep.path.length === 0
  ) {
    eachType = raw.rawEach.trim();
  } else {
    report('"each" must be a type reference', { field: "each" });
    ok = false;
  }

  for (const [name, value] of [
    ["replaces", raw.rawReplaces],
    ["when", raw.rawWhen],
    ["repeat", raw.rawRepeat],
    ["chance", raw.rawChance],
    ["cases", raw.rawCases],
    ["forbid", raw.rawForbid],
  ] as const) {
    if (value !== undefined) {
      report(`"each" trigger cannot have "${name}"`, { field: name });
      ok = false;
    }
  }

  let eventField: string | undefined;
  if (raw.rawEvent === undefined) {
    report('"each" trigger needs "event" (the event field name of the type)', {
      field: "event",
    });
    ok = false;
  } else if (
    typeof raw.rawEvent === "string" &&
    isItemId(raw.rawEvent.trim())
  ) {
    eventField = raw.rawEvent.trim();
  } else {
    report('"event" with "each" must be a field name', { field: "event" });
    ok = false;
  }

  let actions: readonly TriggerAction[] | undefined;
  if (raw.rawDo === undefined) {
    report('"each" trigger needs "do"', { field: "do" });
    ok = false;
  } else {
    actions = readDo(raw.rawDo, report, "do", { pkgKind, pkg, hasEach: true });
    if (!actions) ok = false;
  }

  if (!ok || !eachType || !eventField || !actions) return undefined;
  return {
    each: { type: eachType, event: eventField },
    outcomes: [{ do: actions }],
  };
}

function readBoundedText(
  raw: Json,
  label: string,
  field: string,
  max: number,
  report: Report,
  trim = true,
): string | undefined {
  if (typeof raw !== "string" || !raw.trim())
    return report(`"${label}" must be non-empty text`, { field });
  const text = trim ? raw.trim() : raw;
  if (text.length > max)
    return report(`"${label}" must be at most ${max} characters`, { field });
  return text;
}

function readChance(raw: Json, report: Report): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw))
    return report('"chance" must be a number', { field: "chance" });
  if (raw <= 0 || raw >= 1)
    return report('"chance" must be greater than 0 and less than 1', {
      field: "chance",
    });
  return raw;
}

function readCases(
  raw: Json,
  report: Report,
  doOpts: ReadDoOptions,
): readonly Outcome[] | undefined {
  if (!Array.isArray(raw))
    return report('"cases" must be a list of 2 to 6 cases', { field: "cases" });
  if (raw.length < MIN_CASES || raw.length > MAX_CASES)
    return report(
      `"cases" must have between ${MIN_CASES} and ${MAX_CASES} entries`,
      { field: "cases" },
    );

  const seenIf = new Set<string>();
  return complete(
    raw.map((entry, i): Outcome | undefined => {
      const prefix = `cases[${i}]`;
      if (!isRecord(entry))
        return report(
          'each entry in "cases" must be a mapping with "if" and "do"',
          { field: prefix },
        );
      const r = reader(entry, subReport(report, prefix));
      const rawIf = r.raw("if");
      const rawDo = r.raw("do");
      r.unknown("all", true);

      let label: string | undefined;
      if (rawIf === undefined) {
        report('case needs "if"', { field: `${prefix}.if` });
      } else {
        const trimmed = readBoundedText(
          rawIf,
          "if",
          `${prefix}.if`,
          MAX_IF,
          report,
        );
        if (trimmed !== undefined) {
          const norm = trimmed.toLowerCase();
          if (seenIf.has(norm)) {
            report(`duplicate "if" "${trimmed}" in "cases"`, {
              field: `${prefix}.if`,
            });
          } else {
            seenIf.add(norm);
            label = trimmed;
          }
        }
      }

      const actions =
        rawDo === undefined
          ? report('case needs "do"', { field: `${prefix}.do` })
          : readDo(rawDo, report, `${prefix}.do`, doOpts);

      return label !== undefined && actions !== undefined
        ? { if: label, do: actions }
        : undefined;
    }),
  );
}

export function readWhen(raw: Json, report: Report): Condition | undefined {
  if (typeof raw === "string") {
    return report(
      '"when" must be a condition object; write a sentence in the "event" of a trigger',
      { field: "when", hint: 'put the sentence in "event" of a trigger' },
    );
  }
  return isRecord(raw)
    ? readCond(raw, "when", report)
    : report('"when" must be a condition object', { field: "when" });
}

/** `at` is the field path a part was written in, kept for reports after resolution. */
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
    if (key === "has") return readHas(val, field, report);
    if (key === "at") return readAt(val, field, report);
    if (key !== "turn" && !parseRef(key))
      return report(`invalid state reference "${key}"`, { field });
    const test = readComp(val, subReport(report, field));
    return test && { state: key.trim(), test, field };
  });
  const all = complete(parts);
  return all?.length === 1 ? all[0] : all && { all };
}

function readHas(
  raw: Json,
  field: string,
  report: Report,
): Condition | undefined {
  if (!isRecord(raw))
    return report('"has" must be a mapping with "who" and "thing"', { field });
  const r = reader(raw, subReport(report, field));
  const who = r.ref("who");
  const thing = r.ref("thing");
  const hasMin = r.raw("min") !== undefined;
  const min = r.number("min", true, 0, MAX_THING_COUNT);
  const hasMax = r.raw("max") !== undefined;
  const max = r.number("max", true, 0, MAX_THING_COUNT);
  r.unknown("all", true);
  if (r.raw("who") === undefined)
    report('"has" needs "who"', { field: `${field}.who` });
  if (r.raw("thing") === undefined)
    report('"has" needs "thing"', { field: `${field}.thing` });
  if (min !== undefined && max !== undefined && min > max) {
    report(`min (${min}) cannot exceed max (${max})`, {
      field: `${field}.min`,
    });
    return undefined;
  }
  if (
    !who ||
    !thing ||
    (hasMin && min === undefined) ||
    (hasMax && max === undefined)
  )
    return undefined;
  return {
    has: {
      who,
      thing,
      ...(min !== undefined ? { min } : {}),
      ...(max !== undefined ? { max } : {}),
    },
    field,
  };
}

function readAt(
  raw: Json,
  field: string,
  report: Report,
): Condition | undefined {
  if (!isRecord(raw))
    return report('"at" must be a mapping with "who" and "place"', { field });
  const r = reader(raw, subReport(report, field));
  const who = r.ref("who");
  const place = r.ref("place");
  r.unknown("all", true);
  if (r.raw("who") === undefined)
    report('"at" needs "who"', { field: `${field}.who` });
  if (r.raw("place") === undefined)
    report('"at" needs "place"', { field: `${field}.place` });
  return who && place ? { at: { who, place }, field } : undefined;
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
  prefix = "do",
  opts: ReadDoOptions = {},
): readonly TriggerAction[] | undefined {
  if (!Array.isArray(raw) || !raw.length)
    return report('"do" must be a non-empty list of actions', {
      field: prefix,
    });
  const actions = complete(
    raw.flatMap((entry, i) =>
      readAction(entry, `${prefix}[${i}]`, report, opts),
    ),
  );
  if (!actions) return undefined;
  let ends = 0;
  for (const action of actions) {
    if (action.kind === "end" && ++ends > 1) {
      report('"do" can have at most one "end" action', { field: action.field });
    }
  }
  return ends > 1 ? undefined : actions;
}

/** Reads an effect body (`when`, `repeat`, `do`) without resolving refs. */
export function readEffectBody(
  raw: Readonly<Record<string, Json>>,
  pkgKind: PackageInfo["kind"],
  report: Report,
  pkg?: string,
): Effect | undefined {
  let ok = true;
  const sub: Report = (message, opts) => {
    if (!opts?.notice) ok = false;
    return report(message, opts);
  };
  const repeat =
    raw.repeat === "once" || raw.repeat === "many"
      ? raw.repeat
      : sub('effect requires "repeat" to be "once" or "many"', {
          field: "repeat",
        });
  const when = raw.when !== undefined ? readWhen(raw.when, sub) : undefined;
  const actions = readDo(raw.do ?? null, sub, "do", {
    pkgKind,
    pkg,
    hasEach: false,
  });
  if (!ok || !actions || !repeat) return undefined;
  return {
    ...(when !== undefined ? { when } : {}),
    repeat,
    do: actions,
  };
}

function readAction(
  entry: Json,
  at: string,
  report: Report,
  opts: ReadDoOptions,
): (TriggerAction | undefined)[] {
  const fail = (message: string, field: string, hint?: string) => [
    report(message, { field, hint }),
  ];
  const entries = isRecord(entry) ? Object.entries(entry) : [];
  const hasTellTo =
    entries.length === 2 &&
    Object.hasOwn(entry as Record<string, Json>, "tell") &&
    Object.hasOwn(entry as Record<string, Json>, "to");
  if (!hasTellTo && entries.length !== 1)
    return fail(
      `each action in "do" must have exactly one of: ${ACTION_KINDS.join(", ")}`,
      at,
    );
  const [kind, body] = hasTellTo
    ? (["tell", (entry as Record<string, Json>).tell!] as const)
    : entries[0]!;
  const field = `${at}.${kind}`;
  if (kind === "tell" || kind === "end") {
    const text = readBoundedText(
      body,
      kind,
      field,
      kind === "tell" ? MAX_TELL : MAX_END,
      report,
      false,
    );
    if (!hasTellTo)
      return [text !== undefined ? { kind, text, field } : undefined];
    if (opts.pkg === MINE) {
      report(
        'mid-game rules cannot use "tell" with "to"; remove "to" to tell the host instead',
        { field: `${at}.to` },
      );
      return [undefined];
    }
    const rawTo = (entry as Record<string, Json>).to;
    const p = typeof rawTo === "string" ? parseRef(rawTo) : undefined;
    if (!p || p.key !== undefined || p.path.length > 0) {
      report('"to" in "tell" must be a character reference', {
        field: `${at}.to`,
      });
      return [undefined];
    }
    return [
      text !== undefined
        ? {
            kind: "tell",
            text,
            to: (rawTo as string).trim(),
            field: `${at}.to`,
          }
        : undefined,
    ];
  }
  if (kind === "notice") {
    if (opts.pkgKind === "world") {
      return fail(
        'a world trigger cannot use "notice"',
        field,
        WORLD_TRIGGER_HINT,
      );
    }
    const text = readBoundedText(
      body,
      "notice",
      field,
      MAX_NOTICE,
      report,
      false,
    );
    if (text === undefined) return [undefined];
    const remaining = opts.hasEach ? text.replaceAll("{name}", "") : text;
    if (/[{}]/.test(remaining)) {
      report(
        opts.hasEach
          ? 'only "{name}" is replaced in "notice"; other braces are shown as written'
          : 'braces in "notice" are not replaced outside an "each" trigger and are shown as written',
        { field, notice: true },
      );
    }
    return [{ kind: "notice", text, field }];
  }
  if (kind === "apply") {
    if (opts.pkgKind === "world") {
      return fail(
        'a world trigger cannot use "apply"',
        field,
        WORLD_TRIGGER_HINT,
      );
    }
    if (!opts.hasEach) {
      return fail('"apply" can only be used in a trigger with "each"', field);
    }
    if (typeof body !== "string" || !isItemId(body.trim())) {
      return fail('"apply" must be a field name', field);
    }
    return [{ kind: "apply", effect: body.trim(), field }];
  }
  if (kind === "reveal") {
    const p = typeof body === "string" ? parseRef(body) : undefined;
    if (
      typeof body !== "string" ||
      !p ||
      p.key !== undefined ||
      p.path.length > 0
    )
      return fail('"reveal" must be an item reference', field);
    return [{ kind: "reveal", item: body.trim(), field }];
  }
  if (kind === "set" || kind === "add") {
    if (!isRecord(body) || !Object.keys(body).length)
      return fail(`"${kind}" must map at least one state to a value`, field);
    return Object.entries(body).map(([name, value]) => {
      const own = `${field}.${name}`;
      if (!parseRef(name))
        return report(`invalid state reference "${name}"`, { field: own });
      const state = name.trim();
      if (kind === "set") return { kind, state, value, field: own };
      return typeof value === "number"
        ? { kind, state, value, field: own }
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
    return [{ kind: "give", thing, from, to, count: count ?? 1, field }];
  }
  return fail(
    `unknown trigger action "${kind}"`,
    field,
    hintOf(nearest(kind, ACTION_KINDS, 1)),
  );
}
