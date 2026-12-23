/**
 * Detects secret item names, and secret texts copied as a whole, inside public text of the same package.
 * Shared by `organize` (rejected at `done`) and `covel check` (reported as notice).
 */
import { findType, ruleCounterRefs } from "../items/index.js";
import {
  READ_KINDS,
  type FieldSpecs,
  type Item,
  type Json,
  type LoadedPackage,
  type Problem,
  type TypeItem,
  type ValueSpec,
} from "../types.js";
import { isRecord } from "../values.js";
import { CODE_FILE } from "./example-schema.js";

export interface SecretNameLeak {
  /** Two secret items may share a name; absent when the secret is a rule. */
  readonly secretId?: string;
  readonly secretName: string;
  /** Absent when the secret is a rule. */
  readonly secretType?: Item["type"];
  /** The public text repeats the whole text of the secret item, not just its name. */
  readonly copied?: true;
  /** The secret belongs to another package (e.g. a world being extended), not this one. */
  readonly foreign?: true;
  /** Absent for a rule, and for the name of the package itself. */
  readonly itemId?: string;
  readonly itemName?: string;
  readonly itemType?: Item["type"];
  readonly sentence?: string;
  readonly field: string;
  readonly file?: string;
  readonly line?: number;
}

const ASCII_WORD = /[A-Za-z0-9_]/;
const WORDS = /\p{Ideographic}|[\p{L}\p{N}_]+/gu;
/** A shorter text ("a key") may well be said in public too. */
const MIN_COPIED_WORDS = 4;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function buildNameMatcher(name: string): RegExp | undefined {
  const trimmed = name.trim();
  if (!trimmed) return undefined;
  // A field of a table may be named after it, with "_" or "-" for the spaces.
  const escaped = trimmed.split(/\s+/).map(escapeRegExp).join("[\\s_-]+");
  const startWord = ASCII_WORD.test(trimmed[0]!);
  const endWord = ASCII_WORD.test(trimmed[trimmed.length - 1]!);
  const prefix = startWord ? "(?<![A-Za-z0-9_])" : "";
  const suffix = endWord ? "(?![A-Za-z0-9_])" : "";
  return new RegExp(`${prefix}${escaped}${suffix}`, "i");
}

const fieldOf = (fields: FieldSpecs | undefined, key: string) =>
  fields && Object.hasOwn(fields, key) ? fields[key] : undefined;

function collectJsonStrings(
  field: string,
  val: Json,
  out: { field: string; text: string }[],
  spec?: ValueSpec,
): void {
  if (typeof val === "string") {
    if (val.trim()) out.push({ field, text: val });
  } else if (Array.isArray(val)) {
    for (const entry of val) collectJsonStrings(field, entry, out);
  } else if (isRecord(val)) {
    const fields = spec?.kind === "record" ? spec.fields : undefined;
    for (const [k, v] of Object.entries(val)) {
      const sub = fieldOf(fields, k);
      if (!sub && k.trim()) out.push({ field, text: k });
      collectJsonStrings(field, v, out, sub?.spec);
    }
  }
}

function collectSpecStrings(
  field: string,
  spec: ValueSpec,
  out: { field: string; text: string }[],
): void {
  if (spec.kind === "text" && spec.options) {
    for (const opt of spec.options) {
      if (opt.trim()) out.push({ field, text: opt });
    }
  } else if (spec.kind === "record" && spec.fields) {
    for (const [k, f] of Object.entries(spec.fields)) {
      if (k.trim()) out.push({ field: `${field}.${k}`, text: k });
      collectSpecStrings(`${field}.${k}`, f.spec, out);
    }
  }
}

function collectPublicFields(
  item: Item,
  typeItem?: TypeItem,
): { readonly field: string; readonly text: string }[] {
  const out: { field: string; text: string }[] = [];
  const push = (field: string, text?: string) => {
    if (text?.trim()) out.push({ field, text });
  };
  const collectFields = (field: string, fields?: FieldSpecs) =>
    fields && collectSpecStrings(field, { kind: "record", fields }, out);
  push("name", item.name);
  push("text", item.text);
  for (const key of item.keys) push("keys", key);
  if (item.type === "state") {
    push("rule", item.rule);
    if (item.initial !== null)
      collectJsonStrings("value", item.initial, out, item.spec);
    collectSpecStrings("options", item.spec, out);
  }
  if (item.type === "playbook") push("summary", item.summary);
  // Panels head their columns with the names of the fields.
  if (item.type === "type") collectFields("fields", item.fields);
  if (item.type === "view") {
    push("button", item.button?.text);
    // Table columns are checked on `type`; list-state views name their own.
    const cols = typeItem
      ? item.show.filter(
          (c) => c !== "name" && c !== "text" && !fieldOf(typeItem.fields, c),
        )
      : item.show;
    for (const col of cols) push("show", col);
  }
  if (item.type === "runtime") {
    // Host models see a runtime's description and parameter schema as a tool definition.
    push("description", item.description);
    push("agent", item.agent);
    collectFields("input", item.input);
    collectFields("output", item.output);
  }
  for (const [key, val] of Object.entries(item.data)) {
    const fieldSpec = fieldOf(typeItem?.fields, key);
    // Defined column names are checked on `type`; only free keys are checked on rows.
    if (!fieldSpec) push(key, key);
    // Panels only reveal completed steps and the current step, so steps 2+ of an event list do not leak secrets.
    if (
      fieldSpec?.means === "event" &&
      fieldSpec.spec.kind === "list" &&
      Array.isArray(val)
    ) {
      if (val.length > 0) collectJsonStrings(key, val[0]!, out);
    } else {
      collectJsonStrings(key, val, out, fieldSpec?.spec);
    }
  }
  return out;
}

