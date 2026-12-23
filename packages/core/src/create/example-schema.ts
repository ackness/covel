/**
 * Parsing and static checks for `examples` and single-file `code/index.js`
 * in `covel create`. Kept separate from `examples.ts` (which runs `openGame`)
 * so `record.ts` and `draft-check.ts` stay acyclic.
 */
import { readWhen } from "../items/trigger-read.js";
import type { Json } from "../types.js";
import { isRecord, MAX_THING_COUNT, parsePositiveInt } from "../values.js";
import type { AuthorKind, RecordedItem } from "./types.js";

export const CODE_FILE = "code/index.js";

export interface ExampleStep {
  readonly event?: string;
  readonly case?: string | number;
  readonly give?: {
    readonly thing: string;
    readonly from: string;
    readonly to: string;
    readonly count?: number;
  };
  readonly change?: {
    readonly state: string;
    readonly character?: string;
    readonly set?: Json;
    readonly add?: number;
    readonly push?: Json;
    readonly remove?: Json;
  };
  readonly press?: { readonly view: string; readonly item: string };
  readonly call?: string;
  readonly input?: Readonly<Record<string, Json>>;
  readonly returns?: Readonly<Record<string, Json>>;
  readonly wait?: number;
  readonly refused?: boolean;
  readonly then?: Readonly<Record<string, Json>>;
}

export interface AuthorExample {
  readonly title: string;
  readonly items?: readonly Readonly<Record<string, Json>>[];
  readonly steps: readonly ExampleStep[];
}

