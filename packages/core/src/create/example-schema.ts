/**
 * Parsing and static checks for `examples` and single-file `code/index.js`
 * in `covel create`. Kept separate from `examples.ts` (which runs `openGame`)
 * so `record.ts` and `draft-check.ts` stay acyclic.
 */
import { readWhen } from "../items/trigger-read.js";
import type { Json } from "../types.js";
import { isRecord, parsePositiveInt } from "../values.js";
import type { AuthorKind, RecordedItem } from "./types.js";

export const CODE_FILE = "code/index.js";

export interface ExampleStep {
  readonly event?: string;
  readonly case?: string | number;
  readonly give?: Readonly<Record<string, Json>>;
  readonly change?: Readonly<Record<string, Json>>;
  readonly press?: Readonly<Record<string, Json>>;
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
const STEP_KEYS = new Set<string>([
  ...ACTIONS,
  "case",
  "input",
  "returns",
  "refused",
  "then",
]);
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
  const errors =
    kind === "plugin"
      ? []
      : (examples ?? [])
          .filter((ex) => ex.items !== undefined)
          .map(
            (ex) =>
              `example "${ex.title}": "items" is only allowed for a general plugin; a ${kind} runs directly in its world`,
          );
  if (!needsExamples(items)) return errors;
  if (!examples || examples.length < 2)
    errors.push(
      'a package with event or effect fields, a panel button, or a function "runtime" requires at least 2 examples in "examples"',
    );
  else if (!hasFailingStep(examples))
    errors.push(
      'examples must include at least one step that should not succeed ("refused: true" or a top-level "not" in "then")',
    );
  return errors;
}

function checkObj(
  v: Json | undefined,
  allowed: ReadonlySet<string>,
  where: string,
  errors: string[],
) {
  if (!isRecord(v)) return void errors.push(`${where}: must be an object`);
  for (const k of Object.keys(v))
    if (!allowed.has(k)) errors.push(`${where}.${k}: unknown field "${k}"`);
  return v;
}

/** Validates outer step shape only; the engine checks tool fields and names when running. */
function parseStep(
  raw: Json,
  where: string,
  errors: string[],
): ExampleStep | undefined {
  const obj = checkObj(raw, STEP_KEYS, where, errors);
  if (!obj) return undefined;
  const actions = ACTIONS.filter((k) => obj[k] !== undefined);
  if (actions.length !== 1)
    return void errors.push(
      `${where}: step must have exactly one of ${ACTIONS.join(", ")}`,
    );
  if (obj.case !== undefined && obj.event === undefined)
    errors.push(`${where}.case: only allowed with "event"`);
  if ((obj.input !== undefined || obj.returns !== undefined) && !obj.call)
    errors.push(`${where}: "input" and "returns" are only allowed with "call"`);

  const before = errors.length;
  const out: Record<string, unknown> = {};
  const kind = actions[0]!;
  if (kind === "wait") {
    const n = parsePositiveInt(obj.wait);
    if (n === undefined || n > 100)
      errors.push(`${where}.wait: must be a positive integer (1..100)`);
    else out.wait = n;
  } else if (kind === "event" || kind === "call") {
    const s = typeof obj[kind] === "string" ? obj[kind].trim() : "";
    if (!s) errors.push(`${where}.${kind}: must be non-empty text`);
    else out[kind] = s;
    if (obj.case !== undefined) out.case = obj.case;
    for (const k of ["input", "returns"] as const) {
      if (obj[k] === undefined) continue;
      if (!isRecord(obj[k])) errors.push(`${where}.${k}: must be an object`);
      else out[k] = obj[k];
    }
  } else if (!isRecord(obj[kind]))
    errors.push(`${where}.${kind}: must be an object`);
  else out[kind] = obj[kind];

  if (obj.refused !== undefined && typeof obj.refused !== "boolean")
    errors.push(`${where}.refused: must be true or false`);
  else if (obj.refused) out.refused = true;
  if (obj.then !== undefined) {
    if (!isRecord(obj.then))
      errors.push(`${where}.then: must be a condition object`);
    else {
      readWhen(obj.then, (m, o) => {
        errors.push(`${where}.then${o?.field ? `.${o.field}` : ""}: ${m}`);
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
  if (!Array.isArray(raw))
    return void errors.push(`"${where}" must be a list of examples`);
  const out: AuthorExample[] = [];
  raw.forEach((entry, i) => {
    const at = `${where}[${i}]`;
    const obj = checkObj(entry, EXAMPLE_KEYS, at, errors);
    if (!obj) return;
    const title = typeof obj.title === "string" ? clean(obj.title) : "";
    if (!title) errors.push(`${at}.title: must be non-empty text`);
    if (
      obj.items !== undefined &&
      (!Array.isArray(obj.items) || !obj.items.every(isRecord))
    )
      errors.push(`${at}.items: must be a list of item objects`);
    if (!Array.isArray(obj.steps) || obj.steps.length === 0)
      return void errors.push(`${at}.steps: must be a non-empty list of steps`);
    const steps = obj.steps
      .map((s, j) => parseStep(s, `${at}.steps[${j}]`, errors))
      .filter((s): s is ExampleStep => s !== undefined);
    if (title && steps.length === obj.steps.length)
      out.push({
        title,
        ...(Array.isArray(obj.items) ? { items: obj.items } : {}),
        steps,
      });
  });
  return out;
}