function resolveItemType(
  item: Item,
  allTypes: readonly TypeItem[],
  pkg: LoadedPackage,
): TypeItem | undefined {
  if (allTypes.length === 0) return undefined;
  if (item.type === "other" && item.definedBy) {
    const byRef = allTypes.find((t) => t.ref === item.definedBy);
    if (byRef) return byRef;
  }
  const name =
    item.type === "other"
      ? item.typeName
      : item.type === "view"
        ? item.list
        : undefined;
  if (
    !name ||
    (item.type === "view" &&
      pkg.items.some(
        (i) => i.type === "state" && (i.id === name || i.ref === name),
      ))
  )
    return undefined;
  const found = findType(allTypes, name, pkg.info?.id ?? "");
  return found.ok ? found.type : undefined;
}

interface Secret {
  readonly id?: string;
  readonly name: string;
  readonly re: RegExp;
  readonly secretType?: Item["type"];
  readonly copied?: true;
  readonly foreign?: true;
}

const isReadKind = (raw: string): boolean =>
  (READ_KINDS as readonly string[]).includes(raw);

/** The kernel guards own secrets an agent reads/writes, except a secret state's display name (`secret-copy.ts`). */
function maySay(
  item: Item,
  { id, secretType, copied, foreign }: Secret,
  pkgId: string,
): boolean {
  if (item.type !== "runtime" || foreign || id === undefined) return false;
  if (secretType === "state" && !copied) return false;
  const names = (refs: readonly string[], bareOk: boolean) =>
    refs.includes(`${pkgId}#${id}`) || (bareOk && refs.includes(id));
  return (
    names(item.read, !isReadKind(id)) ||
    (secretType === "state" && names(item.writes, id !== "thing"))
  );
}

/** Matches a public text that repeats all of `text`, if that says enough to be told apart. */
function copyOf(text: string, base: Omit<Secret, "re">): Secret[] {
  const sentence = text.replace(/^[\p{P}\s]+|[\p{P}\s]+$/gu, "");
  const re = buildNameMatcher(sentence);
  const words = sentence.match(WORDS)?.length ?? 0;
  return re && words >= MIN_COPIED_WORDS ? [{ ...base, re, copied: true }] : [];
}

const leakOf = ({ id, name, secretType, copied, foreign }: Secret) => ({
  ...(id !== undefined ? { secretId: id } : {}),
  secretName: name,
  ...(secretType ? { secretType } : {}),
  ...(copied ? { copied } : {}),
  ...(foreign ? { foreign } : {}),
});

/** Finds every secret that the package's own name, a public item, a character's `acts`, a public rule, or `code/index.js` (foreign secrets only) gives away. */
export function findSecretNameLeaks(
  pkg: LoadedPackage,
  types?: readonly TypeItem[],
  extraSecretPkgs?: readonly LoadedPackage[],
  code?: string,
): SecretNameLeak[] {
  const secrets: Secret[] = [];
  const collectFrom = (source: LoadedPackage, foreign?: true) => {
    const counters = ruleCounterRefs(source);
    const tag = foreign ? `${source.info?.id ?? ""}#` : "";
    const f = foreign ? { foreign } : {};
    for (const item of source.items) {
      if (!item.secret || item.type === "trigger" || counters.has(item.ref)) {
        continue;
      }
      const name = item.name.trim();
      const re = buildNameMatcher(name);
      const id = `${tag}${item.id}`;
      const base = { id, name, secretType: item.type, ...f };
      if (re) secrets.push({ ...base, re });
      secrets.push(...copyOf(item.text, base));
    }
    for (const { secret, sentence } of source.rules) {
      if (secret) secrets.push(...copyOf(sentence, { name: sentence, ...f }));
    }
  };
  collectFrom(pkg);
  for (const extra of extraSecretPkgs ?? []) collectFrom(extra, true);
  if (secrets.length === 0) return [];

  const typeMap = new Map<string, TypeItem>();
  for (const item of pkg.items) {
    if (item.type === "type") typeMap.set(item.ref, item);
  }
  for (const t of types ?? []) {
    if (!typeMap.has(t.ref)) typeMap.set(t.ref, t);
  }
  const allTypes = [...typeMap.values()];
  const pkgId = pkg.info?.id ?? "";

  const leaks: SecretNameLeak[] = [];
  const seen = new Set<string>();
  const addLeak = (leak: SecretNameLeak) => {
    const key = JSON.stringify(leak);
    if (seen.has(key)) return;
    seen.add(key);
    leaks.push(leak);
  };

  for (const field of ["name", "description"] as const) {
    for (const secret of secrets) {
      if (!secret.re.test(pkg.info?.[field] ?? "")) continue;
      addLeak({
        ...leakOf(secret),
        field,
        file: "package.yaml",
      });
    }
  }

  for (const item of pkg.items) {
    const fields =
      item.secret || item.type === "trigger"
        ? []
        : collectPublicFields(item, resolveItemType(item, allTypes, pkg));
    if (item.type === "character" && item.acts?.trim())
      fields.push({ field: "acts", text: item.acts });
    for (const { field, text } of fields) {
      for (const secret of secrets) {
        if (field === "acts" && !secret.foreign && secret.id === item.id)
          continue;
        if (field === "agent" && maySay(item, secret, pkgId)) continue;
        if (!secret.re.test(text)) continue;
        addLeak({
          ...leakOf(secret),
          itemId: item.id,
          itemName: item.name,
          itemType: item.type,
          field,
          file: item.source?.file,
          line: item.source?.fields?.[field] ?? item.source?.line,
        });
      }
    }
  }

  for (const rule of pkg.rules) {
    if (rule.secret) continue;
    for (const secret of secrets) {
      if (!secret.re.test(rule.sentence)) continue;
      addLeak({
        ...leakOf(secret),
        sentence: rule.sentence,
        field: "rule",
        file: rule.file,
        line: rule.line,
      });
    }
  }

  for (const secret of code ? secrets : []) {
    // Own secrets may be revealed by code intentionally; only foreign secrets are checked.
    if (!secret.foreign) continue;
    const m = new RegExp(`(?<!#)${secret.re.source}`, secret.re.flags).exec(
      code!,
    );
    if (m)
      addLeak({
        ...leakOf(secret),
        field: "code",
        file: CODE_FILE,
        line: code!.slice(0, m.index).split("\n").length,
      });
  }

  return leaks;
}

