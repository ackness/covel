/**
 * Detects secret item names appearing inside public text of the same package.
 * Shared by `organize` (rejected at `done`) and `covel check` (reported as notice).
 */
import { ruleCounterRefs } from "../items/index.js";
import type {
  Item,
  Json,
  LoadedPackage,
  Problem,
  ValueSpec,
} from "../types.js";
import { isRecord } from "../values.js";

export interface SecretNameLeak {
  readonly secretId: string;
  readonly secretName: string;
  readonly itemId?: string;
  readonly itemName?: string;
  readonly sentence?: string;
  readonly field: string;
  readonly file?: string;
  readonly line?: number;
}

const ASCII_WORD = /[A-Za-z0-9_]/;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildNameMatcher(name: string): RegExp | undefined {
  const trimmed = name.trim();
  if (!trimmed) return undefined;
  const escaped = escapeRegExp(trimmed);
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
  for (const [key, val] of Object.entries(item.data)) {
    if (key.trim()) out.push({ field: key, text: key });
    collectJsonStrings(key, val, out);
  }
  return out;
}

/** Finds every secret item name mentioned in public items or public rules of `pkg`. */
export function findSecretNameLeaks(pkg: LoadedPackage): SecretNameLeak[] {
  const counters = ruleCounterRefs(pkg);
  const secrets: {
    readonly id: string;
    readonly name: string;
    readonly re: RegExp;
  }[] = [];

  for (const item of pkg.items) {
    if (!item.secret || item.type === "trigger" || counters.has(item.ref)) {
      continue;
    }
    const re = buildNameMatcher(item.name);
    if (!re) continue;
    secrets.push({ id: item.id, name: item.name.trim(), re });
  }
  if (secrets.length === 0) return [];

  const leaks: SecretNameLeak[] = [];
  const seen = new Set<string>();
  const addLeak = (key: string, leak: SecretNameLeak) => {
    if (seen.has(key)) return;
    seen.add(key);
    leaks.push(leak);
  };

  for (const item of pkg.items) {
    if (item.secret || item.type === "trigger" || item.type === "type")
      continue;
    for (const { field, text } of collectPublicFields(item)) {
      for (const secret of secrets) {
        if (!secret.re.test(text)) continue;
        addLeak(`item\0${item.id}\0${field}\0${secret.id}`, {
          secretId: secret.id,
          secretName: secret.name,
          itemId: item.id,
          itemName: item.name,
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
      addLeak(`rule\0${rule.file}\0${rule.line}\0${secret.id}`, {
        secretId: secret.id,
        secretName: secret.name,
        sentence: rule.sentence,
        field: "rule",
        file: rule.file,
        line: rule.line,
      });
    }
  }

  return leaks;
}

/** Converts secret-name leaks into `notice` Problems for `covel check`. */
export function secretLeakProblems(pkg: LoadedPackage): Problem[] {
  const pkgId = pkg.info?.id;
  return findSecretNameLeaks(pkg).map((leak) => ({
    level: "notice",
    message: `public ${leak.field} mentions secret item "${leak.secretName}"`,
    hint:
      leak.field === "rule"
        ? `mark the rule secret: true, remove "${leak.secretName}" from public text, or give "${leak.secretName}" a longer name`
        : `remove "${leak.secretName}" from public text, mark this item secret: true, or give "${leak.secretName}" a longer name`,
    ...(pkgId !== undefined ? { package: pkgId } : {}),
    ...(leak.file !== undefined ? { file: leak.file } : {}),
    ...(leak.line !== undefined ? { line: leak.line } : {}),
    ...(leak.itemId !== undefined ? { item: leak.itemId } : {}),
    field: leak.field,
  }));
}
