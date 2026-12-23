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
  MINE,
  NONE,
  PLAYER,
  SESSION,
  type FieldSpecs,
  type Item,
  type Json,
  type PackageInfo,
  type Problem,
  type RuntimeAt,
  type Source,
  type ViewButton,
} from "../types.js";
import {
  allMisfits,
  isRecord,
  MAX_THING_COUNT,
  misfit,
  toJson,
} from "../values.js";
import { parseFields, readValueSpec } from "./fields.js";
import {
  createReporter,
  reader,
  subReport,
  type RecordReader,
  type Report,
} from "./report.js";
import {
  readTriggerFields,
  readWhen,
  reportUnknownTriggerFields,
} from "./trigger-read.js";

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
const RESERVED_STATES = new Set(["turn", "all", "any", "not", "has", "at"]);
const RESERVED_HOLDERS = new Set<string>([PLAYER, NONE]);
const CREATED_TYPES = new Set(["note", "character", "place", "thing", "state"]);
const OPEN_DATA = new Set(["note", "character", "place", "thing"]);
const CLOSED_TYPES = new Set([
  "state",
  "playbook",
  "trigger",
  "type",
  "view",
  "runtime",
]);
export const KERNEL_TYPES: readonly string[] = [
  ...OPEN_DATA,
  ...CLOSED_TYPES,
  "rule",
];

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
    dedupeId(base, rawType) {
      const reserved = (id: string) =>
        (rawType === "character" || rawType === "place") &&
        RESERVED_HOLDERS.has(id.toLowerCase());
      let id = base;
      for (
        let n = 2;
        reserved(id) || taken(formatRef({ package: SESSION, id, path: [] }));
        n++
      )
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
    pkgKind?: PackageInfo["kind"];
    source?: Source;
    fallbackId?: string;
    markdownBody?: string;
    allowedTypes?: ReadonlySet<string>;
    dedupeId?: (baseId: string, rawType: string) => string;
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
  const rawType = readType(r, rep.report, opts.allowedTypes);
  const { id, name } = readIdentity(
    r,
    rep.report,
    opts.fallbackId,
    opts.dedupeId ? (base) => opts.dedupeId!(base, rawType) : undefined,
  );
  if (id) rep.setItem(id);

  if (
    opts.pkgKind === "world" &&
    (rawType === "type" || rawType === "view" || rawType === "runtime")
  ) {
    rep.report(`a world package cannot define a "${rawType}" item`, {
      field: "type",
    });
    for (const problem of local)
      if (problem.level === "error" || problem.hint) problems.push(problem);
    return undefined;
  }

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
    case "character": {
      if (
        !opts.dedupeId &&
        base.id &&
        RESERVED_HOLDERS.has(base.id.toLowerCase())
      )
        rep.report(`character id "${base.id}" is reserved`, { field: "id" });
      const rawAt = r.raw("at");
      let at: string | undefined;
      if (rawAt !== undefined) {
        const p = typeof rawAt === "string" ? parseRef(rawAt) : undefined;
        if (
          typeof rawAt === "string" &&
          p &&
          p.key === undefined &&
          !p.path.length
        )
          at = rawAt.trim();
        else
          rep.report('"at" must be a place reference', {
            field: "at",
            notice: true,
          });
      }
      const rawActs = r.raw("acts");
      let acts: string | undefined;
      if (rawActs !== undefined) {
        if (base.package === SESSION || base.package === MINE) {
          rep.report(
            'characters added or created during play cannot have "acts"; the host plays them',
            { field: "acts" },
          );
        } else if (typeof rawActs !== "string" || !rawActs.trim()) {
          rep.report('"acts" must be non-empty text', { field: "acts" });
        } else {
          acts = rawActs.trim();
        }
      }
      item = {
        ...base,
        type: "character",
        playable: r.flag("playable") ?? false,
        ...(at !== undefined ? { at } : {}),
        ...(acts !== undefined ? { acts } : {}),
      };
      break;
    }
    case "place":
      if (
        !opts.dedupeId &&
        base.id &&
        RESERVED_HOLDERS.has(base.id.toLowerCase())
      )
        rep.report(`place id "${base.id}" is reserved`, { field: "id" });
      item = { ...base, type: "place" };
      break;
    case "thing":
      item = readThing(r, base, rep.report);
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
      const fields = readTriggerFields(r, rep.report, opts.pkgKind, opts.pkg);
      if (fields) item = { ...base, type: "trigger", ...fields };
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
          : parseFields(rf, subReport(rep.report, "fields"), 1, true);
      if (fields) {
        let eventCount = 0;
        for (const [k, spec] of Object.entries(fields)) {
          if (COMMON.has(k))
            rep.report(`type field "${k}" repeats a common item field`, {
              field: `fields.${k}`,
            });
          if (spec.means === "event" && ++eventCount > 1)
            rep.report('a type can have at most one "event" field', {
              field: `fields.${k}`,
            });
        }
        item = { ...base, type: "type", fields };
      }
      break;
    }
    case "view":
      item = readView(r, base, rep.report);
      break;
    case "runtime":
      item = readRuntime(r, base, rep.report);
      break;
    default:
      item = { ...base, type: "other", typeName: rawType };
      break;
  }

  if (OPEN_DATA.has(rawType)) r.unknown("near-only");
  else if (rawType === "trigger") reportUnknownTriggerFields(r, rep.report);
  else if (rawType === "view" || rawType === "runtime") r.unknown("all", true);
  else if (CLOSED_TYPES.has(rawType)) r.unknown("all");
  const skipped = rep.failed() || !item;
  // A mistyped field is often why an item is broken, so its hint stays.
  for (const problem of local)
    if (!skipped || problem.level === "error" || problem.hint)
      problems.push(problem);
  if (skipped) return undefined;
  return { ...item!, data: r.rest() };
}