/** How the public text gives the secret away, to follow what it stands in. */
export const describeLeak = ({
  secretId,
  secretName,
  copied,
}: SecretNameLeak): string =>
  (copied ? "repeats the text of secret" : "mentions secret item") +
  ` "${secretName}"${secretId !== undefined ? ` (${secretId})` : ""}`;

/** What may be done about it; `holder` is what the public text belongs to, if that can be secret at all. */
export function leakRemedy(
  leak: SecretNameLeak,
  subject: string,
  holder?: string,
  pkgId?: string,
): string {
  const { secretId, secretName, secretType, copied, foreign, itemType, field } =
    leak;
  const inActs = itemType === "character" && field === "acts";
  const inAgent = itemType === "runtime" && field === "agent";
  const canHide =
    holder !== undefined &&
    !inActs &&
    !["type", "view", "runtime"].includes(itemType ?? "");
  // Secret state display names are not guarded by `secret-copy.ts`, so `read` cannot help.
  const canRead =
    inAgent &&
    !foreign &&
    secretId !== undefined &&
    (secretType !== "state" || copied);
  const readRef =
    pkgId && secretId && isReadKind(secretId)
      ? `${pkgId}#${secretId}`
      : secretId;
  const where =
    field === "code" ? CODE_FILE : inAgent ? '"agent"' : "public text";
  const ways = [
    inActs
      ? `remove ${subject} from "acts" (tell the character privately through a secret rule instead)`
      : `remove ${subject} from ${where}`,
    ...(canRead
      ? [`add "${readRef}" to "read", so that the kernel keeps it untold`]
      : []),
    ...(canHide ? [`mark ${holder} secret: true`] : []),
    ...(copied || foreign ? [] : [`give "${secretName}" a longer name`]),
  ];
  return ways.length > 2
    ? `${ways.slice(0, -1).join(", ")}, or ${ways.at(-1)}`
    : ways.join(" or ");
}

/** Converts leaks into `notice` Problems for `covel check`. */
export function secretLeakProblems(
  pkg: LoadedPackage,
  types?: readonly TypeItem[],
  extraSecretPkgs?: readonly LoadedPackage[],
  code?: string,
): Problem[] {
  const pkgId = pkg.info?.id;
  return findSecretNameLeaks(pkg, types, extraSecretPkgs, code).map((leak) => {
    const { secretName, copied, field } = leak;
    const inRule = leak.sentence !== undefined;
    const inActs = leak.itemType === "character" && field === "acts";
    return {
      level: "notice",
      message: `${inActs ? 'character "acts"' : field === "code" ? CODE_FILE : `public ${inRule ? `rule "${leak.sentence}"` : field}`} ${describeLeak(leak)}`,
      hint: leakRemedy(
        leak,
        copied ? "it" : `"${secretName}"`,
        inRule
          ? "the rule"
          : leak.itemId !== undefined
            ? "this item"
            : undefined,
        pkgId,
      ),
      ...(pkgId !== undefined ? { package: pkgId } : {}),
      ...(leak.file !== undefined ? { file: leak.file } : {}),
      ...(leak.line !== undefined ? { line: leak.line } : {}),
      ...(leak.itemId !== undefined ? { item: leak.itemId } : {}),
      field,
    };
  });
}
