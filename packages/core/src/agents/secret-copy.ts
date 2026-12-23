/**
 * Keeps an agent from handing players what only it may know. What counts is what
 * a call leaves for players to read, so it makes no difference whether the agent
 * wrote it itself or passed it to one of its tools. Words that a tool, a rule or
 * an author wrote are theirs to show: only what the agent typed in is looked for.
 */
import { flatText } from "../rules/describe.js";
import { runtimeCanSeeItem, type Draft } from "../state/index.js";
import type {
  FieldSpecs,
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
const UNSPACED_TEXT = new RegExp(UNSPACED, "u");
/** These say more with fewer characters: such scripts, and a code. */
const DENSE = new RegExp(`${UNSPACED}|\\d`, "u");

const LINK = /\[([^[\]]*)\]\([^()\s]*\)/g;
/** No words of the text: HTML that marks up a line, and where a link leads. */
const TAG_OR_TARGET =
  /<\/?(?:a|b|br|code|del|em|font|i|ins|mark|p|s|small|span|strong|sub|sup|u)(?:\s[^<>]*=[^<>]*|\s*\/)?>|\]\([^()\s]*\)/gi;

function wordsOf(text: string): readonly string[] {
  const plain = text
    .replaceAll("&lt;", "<") // as a prompt escapes tags
    .replace(TAG_OR_TARGET, " ")
    .normalize("NFKC")
    .replace(/\p{Cf}/gu, "")
    .toLowerCase();
  return plain.match(WORDS) ?? [];
}

/**
 * Only the words, spaced, so that one text can be looked for in another: a copy
 * may well change the case, the punctuation, the markup or the line breaks.
 */
const words = (text: string): string => {
  const found = wordsOf(text);
  return found.length > 0 ? ` ${found.join(" ")} ` : "";
};

/** Every piece of text in `value`, map keys included unless an author named the field. */
const allText = (value: unknown, fields?: FieldSpecs): string[] =>
  typeof value === "string"
    ? [value]
    : Array.isArray(value)
      ? value.flatMap((v) => allText(v))
      : isRecord(value)
        ? Object.entries(value).flatMap(([key, v]) => {
            const field = fields?.[key];
            return [
              ...(field ? [] : [key]),
              ...allText(v, fieldsOf(field?.spec)),
            ];
          })
        : [];

const fieldsOf = (spec?: ValueSpec): FieldSpecs | undefined =>
  spec?.kind === "record" ? spec.fields : undefined;