function readView(
  r: RecordReader,
  base: Omit<Extract<Item, { type: "note" }>, "type" | "always">,
  report: Report,
): Item | undefined {
  if (base.secret) {
    report("a view cannot be secret", { field: "secret" });
  }
  const list = r.ref("list");
  if (r.raw("list") === undefined) {
    report('view needs "list"', { field: "list" });
  }
  const rawShow = r.texts("show", true);
  if (r.raw("show") === undefined) {
    report('view needs "show"', { field: "show" });
  }
  const show: string[] = [];
  if (rawShow) {
    const seen = new Set<string>();
    for (const entry of rawShow) {
      const name = entry.trim();
      if (!name || !isItemId(name)) {
        report(`invalid field "${entry}" in "show"`, { field: "show" });
        continue;
      }
      if (seen.has(name)) {
        report(`duplicate field "${name}" in "show"`, { field: "show" });
        continue;
      }
      seen.add(name);
      show.push(name);
    }
  }

  let button: ViewButton | undefined;
  const rawButton = r.raw("button");
  if (rawButton !== undefined) {
    if (!isRecord(rawButton)) {
      report('"button" must be a mapping with "text" and "apply" or "run"', {
        field: "button",
      });
    } else {
      const br = reader(rawButton, subReport(report, "button"));
      const text = br.text("text")?.trim();
      if (br.raw("text") === undefined) {
        report('button needs "text"', { field: "button.text" });
      }
      const apply = br.raw("apply");
      const run = br.raw("run");
      const [key, raw] = apply !== undefined ? ["apply", apply] : ["run", run];
      const id =
        typeof raw === "string" && isItemId(raw.trim())
          ? raw.trim()
          : undefined;
      if (raw === undefined)
        report('button needs "apply" or "run"', { field: "button" });
      else if (apply !== undefined && run !== undefined)
        report('button cannot have both "apply" and "run"', {
          field: "button.run",
        });
      else if (!id)
        report(
          key === "apply"
            ? '"apply" must be a field name'
            : '"run" must be a runtime ID of this package',
          { field: `button.${key}` },
        );
      else if (text)
        button = key === "apply" ? { text, apply: id } : { text, run: id };
      br.unknown("all", true);
    }
  }

  if (!list || show.length === 0) return undefined;
  return {
    ...base,
    type: "view",
    list,
    show,
    ...(button ? { button } : {}),
  };
}

