/** How items and states are named: "package#id[key].path". */

export interface Ref {
  readonly package?: string;
  readonly id: string;
  /** Character of a state with each: character; "*" for any. */
  readonly key?: string;
  readonly path: readonly string[];
}

const NAME = String.raw`[\p{L}\p{N}_-]+`;
const PACKAGE = "[a-z0-9][a-z0-9-]*(?:/[a-z0-9][a-z0-9-]*)?";
/** A character: an ID, a full name, or a display name that an agent uses. */
const KEY = `(?:${PACKAGE}#)?[^\\[\\]#]*[^\\[\\]#\\s][^\\[\\]#]*`;
const REF = new RegExp(
  `^(?:(${PACKAGE})#)?(${NAME})(?:\\[(${KEY})\\])?((?:\\.${NAME}){0,6})$`,
  "u",
);
// Long enough for every ref that valid parts can form.
const MAX_LENGTH = 1_500;
const MAX_ID = 128;
const MAX_PACKAGE_ID = 100;
const ID = new RegExp(`^${NAME}$`, "u");
const PACKAGE_ID = new RegExp(`^${PACKAGE}$`);

export function isItemId(text: string): boolean {
  return text.length <= MAX_ID && ID.test(text);
}

export function isPackageId(text: string): boolean {
  return text.length <= MAX_PACKAGE_ID && PACKAGE_ID.test(text);
}

export function parseRef(text: string): Ref | undefined {
  if (text.length > MAX_LENGTH) return undefined;
  const match = REF.exec(text.trim());
  if (!match) return undefined;
  const [, owner, id, key, path] = match;
  const parts = path ? path.slice(1).split(".") : [];
  if ([id!, ...parts].some((part) => part.length > MAX_ID)) return undefined;
  return {
    ...(owner ? { package: owner } : {}),
    id: id!,
    ...(key ? { key: key.trim() } : {}),
    path: parts,
  };
}

export function formatRef(ref: Ref): string {
  return [
    ref.package ? `${ref.package}#` : "",
    ref.id,
    ref.key ? `[${ref.key}]` : "",
    ...ref.path.map((part) => `.${part}`),
  ].join("");
}

/** An ID made from a name: "Old Lighthouse" becomes "old-lighthouse". */
export function idFromName(name: string): string {
  const id = name
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_]+/gu, "-");
  return shorten(id).replace(/^-+|-+$/g, "");
}

/** The ID for the second, third, ... item that wants the same one. */
export function numberedId(id: string, n: number): string {
  return `${shorten(id)}-${n}`;
}

/** Leaves room for a number, and never ends in half a character. */
const shorten = (id: string) =>
  id.slice(0, MAX_ID - 8).replace(/[\uD800-\uDBFF]$/, "");
