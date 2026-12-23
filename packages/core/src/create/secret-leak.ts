/**
 * Detects secret item names, and secret texts copied as a whole, inside public text of the same package.
 * Shared by `organize` (rejected at `done`) and `covel check` (reported as notice).
 */
import { findType, ruleCounterRefs } from "../items/index.js";
import type {
  Item,
  Json,
  LoadedPackage,
  Problem,
  TypeItem,
  ValueSpec,
} from "../types.js";
import { isRecord } from "../values.js";

export interface SecretNameLeak {
  /** Two secret items may share a name; absent when the secret is a rule. */
  readonly secretId?: string;
  readonly secretName: string;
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
  // A field of a table may be named after it, with "_" for the spaces.
  const escaped = trimmed.split(/\s+/).map(escapeRegExp).join("[\\s_]+");
  const startWord = ASCII_WORD.test(trimmed[0]!);
  const endWord = ASCII_WORD.test(trimmed[trimmed.length - 1]!);
  const prefix = startWord ? "(?<![A-Za-z0-9_])" : "";
  const suffix = endWord ? "(?![A-Za-z0-9_])" : "";
  return new RegExp(`${prefix}${escaped}${suffix}`, "i");
}

function collectJsonStrings(
  field: string,
  val: Json,
  out: { field: string; text: string }[],
): void {
  if (typeof val === "string") {
    if (val.trim()) out.push({ field, text: val });
  } else if (Array.isArray(val)) {
    for (const entry of val) collectJsonStrings(field, entry, out);
  } else if (isRecord(val)) {
    for (const [k, v] of Object.entries(val)) {
      if (k.trim()) out.push({ field, text: k });
      collectJsonStrings(field, v, out);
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
  if (item.name.trim()) out.push({ field: "name", text: item.name });
  if (item.text.trim()) out.push({ field: "text", text: item.text });
  for (const key of item.keys) {
    if (key.trim()) out.push({ field: "keys", text: key });
  }
  if (item.type === "state") {
    if (item.rule?.trim()) out.push({ field: "rule", text: item.rule });
    if (item.initial !== null) collectJsonStrings("value", item.initial, out);
    collectSpecStrings("options", item.spec, out);
  }
  if (item.type === "playbook" && item.summary.trim()) {
    out.push({ field: "summary", text: item.summary });
  }
  // Panels head their columns with the names of the fields.
  if (item.type === "type")
    collectSpecStrings("fields", { kind: "record", fields: item.fields }, out);
  if (item.type === "view" && item.button)
    out.push({ field: "button", text: item.button.text });
  if (item.type === "runtime" && item.agent)
    out.push({ field: "agent", text: item.agent });
  for (const [key, val] of Object.entries(item.data)) {
    if (key.trim()) out.push({ field: key, text: key });
    const fieldSpec = typeItem?.fields[key];
    // Panels only reveal completed steps and the current step, so steps 2+ of an event list do not leak secrets.
    if (
      fieldSpec?.means === "event" &&
      fieldSpec.spec.kind === "list" &&
      Array.isArray(val)
    ) {
      if (val.length > 0) collectJsonStrings(key, val[0]!, out);
    } else {
      collectJsonStrings(key, val, out);
    }
  }
  return out;
}

function resolveItemType(
  item: Item,
  allTypes: readonly TypeItem[],
  pkgId: string,
): TypeItem | undefined {
  if (item.type !== "other" || allTypes.length === 0) return undefined;
  if (item.definedBy) {
    const byRef = allTypes.find((t) => t.ref === item.definedBy);
    if (byRef) return byRef;
  }
  const found = findType(allTypes, item.typeName, pkgId);
  return found.ok ? found.type : undefined;
}

interface Secret {
  readonly id?: string;
  readonly name: string;
  readonly re: RegExp;
  readonly copied?: true;
  readonly foreign?: true;
}

/** The kernel keeps an agent from telling the secrets it was given; it cannot guard one that it does not know of. */
const maySay = (item: Item, { id, foreign }: Secret, pkgId: string): boolean =>
  item.type === "runtime" &&
  !foreign &&
  id !== undefined &&
  [...item.read, ...item.writes].some(
    (r) => r === id || r === `${pkgId}#${id}`,
  );

/** Matches a public text that repeats all of `text`, if that says enough to be told apart. */
function copyOf(
  name: string,
  text: string,
  id?: string,
  foreign?: true,
): Secret[] {
  const sentence = text.replace(/^[\p{P}\s]+|[\p{P}\s]+$/gu, "");
  const re = buildNameMatcher(sentence);
  const words = sentence.match(WORDS)?.length ?? 0;
  return re && words >= MIN_COPIED_WORDS
    ? [{ id, name, re, copied: true, ...(foreign ? { foreign } : {}) }]
    : [];
}

const leakOf = ({ id, name, copied, foreign }: Secret) => ({
  ...(id !== undefined ? { secretId: id } : {}),
  secretName: name,
  ...(copied ? { copied } : {}),
  ...(foreign ? { foreign } : {}),
});

/** Finds every secret that the package's own name, a public item, a character's `acts`, or a public rule gives away. */
export function findSecretNameLeaks(
  pkg: LoadedPackage,
  types?: readonly TypeItem[],
  extraSecretPkgs?: readonly LoadedPackage[],
): SecretNameLeak[] {
  const secrets: Secret[] = [];
  const collectFrom = (source: LoadedPackage, foreign?: true) => {
    const counters = ruleCounterRefs(source);
    const tag = foreign ? `${source.info?.id ?? ""}#` : "";
    for (const item of source.items) {
      if (!item.secret || item.type === "trigger" || counters.has(item.ref)) {
        continue;
      }
      const name = item.name.trim();
      const re = buildNameMatcher(name);
      const id = `${tag}${item.id}`;
      if (re) secrets.push({ id, name, re, ...(foreign ? { foreign } : {}) });
      secrets.push(...copyOf(name, item.text, id, foreign));
    }
    for (const { secret, sentence } of source.rules) {
      if (secret)
        secrets.push(...copyOf(sentence, sentence, undefined, foreign));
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
        : collectPublicFields(item, resolveItemType(item, allTypes, pkgId));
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
): string {
  const { secretId, secretName, copied, foreign, itemType, field } = leak;
  const inActs = itemType === "character" && field === "acts";
  const inAgent = itemType === "runtime" && field === "agent";
  const canHide =
    holder !== undefined &&
    !inActs &&
    !["type", "view", "runtime"].includes(itemType ?? "");
  const ways = [
    inActs
      ? `remove ${subject} from "acts" (tell the character privately through a secret rule instead)`
      : `remove ${subject} from ${inAgent ? '"agent"' : "public text"}`,
    ...(inAgent && !foreign && secretId !== undefined
      ? [`add "${secretId}" to "read", so that the kernel keeps it untold`]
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
): Problem[] {
  const pkgId = pkg.info?.id;
  return findSecretNameLeaks(pkg, types, extraSecretPkgs).map((leak) => {
    const { secretName, copied, field } = leak;
    const inRule = leak.sentence !== undefined;
    const inActs = leak.itemType === "character" && field === "acts";
    return {
      level: "notice",
      message: `${inActs ? 'character "acts"' : `public ${inRule ? `rule "${leak.sentence}"` : field}`} ${describeLeak(leak)}`,
      hint: leakRemedy(
        leak,
        copied ? "it" : `"${secretName}"`,
        inRule
          ? "the rule"
          : leak.itemId !== undefined
            ? "this item"
            : undefined,
      ),
      ...(pkgId !== undefined ? { package: pkgId } : {}),
      ...(leak.file !== undefined ? { file: leak.file } : {}),
      ...(leak.line !== undefined ? { line: leak.line } : {}),
      ...(leak.itemId !== undefined ? { item: leak.itemId } : {}),
      field,
    };
  });
}
