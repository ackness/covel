/**
 * Library helpers: name resolution with near misses, custom-type matching,
 * and loading package code modules.
 */
import { parseRef } from "../refs.js";
import type {
  Ability,
  FieldSpecs,
  Item,
  Json,
  OtherItem,
  PackageCode,
  Problem,
  Resolution,
  TypeItem,
} from "../types.js";
import { misfitFields } from "../values.js";
import { readFields } from "./fields.js";
import { didYouMean, nearScore } from "./near.js";
import { fieldLine, rememberLines, storedLines } from "./yaml-doc.js";

export const ABILITY_NAME = /^[a-z][a-zA-Z0-9_-]{0,40}$/;

export function loadPackageCode(
  pkgId: string,
  pkgCode: PackageCode,
  abilities: Map<string, Ability>,
  guards: Map<string, NonNullable<PackageCode["guard"]>>,
  turnEnds: Map<string, NonNullable<PackageCode["onTurnEnd"]>>,
  problems: Problem[],
): void {
  if (pkgCode.guard !== undefined) {
    if (typeof pkgCode.guard === "function") guards.set(pkgId, pkgCode.guard);
    else
      problems.push({
        level: "error",
        code: "invalid-code",
        package: pkgId,
        file: "code/index.js",
        field: "guard",
        message: '"guard" must be a function',
      });
  }

  if (pkgCode.onTurnEnd !== undefined) {
    if (typeof pkgCode.onTurnEnd === "function")
      turnEnds.set(pkgId, pkgCode.onTurnEnd);
    else
      problems.push({
        level: "error",
        code: "invalid-code",
        package: pkgId,
        file: "code/index.js",
        field: "onTurnEnd",
        message: '"onTurnEnd" must be a function',
      });
  }

  if (!pkgCode.abilities) return;
  for (const [name, def] of Object.entries(pkgCode.abilities)) {
    if (!ABILITY_NAME.test(name)) {
      problems.push({
        level: "error",
        code: "invalid-ability-name",
        package: pkgId,
        file: "code/index.js",
        item: name,
        message: `ability name "${name}" must match ${ABILITY_NAME.source}`,
      });
      continue;
    }
    if (
      typeof def?.description !== "string" ||
      def.description.trim().length === 0
    ) {
      problems.push({
        level: "error",
        code: "invalid-ability",
        package: pkgId,
        file: "code/index.js",
        item: name,
        field: "description",
        message: `ability "${name}" needs a non-empty description`,
      });
      continue;
    }
    if (typeof def.run !== "function") {
      problems.push({
        level: "error",
        code: "invalid-ability",
        package: pkgId,
        file: "code/index.js",
        item: name,
        field: "run",
        message: `ability "${name}" needs a run function`,
      });
      continue;
    }

    let input: FieldSpecs = {};
    if (def.input !== undefined) {
      const parsed = readFields(def.input);
      if (!parsed.ok) {
        problems.push({
          level: "error",
          code: "invalid-ability-input",
          package: pkgId,
          file: "code/index.js",
          item: name,
          field: parsed.field ? `input.${parsed.field}` : "input",
          message: parsed.reason,
        });
        continue;
      }
      input = parsed.fields;
    }

    const ref = `${pkgId}#${name}`;
    abilities.set(ref, {
      ref,
      package: pkgId,
      name,
      description: def.description,
      input,
      run: def.run,
    });
  }
}

export function matchCustomTypes(
  items: Map<string, Item>,
  problems: Problem[],
): void {
  const typeItems = [...items.values()].filter(
    (item): item is TypeItem => item.type === "type",
  );
  const typeByRef = new Map(typeItems.map((t) => [t.ref, t]));

  for (const item of [...items.values()]) {
    if (item.type !== "other") continue;
    const match = resolveTypeItem(item, typeItems, typeByRef);
    if (match.kind === "none") continue;

    if (match.kind === "ambiguous") {
      const line = fieldLine(item, "type", item.source?.line);
      problems.push({
        level: "notice",
        code: "ambiguous-type",
        package: item.package,
        ...(item.source?.file ? { file: item.source.file } : {}),
        ...(line !== undefined ? { line } : {}),
        item: item.id,
        field: "type",
        message: `type "${item.typeName}" is defined by more than one package`,
        hint: `use a full name: ${match.refs.join(", ")}`,
      });
      continue;
    }

    const def = match.item;
    const reason = misfitFields(def.fields, item.data);
    if (reason) {
      const badField = findMisfitField(def.fields, item.data);
      const line = fieldLine(item, badField.field, item.source?.line);
      problems.push({
        level: "notice",
        code: "type-misfit",
        package: item.package,
        ...(item.source?.file ? { file: item.source.file } : {}),
        ...(line !== undefined ? { line } : {}),
        item: item.id,
        ...(badField.field ? { field: badField.field } : {}),
        message: `item "${item.id}" does not fit type "${def.ref}": ${reason}`,
        ...(badField.hint ? { hint: badField.hint } : {}),
      });
      continue;
    }

    const updated: OtherItem = { ...item, definedBy: def.ref };
    copyLines(item, updated);
    items.set(item.ref, updated);
  }
}

