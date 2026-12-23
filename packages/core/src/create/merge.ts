/**
 * Pure 3-way merge of decoded `package.yaml` objects (`was`, `disk`, `next`),
 * hand-edit diffing, and conflict-number syncing.
 *
 * Every package is viewed as one `Map<string, Entry>`: `""` for the header,
 * item ID for items, and `"rule: <normalized sentence>"` for rules. Whole
 * entries and individual fields then follow the exact same `pick` rule.
 */
import { normalizeSentence } from "../items/index.js";
import { idFromName } from "../refs.js";
import type { Json } from "../types.js";
import { isRecord, sameJson } from "../values.js";
import { CODE_FILE } from "./example-schema.js";
import type { OpenConflict } from "./types.js";

export type PackageItem = Readonly<Record<string, Json>>;
/** Decoded `package.yaml` mapping (top-level header fields + `items` list). */
export type PackageData = Readonly<Record<string, Json>>;

export interface MergeConflict {
  readonly part: string;
  readonly field?: string;
  readonly disk: Json | undefined;
  readonly next: Json | undefined;
}

export interface HandEdit {
  readonly kind: "added" | "deleted" | "edited";
  readonly entry?: PackageItem;
  readonly fields?: readonly string[];
}

export const RULE_PREFIX = "rule: ";
const isRule = (item: PackageItem): boolean =>
  typeof item.type === "string" && item.type.trim() === "rule";

/** Canonical key of an item in `PackageMap` (`id`, `idFromName(name)`, or `"rule: <sentence>"`). */
export function partKey(item: PackageItem, fallback = 0): string {
  if (isRule(item)) {
    const text =
      typeof item.text === "string" ? normalizeSentence(item.text) : "";
    return text ? `${RULE_PREFIX}${text}` : `\0${fallback}`;
  }
  if (typeof item.id === "string" && item.id.trim()) return item.id.trim();
  const derived =
    typeof item.name === "string" ? idFromName(item.name) : undefined;
  return derived || `\0${fallback}`;
}

export const conflictKey = (c: Pick<OpenConflict, "part" | "field">): string =>
  `${c.part}\0${c.field ?? ""}`;

export function toPackageMap(data: PackageData): Map<string, PackageItem> {
  const { items: rawItems, ...head } = data;
  const map = new Map<string, PackageItem>([["", head]]);
  const items = Array.isArray(rawItems) ? rawItems : [];
  items.forEach((raw, i) => {
    if (!isRecord(raw)) return;
    const key = partKey(raw, i);
    if (map.has(key)) return;
    if (key.startsWith("\0")) map.set(key, raw);
    else if (isRule(raw))
      map.set(key, { ...raw, text: key.slice(RULE_PREFIX.length) });
    // What may be left out is spelled out, or a new name would change the id.
    else map.set(key, { type: "note", ...raw, id: key });
  });
  return map;
}

export const fromPackageMap = (
  map: ReadonlyMap<string, PackageItem>,
): PackageData => ({
  ...map.get(""),
  items: [...map].flatMap(([k, v]) => (k === "" ? [] : [v])),
});

/** Compares two packages by entry map, independent of item order. */
export function samePackageData(a: PackageData, b: PackageData): boolean {
  const [am, bm] = [toPackageMap(a), toPackageMap(b)];
  return (
    am.size === bm.size && [...am].every(([k, v]) => sameJson(v, bm.get(k)))
  );
}

/** Own fields only: an author may well call one "constructor". */
const fieldOf = (
  entry: PackageItem | undefined,
  field: string,
): Json | undefined =>
  entry !== undefined && Object.hasOwn(entry, field) ? entry[field] : undefined;

// Absent entries and absent fields are both `undefined`, so whole entries and fields share one rule.
const pick = <T extends Json | undefined>(
  w: T,
  d: T,
  n: T,
  clash: () => void,
): T =>
  sameJson(d, w) ? n : sameJson(n, w) || sameJson(d, n) ? d : (clash(), d);