const ACTIONS = ["event", "give", "change", "press", "call", "wait"] as const;
const STEP_KEYS = new Set([
  ...ACTIONS,
  "case",
  "input",
  "returns",
  "refused",
  "then",
]);
const GIVE_KEYS = new Set(["thing", "from", "to", "count"]);
const CHANGE_KEYS = new Set([
  "state",
  "character",
  "set",
  "add",
  "push",
  "remove",
]);
const PRESS_KEYS = new Set(["view", "item"]);
const EXAMPLE_KEYS = new Set(["title", "items", "steps"]);
const COMMENTS_AND_STRINGS =
  /\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\$])*`/g;

/** Rejects imports, re-exports, dynamic `import()`, and `require()` in single-file plugin code. */
export function validatePluginCode(source: string): string | undefined {
  if (!source.trim()) return "code must be non-empty JavaScript";
  const bare = source.replace(COMMENTS_AND_STRINGS, " ");
  if (
    /(?:^|[^\w.$])import\b/.test(bare) ||
    /(?:^|[^\w.$])export\s*(?:\*(?:\s+as\s+\w+)?|\{[^}]*\})\s*from\b/.test(
      bare,
    ) ||
    /(?:^|[^\w.$])require\s*\(/.test(bare)
  ) {
    return "code/index.js must be a single self-contained file with no import or require statements";
  }
  return undefined;
}

/** Only what can happen can be tried: a table of plain text has nothing to run. */
export const needsExamples = (items: readonly RecordedItem[]): boolean =>
  items.some(({ item }) => {
    if (item.type === "runtime") return item.function !== undefined;
    if (item.type === "view") return item.button !== undefined;
    return (
      item.type === "type" &&
      isRecord(item.fields) &&
      Object.values(item.fields).some((f) =>
        /^\[?(?:event|effect)\b/.test(String(isRecord(f) ? f.kind : f).trim()),
      )
    );
  });

/** True when a step expects refusal or has a top-level `not` assertion. */
export const hasFailingStep = (examples: readonly AuthorExample[]): boolean =>
  examples.some((ex) =>
    ex.steps.some(
      (s) =>
        s.refused === true ||
        (s.then !== undefined &&
          Object.keys(s.then).length === 1 &&
          Object.hasOwn(s.then, "not")),
    ),
  );

export function examplesRequirementErrors(
  items: readonly RecordedItem[],
  examples: readonly AuthorExample[] | undefined,
  kind: AuthorKind,
): string[] {
  const errors: string[] = [];
  if (kind !== "plugin") {
    for (const ex of examples ?? []) {
      if (ex.items !== undefined)
        errors.push(
          `example "${ex.title}": "items" is only allowed for a general plugin; a ${kind} runs directly in its world`,
        );
    }
  }
  if (!needsExamples(items)) return errors;
  if (!examples || examples.length < 2) {
    errors.push(
      'a package with event or effect fields, a panel button, or a function "runtime" requires at least 2 examples in "examples"',
    );
  } else if (!hasFailingStep(examples)) {
    errors.push(
      'examples must include at least one step that should not succeed ("refused: true" or a top-level "not" in "then")',
    );
  }
  return errors;
}

const str = (v: Json | undefined): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim() : undefined;

function checkObj(
  v: Json | undefined,
  allowed: ReadonlySet<string>,
  where: string,
  errors: string[],
): Readonly<Record<string, Json>> | undefined {
  if (!isRecord(v)) {
    errors.push(`${where}: must be an object`);
    return undefined;
  }
  for (const k of Object.keys(v)) {
    if (!allowed.has(k)) errors.push(`${where}.${k}: unknown field "${k}"`);
  }
  return v;
}

function needStr(
  obj: Readonly<Record<string, Json>>,
  key: string,
  where: string,
  errors: string[],
): string | undefined {
  const s = str(obj[key]);
  if (!s) errors.push(`${where}.${key}: required`);
  return s;
}

function parseStep(
  raw: Json,
  where: string,
  errors: string[],
): ExampleStep | undefined {
  const obj = checkObj(raw, STEP_KEYS, where, errors);
  if (!obj) return undefined;
  const actions = ACTIONS.filter((k) => obj[k] !== undefined);
  if (actions.length !== 1) {
    errors.push(
      `${where}: step must have exactly one of ${ACTIONS.join(", ")}`,
    );
    return undefined;
  }
  if (obj.case !== undefined && obj.event === undefined)
    errors.push(`${where}.case: only allowed with "event"`);
  if ((obj.input !== undefined || obj.returns !== undefined) && !obj.call)
    errors.push(`${where}: "input" and "returns" are only allowed with "call"`);

  const before = errors.length;
  const out: Record<string, unknown> = {};
  const kind = actions[0]!;
  if (kind === "event") {
    out.event = needStr(obj, "event", where, errors);
    if (obj.case !== undefined) {
      const c = str(obj.case) ?? parsePositiveInt(obj.case);
      if (c === undefined)
        errors.push(`${where}.case: must be non-empty text or integer`);
      else out.case = c;
    }
  } else if (kind === "give") {
    const g = checkObj(obj.give, GIVE_KEYS, `${where}.give`, errors);
    if (g) {
      const thing = needStr(g, "thing", `${where}.give`, errors);
      const from = needStr(g, "from", `${where}.give`, errors);
      const to = needStr(g, "to", `${where}.give`, errors);
      const n = g.count !== undefined ? parsePositiveInt(g.count) : undefined;
      if (g.count !== undefined && (n === undefined || n > MAX_THING_COUNT))
        errors.push(`${where}.give.count: must be a whole number >= 1`);
      if (thing && from && to)
        out.give = {
          thing,
          from,
          to,
          ...(n !== undefined ? { count: n } : {}),
        };
    }
  } else if (kind === "change") {
    const c = checkObj(obj.change, CHANGE_KEYS, `${where}.change`, errors);
    if (c) {
      const state = needStr(c, "state", `${where}.change`, errors);
      const ops = ["set", "add", "push", "remove"].filter(
        (k) => c[k] !== undefined,
      );
      if (ops.length !== 1)
        errors.push(
          `${where}.change: specify exactly one of set, add, push, remove`,
        );
      if (
        c.add !== undefined &&
        (typeof c.add !== "number" || !Number.isFinite(c.add))
      )
        errors.push(`${where}.change.add: must be a finite number`);
      if (c.character !== undefined && !str(c.character))
        errors.push(`${where}.change.character: must be non-empty text`);
      if (state) out.change = c;
    }
  } else if (kind === "press") {
    const p = checkObj(obj.press, PRESS_KEYS, `${where}.press`, errors);
    if (p) {
      const view = needStr(p, "view", `${where}.press`, errors);
      const item = needStr(p, "item", `${where}.press`, errors);
      if (view && item) out.press = { view, item };
    }
  } else if (kind === "call") {
    out.call = needStr(obj, "call", where, errors);
    for (const k of ["input", "returns"] as const) {
      if (obj[k] !== undefined) {
        if (!isRecord(obj[k])) errors.push(`${where}.${k}: must be an object`);
        else out[k] = obj[k];
      }
    }
  } else {
    const n = parsePositiveInt(obj.wait);
    if (n === undefined || n > 100)
      errors.push(`${where}.wait: must be a positive integer (1..100)`);
    else out.wait = n;
  }

  if (obj.refused !== undefined) {
    if (typeof obj.refused !== "boolean")
      errors.push(`${where}.refused: must be true or false`);
    else if (obj.refused) out.refused = true;
  }
  if (obj.then !== undefined) {
    if (!isRecord(obj.then))
      errors.push(`${where}.then: must be a condition object`);
    else {
      readWhen(obj.then, (msg, o) => {
        errors.push(`${where}.then${o?.field ? `.${o.field}` : ""}: ${msg}`);
        return undefined;
      });
      // oxlint-disable-next-line unicorn/no-thenable -- ExampleStep schema field is named "then".
      out.then = obj.then;
    }
  }
  return errors.length === before ? (out as unknown as ExampleStep) : undefined;
}

export function parseExamples(
  raw: Json | undefined,
  where: string,
  errors: string[],
  clean = (s: string) => s.trim(),
): AuthorExample[] | undefined {
  if (!Array.isArray(raw)) {
    errors.push(`"${where}" must be a list of examples`);
    return undefined;
  }
  const out: AuthorExample[] = [];
  raw.forEach((entry, i) => {
    const at = `${where}[${i}]`;
    const obj = checkObj(entry, EXAMPLE_KEYS, at, errors);
    if (!obj) return;
    const title = typeof obj.title === "string" ? clean(obj.title) : "";
    if (!title) errors.push(`${at}.title: must be non-empty text`);
    let items: readonly Readonly<Record<string, Json>>[] | undefined;
    if (obj.items !== undefined) {
      if (!Array.isArray(obj.items) || !obj.items.every(isRecord))
        errors.push(`${at}.items: must be a list of item objects`);
      else items = obj.items;
    }
    if (!Array.isArray(obj.steps) || obj.steps.length === 0) {
      errors.push(`${at}.steps: must be a non-empty list of steps`);
      return;
    }
    const steps = obj.steps
      .map((s, j) => parseStep(s, `${at}.steps[${j}]`, errors))
      .filter((s): s is ExampleStep => s !== undefined);
    if (title && steps.length === obj.steps.length)
      out.push({ title, ...(items !== undefined ? { items } : {}), steps });
  });
  return out;
}