/** Text written freely, unlike one of a few options that anybody can guess. */
function freeText(value: Json, spec?: ValueSpec): string[] {
  if (typeof value === "string")
    return spec?.kind === "text" && spec.options ? [] : [value];
  if (Array.isArray(value)) return value.flatMap((v) => freeText(v));
  if (!isRecord(value)) return [];
  return Object.entries(value).flatMap(([k, v]) =>
    freeText(v, fieldsOf(spec)?.[k]?.spec),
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
/** With the quotes inside it, and each of those on its own. */
const QUOTES = [
  /"[^"]+|“[^”]+|„[^“”]+|«[^»]+|「[^」]+|『[^』]+/g,
  /["“„«「『][^"“”„«»「」『』]+/g,
];
/**
 * What sets one stretch of a text apart from the next: all but commas, emphasis
 * and what stands inside a word. In "2、" the comma belongs to the number.
 */
const PARTED =
  /(?:[^\p{L}\p{M}\p{Nd}\s,，、،'’*_~`-]|(?<=[\p{Nd}一二三四五六七八九十])、|\n|\s-+\s|--)+/u;

/**
 * What a copy may consist of: the whole text, a sentence or line of it, a quote,
 * or a longer stretch between two marks, whatever label, number or link comes
 * before it. Too short, or one word out of many, says nothing.
 */
function pieces(text: string): string[] {
  const bare = text.replace(LINK, "$1").replace(TAG_OR_TARGET, " ");
  const quoted = QUOTES.flatMap((quote) => bare.match(quote) ?? []);
  const sentences = [bare, ...bare.split(/[\n|]/), ...quoted]
    .flatMap((part) => part.split(SENTENCE_END))
    .filter((part) => /\d/.test(part) || wordsOf(part).length > 1);
  const stretches = bare
    .split(PARTED)
    .filter(
      (part) => wordsOf(part).length >= (UNSPACED_TEXT.test(part) ? 5 : 3),
    );
  return [...new Set([text, ...sentences, ...stretches])].filter(
    (part) => wordsOf(part).join("").length >= (DENSE.test(part) ? 4 : 5),
  );
}

function typeFields(item: Item, { library }: Draft): FieldSpecs | undefined {
  const type =
    item.type === "other" && item.definedBy
      ? library.items.get(item.definedBy)
      : undefined;
  return type?.type === "type" ? type.fields : undefined;
}

/** What must not be repeated of a secret; `drafts` hold what its state was and is. */
function secretTexts(item: Item, drafts: readonly Draft[]): string[] {
  const fields = typeFields(item, drafts.at(-1)!);
  const said = [
    item.text,
    item.type === "playbook" ? item.summary : "",
    ...freeText(item.data as Json, { kind: "record", fields }),
    ...(item.type === "state"
      ? [item.rule ?? "", ...drafts.flatMap((d) => stateValues(item, d))]
      : []),
  ].flatMap(pieces);
  // A state is named after what it tracks, often a plain word like "gold".
  const names = item.type === "state" ? [item.ref] : [item.ref, item.name];
  return [...names, ...said];
}

/** What players can read of one log entry. */
function readByPlayers(event: LogEvent, draft: Draft): string[] {
  const stateFields = (state?: Item) =>
    state?.type === "state" ? fieldsOf(state.spec) : undefined;
  switch (event.type) {
    case "change": {
      const { state: ref, before, after, why } = event.change;
      const state = draft.library.items.get(ref);
      if (state?.secret) return [];
      const fields = stateFields(state);
      const there = new Set(allText(before));
      return [...allText(after, fields).filter((t) => !there.has(t)), why];
    }
    case "give":
      return [event.why];
    case "notice":
    case "end":
      return [event.text];
    case "create": {
      const { item } = event;
      if (item.secret) return [];
      const effects = item.type === "other" ? (item.effects ?? {}) : {};
      // A panel tells what an effect will do; the rest of it is made of refs.
      const toSet = Object.values(effects).flatMap((effect) =>
        effect.do.flatMap((action) => {
          if (action.kind !== "set") return [];
          const [ref] = action.state.split(/[.[]/, 1);
          const state = draft.library.items.get(ref!);
          return allText(action.value, stateFields(state));
        }),
      );
      const own = allText(item.data, typeFields(item, draft));
      return [item.name, item.text, ...own, ...toSet];
    }
    default:
      return [];
  }
}

export interface CopiedSecret {
  readonly item: Item;
  readonly text: string;
}

/**
 * The secret that the agent typed into `input` and that players would now read.
 * `drafts` are what the agent was shown at first, and how things stood before
 * and stand after the call: a state that it has changed since is still a secret.
 */
export function findCopiedSecret(
  input: Json,
  params: ReadonlySet<string>,
  events: readonly LogEvent[],
  drafts: readonly [shown: Draft, before: Draft, after: Draft],
  rt: Runtime,
): CopiedSecret | undefined {
  const [, before, after] = drafts;
  // What the call itself revealed is no secret any more.
  const secrets = [...after.library.items.values()].filter(
    (i) => i.secret && runtimeCanSeeItem(i, rt),
  );
  if (secrets.length === 0) return undefined;
  // Joined so that no match runs from one text into the next.
  const join = (texts: string[]) => texts.map(words).join("|");
  const shown = join(events.flatMap((e) => readByPlayers(e, after)));
  if (!shown) return undefined;
  // Not the names of the parameters: those are the tool's.
  const typed = join(
    isRecord(input)
      ? Object.entries(input).flatMap(([key, v]) => [
          ...(params.has(key) ? [] : [key]),
          ...allText(v),
        ])
      : allText(input),
  );
  // The author may have written the same name or sentence in public, too.
  let inPublic: ReadonlySet<string> | undefined;
  const isPublic = (secret: string): boolean => {
    inPublic ??= new Set(
      [...before.library.items.values()]
        .filter((i) => !i.secret)
        .flatMap((i) => [i.name, ...pieces(i.text)].map(words)),
    );
    return inPublic.has(secret);
  };
  for (const item of secrets) {
    for (const text of secretTexts(item, drafts)) {
      const secret = words(text);
      if (
        secret &&
        shown.includes(secret) &&
        typed.includes(secret) &&
        !isPublic(secret)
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
