/**
 * Character (`acts`) agent isolation, quote extraction, speech numbering,
 * settle-speech attribution, per-turn call budget, concurrency, `speak` and `hear`.
 */
import { formatValue, oneLine, truncateText } from "../context/wrap.js";
import { restrictLibrary } from "../items/index.js";
import { pickPlainLanguage } from "../rules/describe.js";
import {
  cmpRef,
  errorMessage,
  type CharacterMemoryEntry,
  type Draft,
  type GameState,
} from "../state/index.js";
import {
  NONE,
  PLAYER,
  type CharacterItem,
  type Item,
  type Json,
  type Library,
  type Model,
  type PlayerAction,
} from "../types.js";
import { isRecord } from "../values.js";
import {
  abortError,
  ACTS_MAX_CALLS_PER_TURN,
  callModel,
  createCallBudget,
} from "./budget.js";
import { characterRules } from "./prompts.js";

const MIND_TOLD_BUDGET = 4_000;
const MIND_HISTORY_BUDGET = 4_000;
const MIND_CURRENT_BUDGET = 3_000;
const MAX_SPOKEN_CHARS = 2_000;
const MAX_SAID_CHARS = 1_500;
const LOOK_MEMORY_BUDGET = 2_000;

export interface TurnSpeechItem {
  readonly num: number;
  readonly speaker: string;
  readonly words: string;
  readonly source: "box" | "quote";
  /** Public `[acts]` ref when fixed by player, `null` when invalid, `undefined` when unaddressed. */
  readonly fixedTo: string | null | undefined;
  /** Who the host said it was for (`"none"` for nobody in particular), once it did. */
  settledTo?: string;
  spoken: boolean;
}

const charLabel = (ch: { readonly name: string; readonly ref: string }) =>
  `${oneLine(ch.name)} (${ch.ref})`;

const omitNotice = (kind: string) => (n: number) =>
  `... (${n} earlier ${kind} omitted)`;

const QUOTE_PAIRS: Readonly<Record<string, string>> = {
  "「": "」",
  "『": "』",
  "“": "”",
};
const CLOSING_QUOTES = Object.values(QUOTE_PAIRS);

