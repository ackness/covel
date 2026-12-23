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

/** Scripts written without spaces between words. */
const UNSPACED = `[${["Han", "Hiragana", "Katakana", "Thai", "Lao", "Khmer", "Myanmar", "Tibetan"].map((name) => `\\p{Script=${name}}`).join("")}]`;
const LETTERS = `(?:(?!${UNSPACED})[\\p{L}\\p{M}\\p{N}])+`;
/** In those scripts each character counts as a word; an ID like harbor#lamp is one, too. */
const WORDS = new RegExp(`${UNSPACED}|${LETTERS}(?:#${LETTERS})?`, "gu");
/** These say more with fewer characters: such scripts, and a code. */
const DENSE = new RegExp(`${UNSPACED}|\\d`, "u");

/**
 * Only the words, spaced, so that one text can be looked for in another: a copy
 * may well change the case, the punctuation, the markup or the line breaks.
 */
const words = (text: string): string => {
  const found = text
    .replaceAll("&lt;", "<") // as a prompt escapes tags
    .normalize("NFKC")
    .replace(/\p{Cf}/gu, "")
    .toLowerCase()
    .match(WORDS);
  return found ? ` ${found.join(" ")} ` : "";
};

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

const SENTENCE_END = /(?!\.)\p{Sentence_Terminal}|[;；…]|\.(?![a-z\d])/iu;
/** "1)", "[x]", "2、": a copy leaves it out. */
const LIST_MARK = /^[^\p{L}\p{N}]*[\da-z]{1,3}[)\].、]/iu;

/**
 * The text, each of its sentences and lines, and what is quoted in it: an agent
 * rarely repeats a whole note. Too short, or one word out of many, says nothing.
 */
function pieces(text: string): string[] {
  const quoted = text.match(/["“„«「『][^"“”„«»「」『』]+/g) ?? [];
  const parts = [text, ...text.split(/[\n|]/), ...quoted]
    .flatMap((part) => part.split(SENTENCE_END))
    .flatMap((part) => [part, part.replace(LIST_MARK, "")])
    // What follows "Truth:"
    .flatMap((part) => [part, ...part.split(/：|:\s/).slice(1)])
    .filter((part) => /\S \S/.test(words(part)) || /\d/.test(part));
  return [...new Set([text, ...parts])].filter(
    (part) =>
      words(part).replaceAll(" ", "").length >= (DENSE.test(part) ? 4 : 5),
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
    item.type === "playbook" ? item.summary : "",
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
  return [...names, ...said];
}

/** Values alone: the names of fields are the author's. */
const valuesOf = (value: unknown): string[] =>
  typeof value === "string"
    ? [value]
    : typeof value === "object" && value
      ? Object.values(value).flatMap(valuesOf)
      : [];

/** What players can read of one log entry. */
function readByPlayers(event: LogEvent, draft: Draft): string[] {
  switch (event.type) {
    case "change": {
      const { state, before, after, why } = event.change;
      if (draft.library.items.get(state)?.secret) return [];
      const there = new Set(allText(before));
      return [...allText(after).filter((text) => !there.has(text)), why];
    }
    case "give":
      return [event.why];
    case "notice":
    case "end":
      return [event.text];
    case "create": {
      if (event.item.secret) return [];
      const { type: _type, ...written } = event.item;
      return valuesOf(written);
    }
    default:
      return [];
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
  // Joined so that no match runs from one text into the next.
  const join = (texts: string[]) => texts.map(words).join("|");
  const shown = join(events.flatMap((e) => readByPlayers(e, after)));
  const typed = join(allText(input));
  // The author may have written the same name or sentence in public, too.
  const inPublic = new Set(
    [...before.library.items.values()]
      .filter((i) => !i.secret)
      .flatMap((i) => [i.name, ...pieces(i.text)].map(words)),
  );
  for (const item of secrets) {
    for (const text of secretTexts(item, before, after)) {
      const secret = words(text);
      if (
        secret &&
        !inPublic.has(secret) &&
        typed.includes(secret) &&
        shown.includes(secret)
      )
        return {
          item,
          text: flatText(text).replace(
            /^[^\p{L}\p{N}]+|[^\p{L}\p{M}\p{N}]+$/gu,
            "",
          ),
        };
    }
  }
  return undefined;
}