export function mergePackageData(
  was: PackageData,
  disk: PackageData,
  next: PackageData,
): {
  readonly data: PackageData;
  readonly conflicts: readonly MergeConflict[];
} {
  const [wMap, dMap, nMap] = [
    toPackageMap(was),
    toPackageMap(disk),
    toPackageMap(next),
  ];
  const out = new Map<string, PackageItem>();
  const conflicts: MergeConflict[] = [];
  for (const part of new Set(["", ...nMap.keys(), ...dMap.keys()])) {
    const [w, d, n] = [wMap.get(part), dMap.get(part), nMap.get(part)];
    // Two new entries of different types are two things, not one with two texts.
    if (d && n && (w || sameJson(d.type, n.type))) {
      const fields = new Set([...Object.keys(n), ...Object.keys(d)]);
      const merged = [...fields].flatMap((field) => {
        const [disk, next] = [fieldOf(d, field), fieldOf(n, field)];
        const value = pick(fieldOf(w, field), disk, next, () =>
          conflicts.push({ part, field, disk, next }),
        );
        return value === undefined ? [] : [[field, value] as const];
      });
      out.set(part, Object.fromEntries(merged));
    } else {
      const chosen = pick(w, d, n, () =>
        conflicts.push({ part, disk: d, next: n }),
      );
      if (chosen !== undefined) out.set(part, chosen);
    }
  }
  return { data: fromPackageMap(out), conflicts };
}

/** Three-way merge of `code/index.js` using the same `pick` rule as package entries. */
export function mergeCode(
  was: string | undefined,
  disk: string | undefined,
  next: string | undefined,
): { readonly code: string | undefined; readonly conflict?: MergeConflict } {
  let conflict: MergeConflict | undefined;
  const code = pick(was, disk, next, () => {
    conflict = { part: CODE_FILE, disk, next };
  });
  return { code, conflict };
}

/** Updates `was` so the chosen side (`keep` = hand edit, `drop` = document) wins on the next merge. */
export function applyConflictChoice(
  was: PackageData,
  disk: PackageData,
  next: PackageData,
  { part, field }: Pick<OpenConflict, "part" | "field">,
  side: "keep" | "drop",
): PackageData {
  // Keep disk -> set `was` to `next` (next looks unchanged); use doc -> set `was` to `disk`.
  const map = toPackageMap(was);
  const src = toPackageMap(side === "keep" ? next : disk).get(part);
  if (field === undefined) {
    if (src === undefined) map.delete(part);
    else map.set(part, src);
  } else {
    const seed: Record<string, Json> =
      part === ""
        ? {}
        : part.startsWith(RULE_PREFIX)
          ? { type: "rule", text: part.slice(RULE_PREFIX.length) }
          : { type: fieldOf(src, "type") ?? "note", id: part };
    const value = fieldOf(src, field);
    map.set(
      part,
      Object.fromEntries([
        ...Object.entries(map.get(part) ?? seed).filter(([f]) => f !== field),
        ...(value === undefined ? [] : [[field, value] as const]),
      ]),
    );
  }
  return fromPackageMap(map);
}

/** Classifies each differing key in `disk` against `base` as added, deleted, or edited fields. */
export function handEdits(
  base: PackageData,
  disk: PackageData,
): Map<string, HandEdit> {
  const [bMap, dMap] = [toPackageMap(base), toPackageMap(disk)];
  const out = new Map<string, HandEdit>();
  for (const [part, d] of dMap) {
    const b = bMap.get(part);
    if (!b) out.set(part, { kind: "added", entry: d });
    else {
      const fields = [
        ...new Set([...Object.keys(b), ...Object.keys(d)]),
      ].filter((f) => !sameJson(fieldOf(b, f), fieldOf(d, f)));
      if (fields.length > 0)
        out.set(part, { kind: "edited", fields, entry: d });
    }
  }
  for (const part of bMap.keys()) {
    if (!dMap.has(part)) out.set(part, { kind: "deleted" });
  }
  return out;
}

/** Keeps numbers for ongoing conflicts, assigns fresh numbers from `nextNumber`, drops settled ones. */
export function syncConflicts(
  existing: readonly OpenConflict[] | undefined,
  live: readonly MergeConflict[],
  nextNumber: number,
): {
  readonly conflicts: readonly OpenConflict[];
  readonly nextNumber: number;
} {
  const prev = new Map((existing ?? []).map((c) => [conflictKey(c), c.number]));
  let next = nextNumber;
  const conflicts = live.map((c): OpenConflict => ({
    number: prev.get(conflictKey(c)) ?? next++,
    part: c.part,
    ...(c.field !== undefined ? { field: c.field } : {}),
  }));
  return { conflicts, nextNumber: next };
}
