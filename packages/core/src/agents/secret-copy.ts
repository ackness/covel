/**
 * Keeps an agent from handing players what only it may know. What counts is what
 * a call leaves for players to read, so it makes no difference whether the agent
 * wrote it itself or passed it to one of its tools. Words that a tool, a rule or
 * an author wrote are theirs to show: only what the agent typed in is looked for.
 */
import { flatText } from "../rules/describe.js";
import { runtimeCanSeeItem, type Draft } from "../state/index.js";
import type {
  Item,
  Json,
  LogEvent,
  Runtime,
  StateItem,
  ValueSpec,
} from "../types.js";
import { isRecord } from "../values.js";

/** These say more with fewer characters, and need no spaces: a code, or scripts such as Chinese. */
const DENSE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\d]/u;
const WORD = /[a-z0-9_]/;

/**
 * Without quotes, brackets and emphasis, which a copy may well lose or change.
 * Two Latin words around them stay two: "Kestrel's", "Kestrel(she".
 */
const unmarked = (text: string): string =>
  text.replace(/["'“”‘’「」『』()（）[\]*_`]+/g, (marks, at: number, all) =>
    /[a-z0-9]/i.test(all[at - 1] ?? "") &&
    /[a-z0-9]/i.test(all[at + marks.length] ?? "")
      ? /['’]/.test(marks)
        ? "'"
        : " "
      : "",
  );

/** As compared: one line, lower case, and tags as they were before a prompt escaped them. */
const plain = (text: string): string =>
  unmarked(flatText(text).replaceAll("&lt;", "<")).toLowerCase();

/** Every piece of text in `value`, map keys included. */
const allText = (value: unknown): string[] =>
  typeof value === "string"
    ? [value]
    : Array.isArray(value)
      ? value.flatMap(allText)
      : isRecord(value)
        ? Object.entries(value).flatMap(([k, v]) => [k, ...allText(v)])
        : [];

/** Text written freely, unlike one of a few options that anybody can guess. */
function freeText(value: Json, spec?: ValueSpec): string[] {
  if (typeof value === "string")
    return spec?.kind === "text" && spec.options ? [] : [value];
  if (Array.isArray(value)) return value.flatMap((v) => freeText(v));
  if (!isRecord(value)) return [];
  const fields = spec?.kind === "record" ? spec.fields : undefined;
  return Object.entries(value).flatMap(([k, v]) =>
    freeText(v, fields?.[k]?.spec),
  );
}

function stateValues(st: StateItem, draft: Draft): string[] {
  const values =
    st.each === "character"
      ? [...draft.library.items.values()]
          .filter((i) => i.type === "character")
          .map((c) => draft.read(st, c.ref))
      : [draft.read(st)];
  return values.flatMap((v) => freeText(v, st.spec));
}

/**
 * The text, each of its sentences and what is quoted in it, bare: an agent
 * rarely repeats a whole note. Too short, or one word out of many, says nothing.
 */
function pieces(text: string): string[] {
  const bare = (part: string) =>
    plain(part).replace(/^[\p{P}\s]+|[\p{P}\s]+$/gu, "");
  const quoted = text.match(/["“「『][^"“”「」『』]+/g) ?? [];
  const sentences = [text, ...quoted]
    .flatMap((part) => unmarked(part).split(/[。！？!?；;…\n]|\.(?=\s|$)/u))
    .map(bare)
    .filter((part) => DENSE.test(part) || part.includes(" "));
  return [bare(text), ...sentences].filter(
    (part) => part.length >= (DENSE.test(part) ? 4 : 5),
  );
}

/** What must not be repeated of a secret; a state may have changed during the call. */
function secretTexts(item: Item, before: Draft, after: Draft): string[] {
  const type =
    item.type === "other" && item.definedBy
      ? after.library.items.get(item.definedBy)
      : undefined;
  const fields = type?.type === "type" ? type.fields : undefined;
  const said = [
    item.text,
    ...freeText(item.data as Json, { kind: "record", fields }),
    ...(item.type === "state"
      ? [
          item.rule ?? "",
          ...stateValues(item, before),
          ...stateValues(item, after),
        ]
      : []),
  ].flatMap(pieces);
  // A state is named after what it tracks, often a plain word like "gold".
  const names = item.type === "state" ? [item.ref] : [item.ref, item.name];
  return [...names.map(plain), ...said];
}

/** True when `text` has `part` in it, and not just inside a longer Latin word. */
function mentions(text: string, part: string): boolean {
  const joined = (inside: string | undefined, outside: string | undefined) =>
    WORD.test(inside ?? "") && WORD.test(outside ?? "");
  for (let i = text.indexOf(part); i >= 0; i = text.indexOf(part, i + 1)) {
    const end = i + part.length;
    if (
      !joined(part[0], text[i - 1]) &&
      !joined(part[part.length - 1], text[end])
    )
      return true;
  }
  return false;
}

/** What players can read of one log entry. */
function readByPlayers(event: LogEvent, draft: Draft): unknown {
  switch (event.type) {
    case "change": {
      const { state, after, why } = event.change;
      return draft.library.items.get(state)?.secret ? undefined : [after, why];
    }
    case "give":
      return event.why;
    case "notice":
    case "end":
      return event.text;
    case "create": {
      if (event.item.secret) return undefined;
      const { type: _type, ...written } = event.item;
      return written;
    }
    default:
      return undefined;
  }
}

export interface CopiedSecret {
  readonly item: Item;
  readonly text: string;
}

/** The secret that the agent typed into `input` and that players would now read. */
export function findCopiedSecret(
  input: Json,
  events: readonly LogEvent[],
  before: Draft,
  after: Draft,
  rt: Runtime,
): CopiedSecret | undefined {
  // What the call itself revealed is no secret any more.
  const secrets = [...after.library.items.values()].filter(
    (i) => i.secret && runtimeCanSeeItem(i, rt),
  );
  if (secrets.length === 0) return undefined;
  const shown = plain(
    allText(events.map((e) => readByPlayers(e, after))).join("\n"),
  );
  if (!shown) return undefined;
  const typed = plain(allText(input).join("\n"));
  // The author may have written the same name or sentence in public, too.
  const inPublic = new Set(
    [...before.library.items.values()]
      .filter((i) => !i.secret)
      .flatMap((i) => [plain(i.name), ...pieces(i.text)]),
  );
  for (const item of secrets) {
    for (const text of secretTexts(item, before, after)) {
      if (
        /\p{L}|\p{N}/u.test(text) &&
        !inPublic.has(text) &&
        mentions(typed, text) &&
        mentions(shown, text)
      )
        return { item, text };
    }
  }
  return undefined;
}