const RUNTIME_ATS: readonly RuntimeAt[] = ["call", "player", "after", "check"];
type RuntimeImpl = "function" | "agent";

interface RuntimeFieldRule {
  readonly ats: readonly RuntimeAt[];
  readonly impls?: readonly RuntimeImpl[];
}

/** Single authority for which `runtime` fields fit each `at` and implementation kind. */
const RUNTIME_FIELD_RULES: Readonly<Record<string, RuntimeFieldRule>> = {
  agent: { ats: ["call", "after"] },
  when: { ats: ["after"] },
  on: { ats: ["check"], impls: ["function"] },
  input: { ats: ["call"] },
  read: { ats: ["call", "player", "after"] },
  writes: { ats: ["call", "player", "after"] },
  creates: { ats: ["call", "player", "after"] },
  asks: { ats: ["call", "after"], impls: ["function"] },
  tools: { ats: ["call", "after"], impls: ["agent"] },
  output: { ats: ["call", "after"], impls: ["agent"] },
};

const formatRuntimeScope = (rule: RuntimeFieldRule): string => {
  const ats = rule.ats.map((a) => `"at: ${a}"`).join(", ");
  return rule.impls?.length === 1
    ? `${rule.impls[0]} runtimes with ${ats}`
    : ats;
};

function readRuntime(
  r: RecordReader,
  base: Omit<Extract<Item, { type: "note" }>, "type" | "always">,
  report: Report,
): Item | undefined {
  if (base.secret) report("a runtime cannot be secret", { field: "secret" });
  if (base.about !== undefined)
    report('a runtime cannot have "about"', { field: "about" });

  const at = r.raw("at") === undefined ? "call" : r.oneOf("at", RUNTIME_ATS);

  const hasFn = r.raw("function") !== undefined;
  const hasAgent = r.raw("agent") !== undefined;
  const fn = hasFn ? r.text("function")?.trim() : undefined;
  if (!hasFn && !hasAgent) {
    report(
      at === "check" || at === "player"
        ? `runtime with "at: ${at}" needs "function"`
        : 'runtime needs "function" or "agent"',
      { field: "function" },
    );
  } else if (hasFn && hasAgent) {
    report('runtime cannot have both "function" and "agent"', {
      field: "agent",
    });
  }
  if (fn === "default") {
    report('"function" must name a named export, not "default"', {
      field: "function",
    });
  }
  const impl: RuntimeImpl | undefined =
    hasFn && !hasAgent ? "function" : hasAgent && !hasFn ? "agent" : undefined;

  const badFields = new Set<string>();
  for (const [field, rule] of Object.entries(RUNTIME_FIELD_RULES)) {
    if (r.raw(field) === undefined) continue;
    if (field === "agent" && hasFn) continue;
    if (at !== undefined && !rule.ats.includes(at)) {
      report(
        `"${field}" is only allowed on ${formatRuntimeScope(rule)} (not "at: ${at}")`,
        { field },
      );
      badFields.add(field);
    } else if (impl && rule.impls && !rule.impls.includes(impl)) {
      report(
        `"${field}" is only allowed on ${formatRuntimeScope(rule)} (not "${impl}")`,
        { field },
      );
      badFields.add(field);
    }
  }

  const agent =
    hasAgent && !hasFn && !badFields.has("agent")
      ? r.text("agent")?.trim()
      : undefined;

  const description =
    r.raw("description") !== undefined
      ? r.text("description", true)?.trim()
      : undefined;
  if (at === "call" && !description) {
    report('runtime with "at: call" needs a non-empty "description"', {
      field: "description",
    });
  }

  let on: string | undefined;
  if (at === "check" && !badFields.has("on")) {
    const rawOn = r.raw("on");
    if (rawOn === undefined) {
      report(
        'runtime with "at: check" needs "on" ("give" or a state of this package)',
        { field: "on" },
      );
    } else if (typeof rawOn === "string" && rawOn.trim() === "give") {
      on = "give";
    } else {
      on = r.ref("on");
    }
  }

  const rawWhen = r.raw("when");
  const when =
    !badFields.has("when") && rawWhen !== undefined
      ? readWhen(rawWhen, report)
      : undefined;
  const input: FieldSpecs =
    !badFields.has("input") && r.raw("input") !== undefined
      ? (parseFields(r.raw("input")!, subReport(report, "input")) ?? {})
      : {};

  const output: FieldSpecs | undefined =
    !badFields.has("output") && r.raw("output") !== undefined
      ? parseFields(r.raw("output")!, subReport(report, "output"))
      : undefined;

  const readList = (
    field: "read" | "writes" | "creates" | "tools",
  ): string[] => {
    if (badFields.has(field) || r.raw(field) === undefined) return [];
    const out: string[] = [];
    for (const entry of r.texts(field) ?? []) {
      const trimmed = entry.trim();
      if (trimmed) out.push(trimmed);
      else report(`entry in "${field}" cannot be empty`, { field });
    }
    return out;
  };
  const read = readList("read");
  const writes = readList("writes");
  const creates = readList("creates");
  const tools = readList("tools");
  const asks =
    !badFields.has("asks") && r.raw("asks") !== undefined
      ? r.number("asks", true, 1)
      : undefined;

  if (
    !at ||
    !impl ||
    (impl === "function" && (!fn || fn === "default")) ||
    (impl === "agent" && !agent) ||
    (at === "check" && !on)
  ) {
    return undefined;
  }
  return {
    ...base,
    type: "runtime",
    at,
    ...(when ? { when } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(on !== undefined ? { on } : {}),
    ...(impl === "function" ? { fn } : { agent }),
    input,
    read,
    writes,
    creates,
    ...(asks !== undefined ? { asks } : {}),
    tools,
    ...(output !== undefined ? { output } : {}),
  };
}

function readThing(
  r: RecordReader,
  base: Omit<Extract<Item, { type: "note" }>, "type" | "always">,
  report: Report,
): Item | undefined {
  const by = r.oneOf("by", ["owner"] as const);
  if (by === "owner" && base.package === SESSION)
    report('created things cannot use "by: owner"', { field: "by" });
  const rawStock = r.raw("stock");
  const stockEntries: [string, number][] = [];
  const seenHolders = new Set<string>();
  if (rawStock !== undefined) {
    if (!isRecord(rawStock)) {
      report('"stock" must be a mapping of holder to whole number', {
        field: "stock",
      });
    } else {
      for (const [holder, count] of Object.entries(rawStock)) {
        const field = `stock.${holder}`;
        const trimmed = holder.trim();
        const parsed = parseRef(trimmed);
        if (
          !trimmed ||
          trimmed === NONE ||
          (trimmed !== PLAYER &&
            (!parsed || parsed.key !== undefined || parsed.path.length > 0))
        ) {
          report(`invalid holder "${holder}" in "stock"`, { field });
          continue;
        }
        if (seenHolders.has(trimmed)) {
          report(`duplicate holder "${trimmed}" in "stock"`, { field });
          continue;
        }
        seenHolders.add(trimmed);
        if (
          typeof count !== "number" ||
          !Number.isInteger(count) ||
          count < 1 ||
          count > MAX_THING_COUNT
        ) {
          report(
            `stock count for "${holder}" must be a whole number between 1 and ${MAX_THING_COUNT}`,
            { field },
          );
          continue;
        }
        stockEntries.push([trimmed, count]);
      }
    }
  }
  return {
    ...base,
    type: "thing",
    stock: Object.fromEntries(stockEntries),
    byOwner: by === "owner",
  };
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
  const by = r.oneOf("by", ["owner"] as const);
  if (by === "owner" && base.package === SESSION)
    report('created states cannot use "by: owner"', { field: "by" });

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
        byOwner: by === "owner",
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
