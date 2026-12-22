/**
 * Reads one item record according to SPEC.md. Shared by loadPackage and
 * parseCreated so authored and runtime-created items follow identical rules.
 */
import {
  formatRef,
  idFromName,
  isItemId,
  numberedId,
  parseRef,
} from "../refs.js";
import {
  SESSION,
  type Item,
  type Json,
  type Problem,
  type Source,
} from "../types.js";
import { allMisfits, isRecord, misfit, toJson } from "../values.js";
import { parseFields, readValueSpec } from "./fields.js";
import {
  createReporter,
  reader,
  subReport,
  type RecordReader,
  type Report,
} from "./report.js";
import { readDo, readWhen } from "./trigger-read.js";

const COMMON = new Set([
  "type",
  "id",
  "name",
  "text",
  "secret",
  "about",
  "keys",
]);
/** The keeper reads the rules of all states every turn. */
const MAX_RULE = 500;
const RESERVED_STATES = new Set(["turn", "all", "any", "not"]);
const CREATED_TYPES = new Set(["note", "character", "state"]);
const OPEN_DATA = new Set(["note", "character", "view"]);
const CLOSED_TYPES = new Set(["state", "playbook", "trigger", "type"]);
export const KERNEL_TYPES: readonly string[] = [...OPEN_DATA, ...CLOSED_TYPES];

export type ParseCreatedResult =
  | { readonly ok: true; readonly item: Item }
  | { readonly ok: false; readonly reason: string };

export function parseCreated(
  input: Json,
  taken: (ref: string) => boolean,
): ParseCreatedResult {
  const clean = toJson(input);
  if (!clean.ok) return { ok: false, reason: clean.reason };
  if (!isRecord(clean.value))
    return { ok: false, reason: "created item must be an object" };
  const problems: Problem[] = [];
  const item = readItem(clean.value, problems, {
    pkg: SESSION,
    allowedTypes: CREATED_TYPES,
    dedupeId(base) {
      let id = base;
      for (let n = 2; taken(formatRef({ package: SESSION, id, path: [] })); n++)
        id = numberedId(base, n);
      return id;
    },
  });
  return item
    ? { ok: true, item }
    : {
        ok: false,
        reason:
          problems.find((p) => p.level === "error")?.message ?? "invalid item",
      };
}

export function readItem(
  raw: Readonly<Record<string, Json>>,
  problems: Problem[],
  opts: {
    pkg: string;
    source?: Source;
    fallbackId?: string;
    markdownBody?: string;
    allowedTypes?: ReadonlySet<string>;
    dedupeId?: (baseId: string) => string;
  },
): Item | undefined {
  const local: Problem[] = [];
  const rep = createReporter(local, {
    package: opts.pkg,
    source: opts.source,
  });
  // Known before anything else is read, so that every report can name the item.
  if (typeof raw.id === "string" && isItemId(raw.id)) rep.setItem(raw.id);
  const r = reader(raw, rep.report);
  const { id, name } = readIdentity(
    r,
    rep.report,
    opts.fallbackId,
    opts.dedupeId,
  );
  if (id) rep.setItem(id);
  const rawType = readType(r, rep.report, opts.allowedTypes);

  const base = {
    ref: id ? formatRef({ package: opts.pkg, id, path: [] }) : "",
    package: opts.pkg,
    id,
    name,
    text: readText(r, rawType, id, opts.markdownBody, rep.report),
    secret: r.flag("secret") ?? false,
    about: r.ref("about"),
    keys: r.texts("keys") ?? [],
    source: opts.source,
    data: {} as Readonly<Record<string, Json>>,
  };

  let item: Item | undefined;
  switch (rawType) {
    case "note":
      item = { ...base, type: "note", always: r.flag("always") ?? false };
      break;
    case "character":
      item = {
        ...base,
        type: "character",
        playable: r.flag("playable") ?? false,
      };
      break;
    case "state":
      item = readState(r, base, rep.report);
      break;
    case "playbook": {
      const summary = r.text("summary", true)?.trim();
      if (!summary)
        rep.report('playbook has no "summary"; using its name', {
          field: "summary",
          notice: true,
        });
      item = { ...base, type: "playbook", summary: summary || name };
      break;
    }
    case "trigger": {
      const once = r.flag("once") ?? false;
      const [w, d] = [r.raw("when"), r.raw("do")];
      const when =
        w === undefined
          ? rep.report('trigger needs "when"', { field: "when" })
          : readWhen(w, rep.report);
      const actions =
        d === undefined
          ? rep.report('trigger needs "do"', { field: "do" })
          : readDo(d, rep.report);
      if (when !== undefined && actions !== undefined)
        item = { ...base, type: "trigger", when, once, do: actions };
      break;
    }
    case "type": {
      if (base.secret)
        rep.report("a type cannot be secret; it is there for others to use", {
          field: "secret",
        });
      const rf = r.raw("fields");
      const fields =
        rf === undefined
          ? rep.report('type item needs "fields"', { field: "fields" })
          : parseFields(rf, subReport(rep.report, "fields"));
      if (fields) {
        for (const k of Object.keys(fields))
          if (COMMON.has(k))
            rep.report(`type field "${k}" repeats a common item field`, {
              field: `fields.${k}`,
            });
        item = { ...base, type: "type", fields };
      }
      break;
    }
    case "view":
      rep.report("custom panels are not shown yet", {
        field: "type",
        notice: true,
      });
      item = { ...base, type: "view" };
      break;
    default:
      item = { ...base, type: "other", typeName: rawType };
      break;
  }

  if (OPEN_DATA.has(rawType)) r.unknown("near-only");
  else if (CLOSED_TYPES.has(rawType)) r.unknown("all");
  const skipped = rep.failed() || !item;
  // A mistyped field is often why an item is broken, so its hint stays.
  for (const problem of local)
    if (!skipped || problem.level === "error" || problem.hint)
      problems.push(problem);
  return skipped ? undefined : { ...item!, data: r.rest() };
}