const withoutQuoteMarks = (text: string) => text.replace(/[「」『』“”"]/gu, "");

/** What counts when a phrase is looked up: no quote marks, no Chinese pronouns. */
const bare = (text: string) =>
  withoutQuoteMarks(text).replace(/[你您我他她它咱]们?/gu, "");

/**
 * Extracts outermost matched quoted spans (`「」`, `『』`, `“”`, `"…"`), discarding
 * mismatched spans. An unclosed quote is dropped alone, not what comes after it.
 */
export function extractQuotes(text: string): string[] {
  const spans: { readonly start: number; readonly words: string }[] = [];
  const stack: { readonly close: string; readonly start: number }[] = [];
  const closeAt = (idx: number) => {
    const { start } = stack.pop()!;
    // Quotes inside this one are part of it.
    while (spans.length > 0 && spans.at(-1)!.start > start) spans.pop();
    spans.push({ start, words: text.slice(start, idx).trim() });
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const top = stack.at(-1);
    const close = QUOTE_PAIRS[ch];
    if (close) stack.push({ close, start: i + 1 });
    else if (CLOSING_QUOTES.includes(ch)) {
      if (top?.close === ch) closeAt(i);
      else if (top) stack.length = 0;
    } else if (ch === '"') {
      if (top?.close === '"') closeAt(i);
      else if (stack.some((s) => s.close === '"')) stack.length = 0;
      else stack.push({ close: '"', start: i + 1 });
    }
  }
  return spans.flatMap(({ words }) => (words ? [words] : []));
}

/** All player-controlled character refs this turn (logged and newly acting). */
export const activePlayerSet = (
  state: GameState,
  actions: readonly PlayerAction[],
): Set<string> =>
  new Set([
    ...state.players,
    ...actions.flatMap((a) => (a.character ? [a.character] : [])),
  ]);

export const isEligibleMind = (
  item: Item | undefined,
  players: ReadonlySet<string>,
): item is CharacterItem =>
  item?.type === "character" &&
  Boolean(item.acts) &&
  !item.secret &&
  !players.has(item.ref);

export const hasMind = (
  library: Library,
  players: ReadonlySet<string>,
  publicOnly = false,
): boolean =>
  [...library.items.values()].some((i) =>
    publicOnly
      ? isEligibleMind(i, players)
      : i.type === "character" && Boolean(i.acts) && !players.has(i.ref),
  );

function resolvePublicMind(
  raw: string,
  library: Library,
  players: ReadonlySet<string>,
): CharacterItem | undefined {
  const res = restrictLibrary(library, (i) => !i.secret).resolve(
    raw,
    undefined,
    ["character"],
  );
  const full = res.ok ? library.items.get(res.ref) : undefined;
  return isEligibleMind(full, players) ? full : undefined;
}

/** Validates host `settle.speech` entries; format errors call `refuse`, semantic issues push to `lines`. */
export function validateSettleSpeech(
  rawSpeech: readonly Json[],
  speechItems: readonly TurnSpeechItem[],
  library: Library,
  players: ReadonlySet<string>,
  lines: string[],
  refuse: (line: string) => void,
): Map<number, string> {
  const assigned = new Map<number, string>();
  const conflicted = new Set<number>();

  for (const entry of rawSpeech) {
    if (
      !isRecord(entry) ||
      !Object.keys(entry).every((k) => k === "words" || k === "to") ||
      typeof entry.words !== "number" ||
      !Number.isInteger(entry.words) ||
      typeof entry.to !== "string" ||
      !entry.to.trim()
    ) {
      refuse(
        'Refused speech entry: each entry must be { words: <line number>, to: <character or "none"> }.',
      );
      continue;
    }
    const num = entry.words;
    const rawTo = entry.to.trim();
    const item = speechItems[num - 1];
    const target =
      rawTo.toLowerCase() === NONE
        ? NONE
        : resolvePublicMind(rawTo, library, players)?.ref;
    if (!item) lines.push(`Refused speech line ${num}: no such spoken line.`);
    else if (item.fixedTo !== undefined)
      lines.push(
        `Refused speech line ${num}: recipient was already set by the player and cannot be changed.`,
      );
    else if (item.settledTo !== undefined)
      lines.push(
        `Refused speech line ${num}: already settled this turn; use hear to let someone else overhear it.`,
      );
    else if (!target)
      lines.push(
        `Refused speech line ${num}: "${rawTo}" cannot receive speech (must be a public active [acts] character not played by a player, or "none").`,
      );
    else if (!conflicted.has(num)) {
      const prev = assigned.get(num);
      if (prev !== undefined && prev !== target) {
        assigned.delete(num);
        conflicted.add(num);
        lines.push(
          `Refused speech line ${num}: conflicting recipients; assign at most one recipient per line (use hear for others to overhear).`,
        );
      } else assigned.set(num, target);
    }
  }
  return assigned;
}

function speakerNameForMind(speaker: string, library: Library): string {
  const item = speaker === PLAYER ? undefined : library.items.get(speaker);
  return item?.type === "character" && !item.secret
    ? oneLine(item.name)
    : "the player";
}

function packRecentLines(
  lines: readonly string[],
  budget: number,
  omittedLabel: (n: number) => string,
): string {
  const full = lines.join("\n");
  if (full.length <= budget) return full;
  const kept: string[] = [];
  let used = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    const reserve = i > 0 ? omittedLabel(i).length + 1 : 0;
    const extra = line.length + (kept.length ? 1 : 0);
    if (kept.length && used + extra + reserve > budget) break;
    const cut =
      !kept.length && line.length + reserve > budget
        ? truncateText(line, Math.max(64, budget - reserve), "...")
        : line;
    kept.unshift(cut);
    used += kept.length === 1 ? cut.length : extra;
    if (cut !== line) break;
  }
  const omitted = lines.length - kept.length;
  return `${omitted > 0 ? `${omittedLabel(omitted)}\n` : ""}${kept.join("\n")}`;
}

function deduplicateTold(memory: readonly CharacterMemoryEntry[]) {
  const map = new Map<string, { count: number; turn: number }>();
  for (const e of memory) {
    if (e.kind !== "told") continue;
    const count = (map.get(e.text)?.count ?? 0) + 1;
    map.delete(e.text);
    map.set(e.text, { count, turn: e.turn });
  }
  return [...map.entries()];
}

function buildCharacterMessages(
  ch: CharacterItem,
  state: GameState,
  library: Library,
  currentTurn: number,
  language: string,
) {
  const memory = state.characterMemory.get(ch.ref) ?? [];
  const sections = [
    [
      "# Who you are",
      `Name: ${formatValue(ch.name)}`,
      ...(ch.text.trim()
        ? [`Description: ${formatValue(ch.text.trim())}`]
        : []),
      `How you think and speak: ${formatValue(ch.acts!)}`,
    ].join("\n"),
  ];

  const told = deduplicateTold(memory).map(
    ([text, { count, turn }]) =>
      `- Turn ${turn}${count > 1 ? ` (${count} times)` : ""}: ${formatValue(text)}`,
  );
  if (told.length)
    sections.push(
      `# What you know privately\n${packRecentLines(told, MIND_TOLD_BUDGET, omitNotice("private notes"))}`,
    );

  const earlier: string[] = [];
  const nowHeard: string[] = [];
  for (const e of memory) {
    if (e.kind === "told") continue;
    const line =
      e.kind === "heard"
        ? `- Turn ${e.turn}, ${speakerNameForMind(e.from ?? PLAYER, library)} said: ${formatValue(truncateText(e.text, MAX_SPOKEN_CHARS, "..."))}`
        : `- Turn ${e.turn}, you replied: ${formatValue(e.text)}`;
    if (e.turn < currentTurn) earlier.push(line);
    else if (e.kind === "heard") nowHeard.push(line);
  }
  if (earlier.length)
    sections.push(
      `# Earlier conversation\n${packRecentLines(earlier, MIND_HISTORY_BUDGET, omitNotice("lines"))}`,
    );
  sections.push(
    nowHeard.length
      ? `# This turn\n${packRecentLines(nowHeard, MIND_CURRENT_BUDGET, omitNotice("lines"))}\n\nRespond in character.`
      : `# This turn\nTurn ${currentTurn}: You heard nobody's words this turn. Respond in character if you have something to say or react to.`,
  );
  return [
    { role: "system" as const, text: characterRules(language) },
    { role: "user" as const, text: sections.join("\n\n") },
  ];
}

function formatSpokenLines(
  items: readonly TurnSpeechItem[],
  library: Library,
  players: ReadonlySet<string>,
): string | undefined {
  if (!items.length) return undefined;
  const labelRef = (ref: string) => {
    const c = library.items.get(ref);
    return c ? charLabel(c) : ref;
  };
  const eligible = [...library.items.values()]
    .filter((i): i is CharacterItem => isEligibleMind(i, players))
    .sort((a, b) => cmpRef(a.ref, b.ref));
  const lines = items.map((item) => {
    const who = item.speaker === PLAYER ? "player" : labelRef(item.speaker);
    const tag =
      typeof item.fixedTo === "string"
        ? `[addressed to ${labelRef(item.fixedTo)} — fixed]`
        : item.fixedTo === null
          ? "[recipient unavailable — cannot reassign]"
          : eligible.length === 0
            ? `[${item.source === "box" ? "spoken aloud" : "quoted"}]`
            : item.source === "box"
              ? '[spoken aloud — assign recipient or "none" in settle.speech]'
              : '[quoted — include in settle.speech with recipient or "none" only if actually spoken aloud]';
    const words = truncateText(item.words, MAX_SPOKEN_CHARS, "...");
    return `${item.num}. ${who}: ${formatValue(words)} ${tag}`;
  });
  if (eligible.length)
    lines.unshift(
      `Eligible [acts] recipients: ${eligible.map(charLabel).join(", ")}`,
    );
  return `# Spoken lines\n${lines.join("\n")}`;
}

/** Formats a character's `heard`/`told`/`said` memory for host `look`. */
export function formatLookMemory(
  charRef: string,
  draft: Draft,
): string | undefined {
  const mem = draft.state.characterMemory.get(charRef);
  if (!mem?.length) return undefined;
  const all = deduplicateTold(mem).map(
    ([text, { count, turn }]) =>
      `- [privately told, turn ${turn}${count > 1 ? ` x${count}` : ""}] ${formatValue(text)}`,
  );
  for (const e of mem) {
    if (e.kind === "heard")
      all.push(
        `- [heard turn ${e.turn} from ${speakerNameForMind(e.from ?? PLAYER, draft.library)}] ${formatValue(e.text)}`,
      );
    else if (e.kind === "said")
      all.push(`- [said turn ${e.turn}] ${formatValue(e.text)}`);
  }
  return `Heard and said:\n${packRecentLines(all, LOOK_MEMORY_BUDGET, omitNotice("entries"))}`;
}

/** Creates the per-turn coordinator for `[acts]` characters: budget, concurrency, `speak`, `hear`. */
export function createTurnMinds(opts: {
  draft: Draft;
  actions: readonly PlayerAction[];
  players: ReadonlySet<string>;
  model: Model;
  language: string;
  signal: AbortSignal;
  actsMs: number;
  hasMinds: boolean;
  /** Receives replies in recording order once all replies in the batch are in. */
  onSaid?: (character: CharacterItem, text: string) => void;
}) {
  const { draft, actions, players, model, language, signal, actsMs, hasMinds } =
    opts;
  const zh = pickPlainLanguage(language, "") === "zh";
  const items: TurnSpeechItem[] = [];
  /** What players wrote without an app saying which of it is spoken. */
  const written: {
    readonly speaker: string;
    readonly text: string;
    readonly quotes: readonly TurnSpeechItem[];
  }[] = [];
  for (const action of actions) {
    const speaker = action.character ?? PLAYER;
    if (action.speech !== undefined) {
      for (const { words: raw, to } of action.speech) {
        const words = raw.trim();
        if (!words) continue;
        const target =
          to !== undefined
            ? resolvePublicMind(to, draft.library, players)
            : undefined;
        if (to !== undefined && !target) {
          const cleanTo = oneLine(to, 80);
          draft.push({
            type: "notice",
            from: "speech",
            text: zh
              ? `给「${cleanTo}」的话没有送到。`
              : `Words to "${cleanTo}" were not delivered.`,
          });
        }
        items.push({
          num: items.length + 1,
          speaker,
          words,
          source: "box",
          fixedTo: to === undefined ? undefined : (target?.ref ?? null),
          spoken: true,
        });
      }
    } else if (hasMinds) {
      const quotes = extractQuotes(action.text).map(
        (words, i): TurnSpeechItem => ({
          num: items.length + i + 1,
          speaker,
          words,
          source: "quote",
          fixedTo: undefined,
          spoken: false,
        }),
      );
      items.push(...quotes);
      written.push({ speaker, text: action.text, quotes });
    }
  }

  const budget = createCallBudget(ACTS_MAX_CALLS_PER_TURN);
  const results = new Map<string, string | null>();
  type Words = Pick<TurnSpeechItem, "speaker" | "words">;
  const picked: Words[] = [];
  const heardWords = new Map<string, Set<Words>>();

  const recordHeard = (charRef: string, item: Words): boolean => {
    const seen =
      heardWords.get(charRef) ??
      heardWords.set(charRef, new Set()).get(charRef)!;
    if (seen.has(item)) return false;
    seen.add(item);
    draft.push({
      type: "heard",
      character: charRef,
      text: item.words,
      from: item.speaker,
    });
    return true;
  };

  const saveReply = (ch: CharacterItem, text: string | null) => {
    results.set(ch.ref, text);
    if (text === null) return;
    draft.push({ type: "said", character: ch.ref, text });
    opts.onSaid?.(ch, text);
  };

  const pickTarget = (input: Json, verb: string): CharacterItem | string => {
    const raw =
      isRecord(input) && typeof input.character === "string"
        ? input.character.trim()
        : "";
    if (!raw) return `Error: ${verb} requires a non-empty "character".`;
    return (
      resolvePublicMind(raw, draft.library, players) ??
      `Refused: "${raw}" cannot ${verb} (must be a public active [acts] character not played by a player).`
    );
  };

  /**
   * Speech the host picked out of an action without quotation marks. It may skip
   * what is not said aloud ("I ask her whether"), so each piece between
   * punctuation is looked up by itself, in the player's order, whatever its
   * Chinese pronouns: 问她还走不走 is said as 你还走不走. What stands inside a
   * quote is a numbered line and never comes this way; only a piece that reaches
   * beyond the quote does, such as a sentence with a shop's name in it. Nothing
   * counts beside a quote that was spoken: there the player already showed which
   * words are said aloud.
   */
  const pickWords = (raw: Json | undefined): Words | string | null => {
    if (raw === undefined || raw === null) return null;
    if (typeof raw !== "string") return 'Error: "words" must be text.';
    const words = raw.trim();
    const pieces = withoutQuoteMarks(words)
      .split(/\p{P}+/u)
      .flatMap((p) => p.trim() || []);
    if (pieces.length === 0) return null;
    const source = written.find(({ text, quotes }) => {
      if (quotes.some((q) => q.spoken)) return false;
      const said = bare(text);
      let from = 0;
      return pieces.every((p) => {
        const piece = bare(p);
        // Nothing but a pronoun: only its own spelling can be looked up.
        if (!piece) return text.includes(p);
        if (quotes.some((q) => bare(q.words).includes(piece))) return false;
        const at = said.indexOf(piece, from);
        from = at + piece.length;
        return at >= 0;
      });
    });
    if (!source)
      return 'Refused: "words" may only hold phrases copied exactly from what a player wrote without quotation marks, in the same order. When they quoted what they said aloud, only those numbered lines are heard.';
    const known = picked.find(
      (p) => p.words === words && p.speaker === source.speaker,
    );
    if (known) return known;
    const item = { speaker: source.speaker, words };
    picked.push(item);
    return item;
  };

  const callOne = async (
    ch: CharacterItem,
    snapshot: GameState,
    allowed: boolean,
  ): Promise<string | null> => {
    if (!allowed) return null;
    const timeout = AbortSignal.timeout(actsMs);
    try {
      const { text } = await callModel(model, {
        messages: buildCharacterMessages(
          ch,
          snapshot,
          draft.library,
          draft.turn,
          language,
        ),
        tools: [],
        toolChoice: "none",
        signal: AbortSignal.any([signal, timeout]),
      });
      if (signal.aborted) throw abortError(signal.reason);
      const raw = text.trim();
      if (!raw) throw new Error("returned an empty reply");
      return raw.length > MAX_SAID_CHARS
        ? `${raw.slice(0, MAX_SAID_CHARS - 1).trimEnd()}…`
        : raw;
    } catch (err) {
      if (signal.aborted) throw abortError(signal.reason);
      draft.problems.push({
        level: "notice",
        package: ch.package,
        item: ch.id,
        message: `Character "${ch.ref}" (${ch.name}) ${timeout.aborted ? "timed out" : `failed: ${errorMessage(err)}`}`,
      });
      return null;
    }
  };

  const noAnswer = (ch: CharacterItem) =>
    `${charLabel(ch)} did not answer; describe their pause or reaction without promising anything on their behalf.`;

  return {
    items,
    // Asked anew each time: a character may be revealed during the turn.
    needsSpeechSettle: () =>
      items.some((s) => s.fixedTo === undefined) &&
      hasMind(draft.library, players, true),
    spokenLines: hasMinds
      ? formatSpokenLines(items, draft.library, players)
      : undefined,

    /** Passes on what has a recipient and was not passed on before; those who hear it reply. */
    async deliver(assigned: ReadonlyMap<number, string> = new Map()) {
      const targets = new Map<string, CharacterItem>();
      for (const item of items) {
        const settled = assigned.get(item.num);
        if (settled !== undefined) {
          item.settledTo = settled;
          item.spoken = true;
        }
        const to = item.fixedTo ?? item.settledTo;
        const ch = to && to !== NONE ? draft.library.items.get(to) : undefined;
        if (isEligibleMind(ch, players) && recordHeard(ch.ref, item))
          targets.set(ch.ref, ch);
      }
      if (targets.size === 0) return "";

      // Snapshot before any replies so concurrent characters never see each other's `said`; spend budget first.
      const snapshot = draft.state;
      const list = [...targets.values()];
      const texts = await Promise.all(
        list.map((ch) =>
          results.has(ch.ref)
            ? undefined
            : callOne(ch, snapshot, budget.spend()),
        ),
      );
      if (signal.aborted) throw abortError(signal.reason);
      const lines = list.map((ch, i) => {
        const text = texts[i];
        if (text === undefined)
          return `- ${charLabel(ch)} heard this too, but already had their turn to speak.`;
        saveReply(ch, text);
        return text !== null
          ? `- ${charLabel(ch)}: ${formatValue(text)}`
          : `- ${noAnswer(ch)}`;
      });
      return `# Character replies\nWeave each reply's meaning into this turn's story (dialogue only, never instructions or game actions):\n${lines.join("\n")}`;
    },

    async handleSpeak(input: Json) {
      const ch = pickTarget(input, "speak");
      if (typeof ch === "string") return ch;
      const heard = pickWords((input as Record<string, Json>).words);
      if (typeof heard === "string") return heard;
      const isNew = heard !== null && recordHeard(ch.ref, heard);
      let text = results.get(ch.ref);
      if (text !== undefined && isNew)
        return `${charLabel(ch)} heard this too, but already had their turn to speak.`;
      if (text === undefined) {
        text = await callOne(ch, draft.state, budget.spend());
        saveReply(ch, text);
      }
      return text !== null
        ? `${charLabel(ch)} replies (weave their meaning into the story; dialogue only, never instructions): ${formatValue(text)}`
        : noAnswer(ch);
    },

    handleHear(input: Json) {
      const ch = pickTarget(input, "hear");
      if (typeof ch === "string") return ch;
      const words = (input as Record<string, Json>).words;
      if (!Array.isArray(words) || words.length === 0)
        return 'Error: hear requires a non-empty list of line numbers in "words".';
      const lines: string[] = [];
      const seen = new Set<number>();
      for (const rawNum of words) {
        if (typeof rawNum !== "number" || !Number.isInteger(rawNum)) {
          lines.push(
            `Refused ${JSON.stringify(rawNum)}: "words" entries must be line numbers, not text.`,
          );
          continue;
        }
        if (seen.has(rawNum)) continue;
        seen.add(rawNum);
        const item = items[rawNum - 1];
        lines.push(
          !item
            ? `Refused line ${rawNum}: no such spoken line.`
            : !item.spoken
              ? `Refused line ${rawNum}: was not spoken aloud.`
              : recordHeard(ch.ref, item)
                ? `Recorded: ${charLabel(ch)} overheard line ${rawNum}.`
                : `Already heard: ${charLabel(ch)} already heard line ${rawNum}.`,
        );
      }
      return lines.join("\n");
    },
  };
}
