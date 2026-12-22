/**
 * Shared type lookup used by `matchTypes` (items filling a type), `each`
 * triggers, and `view.list`. Own package wins for bare names, then a unique
 * match in the allowed pool; full `pkg#id` refs resolve directly.
 */
import { parseRef } from "../refs.js";
import type { TypeItem } from "../types.js";
import { hintOf, nearest } from "./near.js";

export type TypeLookup =
  | { readonly ok: true; readonly type: TypeItem }
  | {
      readonly ok: false;
      readonly kind: "ambiguous";
      readonly candidates: readonly TypeItem[];
    }
  | {
      readonly ok: false;
      readonly kind: "outside-needs";
      readonly packages: readonly string[];
      readonly hint?: string;
    }
  | {
      readonly ok: false;
      readonly kind: "unknown";
      readonly near: readonly string[];
    };

export function findType(
  types: readonly TypeItem[],
  raw: string,
  from: string,
  opts?: {
    readonly allowedPackages?: ReadonlySet<string>;
    readonly extraKnown?: readonly string[];
  },
): TypeLookup {
  const allowed = opts?.allowedPackages;
  const pool = allowed ? types.filter((t) => allowed.has(t.package)) : types;
  const known = [
    ...(opts?.extraKnown ?? []),
    ...pool.flatMap((t) => [t.id, t.ref]),
  ];

  if (raw.includes("#")) {
    const parsed = parseRef(raw);
    if (allowed && parsed?.package && !allowed.has(parsed.package)) {
      return {
        ok: false,
        kind: "outside-needs",
        packages: [parsed.package],
        hint: hintOf(nearest(parsed.package, [...allowed], 1)),
      };
    }
    const exact = pool.find((t) => t.ref === raw);
    if (exact) return { ok: true, type: exact };
    return { ok: false, kind: "unknown", near: nearest(raw, known, 1) };
  }

  const own = pool.find((t) => t.ref === `${from}#${raw}`);
  if (own) return { ok: true, type: own };

  const matches = pool.filter((t) => t.id === raw);
  if (matches.length === 1) return { ok: true, type: matches[0]! };
  if (matches.length > 1) {
    return { ok: false, kind: "ambiguous", candidates: matches };
  }

  if (allowed) {
    const outside = [
      ...new Set(
        types
          .filter((t) => t.id === raw && !allowed.has(t.package))
          .map((t) => t.package),
      ),
    ];
    if (outside.length > 0) {
      return {
        ok: false,
        kind: "outside-needs",
        packages: outside,
        hint:
          outside.length === 1
            ? `add "${outside[0]}" to "needs"`
            : `add one of ${outside.map((p) => `"${p}"`).join(", ")} to "needs"`,
      };
    }
  }

  return { ok: false, kind: "unknown", near: nearest(raw, known, 1) };
}

/** Formats a failed scoped type lookup (for `each` and `view.list`) into message + hint. */
export function formatScopedTypeError(
  raw: string,
  lookup: Exclude<TypeLookup, { readonly ok: true }>,
): { readonly message: string; readonly hint?: string } {
  if (lookup.kind === "ambiguous") {
    return {
      message: `type "${raw}" is defined by several packages`,
      hint: `use a full name: ${lookup.candidates.map((t) => t.ref).join(", ")}`,
    };
  }
  if (lookup.kind === "outside-needs") {
    const pkgs = lookup.packages.map((p) => `"${p}"`).join(", ");
    return {
      message: `cannot reference type "${raw}" because ${pkgs} is not in "needs"`,
      hint: lookup.hint,
    };
  }
  return {
    message: `unknown type "${raw}"`,
    hint: hintOf(lookup.near),
  };
}