function readState(
  r: RecordReader,
  base: Omit<Extract<Item, { type: "note" }>, "type" | "always">,
  report: Report,
): Item | undefined {
  if (base.id && RESERVED_STATES.has(base.id))
    report(`state id "${base.id}" is reserved`, { field: "id" });
  const initial: Json = r.raw("value") ?? null;
  const each = r.oneOf("each", ["character"] as const);
  let rule = r.text("rule", true);
  if (rule !== undefined && rule.length > MAX_RULE) {
    report(`"rule" is cut after ${MAX_RULE} characters`, {
      field: "rule",
      hint: "put the rest into a note or a playbook",
      notice: true,
    });
    rule = rule.slice(0, MAX_RULE);
  }
  const by = r.oneOf("by", ["code"] as const);
  if (by === "code" && base.package === SESSION)
    report('created states cannot use "by: code"', { field: "by" });

  const spec = readValueSpec(r, report, 1, initial);
  if (spec?.kind === "record" && spec.fields && isRecord(initial))
    for (const { field, reason } of allMisfits(spec.fields, initial))
      report(`initial value: ${reason}`, { field: `value.${field}` });
  else if (spec && initial !== null) {
    const reason = misfit(spec, initial);
    if (reason) report(`initial value ${reason}`, { field: "value" });
  }
  return spec
    ? {
        ...base,
        type: "state",
        spec,
        initial,
        each,
        rule,
        byCode: by === "code",
      }
    : undefined;
}

function readType(
  r: RecordReader,
  report: Report,
  allowed?: ReadonlySet<string>,
): string {
  const raw = r.raw("type");
  let name = "note";
  if (raw !== undefined) {
    const p = typeof raw === "string" ? parseRef(raw) : undefined;
    if (typeof raw === "string" && p && p.key === undefined && !p.path.length)
      name = raw.trim();
    else report('"type" must be a valid type name', { field: "type" });
  }
  if (allowed && !allowed.has(name))
    report(`type "${name}" is not allowed; use ${[...allowed].join(", ")}`, {
      field: "type",
    });
  return name;
}

function readIdentity(
  r: RecordReader,
  report: Report,
  fallbackId?: string,
  dedupeId?: (id: string) => string,
) {
  const name = r.text("name");
  const rawId = r.raw("id");
  const derive = (label: string, src: string) =>
    idFromName(src) ||
    report(
      `cannot derive an id from ${label} "${src}"; give an explicit "id"`,
      {
        field: "id",
        hint: 'add an "id" using letters, digits, "-" or "_"',
      },
    );

  let base: string | undefined;
  if (rawId !== undefined)
    base =
      typeof rawId === "string" && isItemId(rawId)
        ? rawId
        : report('"id" must be at most 128 letters, digits, "-" and "_"', {
            field: "id",
          });
  else if (name !== undefined) base = derive("name", name);
  else if (fallbackId !== undefined) base = derive("file name", fallbackId);
  else report('item needs "id" or "name"', { field: "id" });

  return {
    id: base ? (dedupeId ? dedupeId(base) : base) : "",
    name: name ?? base ?? "",
  };
}

function readText(
  r: RecordReader,
  type: string,
  id: string,
  body: string | undefined,
  report: Report,
) {
  const field = r.text("text", true);
  if (body === undefined) return field ?? "";
  const trimmed = body.trim();
  if (trimmed) {
    if (field?.trim())
      report('Markdown body overrides "text" in frontmatter', {
        field: "text",
        notice: true,
      });
    return trimmed;
  }
  if (type === "note")
    report(`Markdown note "${id}" has an empty body`, { notice: true });
  return field ?? "";
}