function resolveTypeItem(
  item: OtherItem,
  typeItems: readonly TypeItem[],
  typeByRef: ReadonlyMap<string, TypeItem>,
):
  | { readonly kind: "one"; readonly item: TypeItem }
  | { readonly kind: "ambiguous"; readonly refs: readonly string[] }
  | { readonly kind: "none" } {
  if (item.typeName.includes("#")) {
    const exact = typeByRef.get(item.typeName);
    return exact ? { kind: "one", item: exact } : { kind: "none" };
  }
  const own = typeByRef.get(`${item.package}#${item.typeName}`);
  if (own) return { kind: "one", item: own };

  const matches = typeItems
    .filter((t) => t.id === item.typeName)
    .sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
  if (matches.length === 1) return { kind: "one", item: matches[0]! };
  if (matches.length > 1)
    return { kind: "ambiguous", refs: matches.map((m) => m.ref) };
  return { kind: "none" };
}

function findMisfitField(
  fields: FieldSpecs,
  data: Readonly<Record<string, Json>>,
): { readonly field?: string; readonly hint?: string } {
  const known = Object.keys(fields);
  for (const key of Object.keys(data)) {
    if (!Object.hasOwn(fields, key))
      return { field: key, hint: didYouMean(key, known) };
  }
  for (const [key, spec] of Object.entries(fields)) {
    const own = Object.hasOwn(data, key) ? data[key] : undefined;
    if (own === undefined && spec.optional) continue;
    if (own === undefined) return { field: key };
    const reason = misfitFields({ [key]: spec }, { [key]: own });
    if (reason) return { field: key };
  }
  return {};
}

interface ResolvableEntry {
  readonly ref: string;
  readonly package: string;
  readonly id?: string;
  readonly name?: string;
}

export function resolveInMap(
  map: ReadonlyMap<string, ResolvableEntry>,
  rawName: string,
  from?: string,
): Resolution {
  const name = rawName.trim();
  const parsed = parseRef(name);
  const shortOf = (entry: ResolvableEntry): string =>
    entry.id ?? entry.name ?? entry.ref;

  if (parsed && parsed.key === undefined && parsed.path.length === 0) {
    if (parsed.package !== undefined) {
      const full = `${parsed.package}#${parsed.id}`;
      if (map.has(full)) return { ok: true, ref: full };
    } else if (from !== undefined) {
      // Bare names in packages only mean items of the same package.
      const own = `${from}#${parsed.id}`;
      if (map.has(own)) return { ok: true, ref: own };
    } else {
      const matches: string[] = [];
      for (const entry of map.values()) {
        if (shortOf(entry) === parsed.id) matches.push(entry.ref);
      }
      matches.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      if (matches.length === 1) return { ok: true, ref: matches[0]! };
      if (matches.length > 1)
        return {
          ok: false,
          reason: "ambiguous",
          candidates: matches.slice(0, 3),
        };
    }
  }

  return {
    ok: false,
    reason: "unknown",
    candidates: nearRefs(map, name, from, shortOf),
  };
}

function nearRefs(
  map: ReadonlyMap<string, ResolvableEntry>,
  query: string,
  from: string | undefined,
  shortOf: (entry: ResolvableEntry) => string,
): string[] {
  const hasPkg = query.includes("#");
  const queryShort = hasPkg ? query.slice(query.indexOf("#") + 1) : query;
  const hits: { ref: string; score: number; samePkg: number }[] = [];

  for (const entry of map.values()) {
    const short = shortOf(entry);
    const fullScore = hasPkg ? nearScore(query, entry.ref) : undefined;
    const shortScore = nearScore(queryShort, short);
    const crossPkgPenalty =
      hasPkg || (from !== undefined && entry.package !== from) ? 0.5 : 0;
    const score =
      fullScore !== undefined && shortScore !== undefined
        ? Math.min(fullScore, shortScore + crossPkgPenalty)
        : (fullScore ??
          (shortScore !== undefined
            ? shortScore + crossPkgPenalty
            : undefined));
    if (score === undefined) continue;
    hits.push({
      ref: entry.ref,
      score,
      samePkg: from !== undefined && entry.package === from ? 0 : 1,
    });
  }

  hits.sort(
    (a, b) =>
      a.score - b.score ||
      a.samePkg - b.samePkg ||
      (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0),
  );
  return hits.slice(0, 3).map((hit) => hit.ref);
}

export function copyLines(from: object, to: object): void {
  const lines = storedLines(from);
  if (lines) rememberLines(to, lines);
}
