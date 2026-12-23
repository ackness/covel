/**
 * Agent runtime runner (`runAgentRuntime`), shared `RuntimeEnv` / `readRuntimeStory`
 * / `emitReturnMessages` helpers, 8,000-char whole-entry materials packing, and
 * dynamically generated `create` tool schema.
 */
import {
  fitStoryBlock,
  neutralizeTags,
  oneLine,
  truncateText,
} from "../context/index.js";
import { fieldsToJsonSchema, specToSchema } from "../items/index.js";
import { formatRef, parseRef } from "../refs.js";
import {
  cmpRef,
  errorMessage,
  presentItemForCode,
  runtimeCanSeeItem,
  runtimeSeesSecretOrPublic,
  type Draft,
} from "../state/index.js";
import { hasStoryThisTurn, runConditionTriggers } from "../triggers/index.js";
import {
  type Actor,
  type AfterEvent,
  type CreateKind,
  type DecisionModel,
  type Item,
  type Json,
  type Library,
  type Model,
  type ModelTool,
  type ModelToolCall,
  type ReadKind,
  type Runtime,
  type RuntimeStory,
  type StateItem,
  type TypeItem,
} from "../types.js";
import { allMisfits, isRecord, MAX_THING_COUNT, toJson } from "../values.js";
import {
  abortError,
  createCallBudget,
  DEFAULT_LIMITS,
  type CallBudget,
} from "./budget.js";
import { runAgentLoop } from "./loop.js";
import { agentRuntimeRules } from "./prompts.js";
import { createFromRuntime } from "./runtime-create.js";
import { buildRuntimeToolRegistry, runtimeToModelTool } from "./runtimes.js";
import { CHANGE_ITEM_SCHEMA, objSchema } from "./schemas.js";

const MAX_NOTICE = 300;
const MAX_TELL = 1_000;
const AGENT_MAX_STEPS = 6;
export const AGENT_CATEGORY_BUDGET = 8_000;
const AGENT_KERNEL_TOOLS = new Set(["change", "create", "answer"]);

export interface RuntimeEnv {
  readonly random: () => number;
  readonly signal?: AbortSignal;
  readonly codeMs: number;
  readonly settleMs?: number;
  /** Host model shared by agent runtimes (`call` and `after`). */
  readonly model?: Model;
  /** Host turn call budget; decremented once per model call for `call` agents only. */
  readonly hostBudget?: CallBudget;
  readonly judge?: Model | DecisionModel;
  /** Mutable per-turn counter keyed by runtime ref (survives sub-draft rollbacks). */
  readonly askCounts?: Map<string, number>;
  /** Outermost draft where `asked` events persist even if nested tool/agent drafts roll back. */
  readonly askDraft?: Draft;
  readonly language?: string;
}

export type RuntimeCallOutcome =
  { readonly output: Json } | { readonly error: string };

export type AgentRunPayload =
  | { readonly kind: "call"; readonly input: Readonly<Record<string, Json>> }
  | { readonly kind: "after"; readonly events: readonly AfterEvent[] };

const KIND_HEADINGS: Readonly<
  Record<
    Exclude<ReadKind, "story">,
    { readonly heading: string; readonly plural: string }
  >
> = {
  character: { heading: "Characters", plural: "characters" },
  place: { heading: "Places", plural: "places" },
  thing: { heading: "Things", plural: "things" },
  note: { heading: "Notes", plural: "notes" },
  state: { heading: "States", plural: "states" },
};

const READ_ITEM_KIND_ORDER: readonly Exclude<ReadKind, "story">[] = [
  "character",
  "place",
  "thing",
  "note",
  "state",
];

/** Reads the latest written story and earlier summaries identically for functions and agents. */
export function readRuntimeStory(sub: Draft): RuntimeStory | undefined {
  const last = sub.state.stories.at(-1);
  if (!last) return undefined;
  const earlier = sub.state.stories.slice(0, -1).flatMap((s) => {
    const summary = sub.state.summaries.get(s.turn);
    return summary !== undefined ? [{ turn: s.turn, summary }] : [];
  });
  return {
    turn: last.turn,
    actions: last.actions.map((a) => ({
      ...(a.character !== undefined ? { character: a.character } : {}),
      text: a.text,
    })),
    text: last.text,
    earlier,
  };
}

/** Emits player-facing `notice` and next-turn `tell` from a runtime object result. */
export function emitReturnMessages(sub: Draft, rt: Runtime, value: Json): void {
  if (!isRecord(value)) return;
  const notice = typeof value.notice === "string" ? value.notice.trim() : "";
  if (notice) {
    sub.push({
      type: "notice",
      from: rt.ref,
      text: notice.slice(0, MAX_NOTICE),
    });
  }
  const tell = typeof value.tell === "string" ? value.tell.trim() : "";
  if (tell) {
    sub.push({
      type: "tell",
      from: rt.ref,
      text: tell.slice(0, MAX_TELL),
      // Tells emitted before this turn's story (e.g. a `call` runtime) are delivered next turn.
      ...(hasStoryThisTurn(sub) ? {} : { nextTurn: true as const }),
    });
  }
}

/** Packs whole lines within `maxChars`; never splits an entry mid-line. */
function packWholeLines(
  lines: readonly string[],
  maxChars: number,
  omitted: (n: number) => string,
  fromEnd = false,
): string {
  if (lines.length === 0) return "";
  const full = lines.join("\n");
  if (full.length <= maxChars) return full;

  const kept: string[] = [];
  let used = 0;
  const total = lines.length;
  for (let i = 0; i < total; i++) {
    const line = fromEnd ? lines[total - 1 - i]! : lines[i]!;
    const sep = kept.length > 0 ? 1 : 0;
    const rem = total - (kept.length + 1);
    const note = rem > 0 ? omitted(rem) : "";
    const noteExtra = note ? 1 + note.length : 0;
    if (used + sep + line.length + noteExtra > maxChars) break;
    kept.push(line);
    used += sep + line.length;
  }
  const missing = total - kept.length;
  const note = missing > 0 ? omitted(missing) : "";
  if (fromEnd) {
    kept.reverse();
    return note
      ? kept.length > 0
        ? `${note}\n${kept.join("\n")}`
        : note
      : kept.join("\n");
  }
  return note
    ? kept.length > 0
      ? `${kept.join("\n")}\n${note}`
      : note
    : kept.join("\n");
}

function formatStoryCategory(
  story: RuntimeStory,
  sees: (item: Item) => boolean,
  library: Library,
  maxChars: number,
): string {
  const actionLines = story.actions
    .filter((a) => a.text.trim().length > 0)
    .map((a) => {
      const text = neutralizeTags(a.text.trim());
      if (!a.character) return `- ${text}`;
      const ch = library.items.get(a.character);
      return ch && sees(ch)
        ? `- ${oneLine(ch.name)} (${ch.ref}): ${text}`
        : `- ${text}`;
    });
  const actionsBlock =
    actionLines.length > 0
      ? `Players' words:\n${truncateText(actionLines.join("\n"), Math.min(2_000, Math.floor(maxChars / 2)), "... (truncated)")}\n\n`
      : "";

  const earlierLines = story.earlier.map(
    (e) => `- Turn ${e.turn}: ${neutralizeTags(e.summary)}`,
  );
  const omitEarlier = (n: number) =>
    `... (${n} earlier ${n === 1 ? "summary" : "summaries"} omitted)`;
  const earlierHeader = "## Earlier summaries\n";
  const latestHeader = `## Turn ${story.turn}\n`;

  const minEarlierReserve =
    earlierLines.length > 0
      ? earlierHeader.length + omitEarlier(earlierLines.length).length + 2
      : 0;
  const maxLatestStoryChars = Math.max(
    64,
    maxChars - minEarlierReserve - latestHeader.length - actionsBlock.length,
  );
  const storyBlock = fitStoryBlock(
    story.turn,
    story.text,
    maxLatestStoryChars,
    "... (story truncated)",
  );
  const latestSection = `${latestHeader}${actionsBlock}${storyBlock}`;

  if (earlierLines.length === 0) return latestSection;

  const remForEarlier =
    maxChars - latestSection.length - 2 - earlierHeader.length;
  const packedEarlier = packWholeLines(
    earlierLines,
    Math.max(0, remForEarlier),
    omitEarlier,
    true,
  );
  return `${earlierHeader}${packedEarlier}\n\n${latestSection}`;
}

/** Builds the agent's user-message materials strictly using the same visibility rules as function runtimes. */
function buildAgentMaterials(
  rt: Runtime,
  sub: Draft,
  payload: AgentRunPayload,
): string {
  const sees = (item: Item) => runtimeSeesSecretOrPublic(item, rt);
  const presentLine = (item: Item): string => {
    const json = neutralizeTags(
      JSON.stringify(presentItemForCode(item, sees, sub.library, sub.state)),
    );
    return item.secret ? `[secret] ${json}` : json;
  };
  const seenRefs = new Set<string>();
  const sections: string[] = [];

  if (payload.kind === "call" && Object.keys(payload.input).length > 0) {
    const raw = neutralizeTags(JSON.stringify(payload.input));
    sections.push(
      `# Input\n${truncateText(raw, AGENT_CATEGORY_BUDGET, "... (truncated)")}`,
    );
  }

  if (payload.kind === "after") {
    if (payload.events.length === 0) {
      sections.push("# Events\n(none this turn)");
    } else {
      const eventLines = payload.events.map((ev) =>
        neutralizeTags(JSON.stringify(ev)),
      );
      const packed = packWholeLines(
        eventLines,
        AGENT_CATEGORY_BUDGET,
        (n) => `... (${n} more ${n === 1 ? "event" : "events"} omitted)`,
      );
      sections.push(`# Events\n${packed}`);
    }
  }

  if (rt.reads.kinds.includes("story")) {
    const story = readRuntimeStory(sub);
    sections.push(
      story
        ? `# Story\n${formatStoryCategory(story, sees, sub.library, AGENT_CATEGORY_BUDGET)}`
        : "# Story\n(no story written yet)",
    );
  }

  // Writable states are always provided with their current values and rules, even if omitted from `read`.
  if (rt.writes.states.length > 0) {
    const writableStates = [...rt.writes.states]
      .sort(cmpRef)
      .map((ref) => sub.library.items.get(ref))
      .filter((i): i is StateItem => i?.type === "state");
    for (const st of writableStates) seenRefs.add(st.ref);
    if (writableStates.length > 0) {
      const packed = packWholeLines(
        writableStates.map(presentLine),
        AGENT_CATEGORY_BUDGET,
        (n) => `... (${n} more writable states omitted)`,
      );
      sections.push(`# Writable states\n${packed}`);
    }
  }

  for (const kind of READ_ITEM_KIND_ORDER) {
    if (!rt.reads.kinds.includes(kind)) continue;
    const { heading, plural } = KIND_HEADINGS[kind];
    const items = [...sub.library.items.values()]
      .filter(
        (i) =>
          i.type === kind && !seenRefs.has(i.ref) && runtimeCanSeeItem(i, rt),
      )
      .sort((a, b) => cmpRef(a.ref, b.ref));
    for (const it of items) seenRefs.add(it.ref);
    if (items.length === 0) {
      sections.push(`# ${heading}\n(none)`);
    } else {
      const packed = packWholeLines(
        items.map(presentLine),
        AGENT_CATEGORY_BUDGET,
        (n) => `... (${n} more ${plural} omitted)`,
      );
      sections.push(`# ${heading}\n${packed}`);
    }
  }

  for (const typeRef of [...rt.reads.types].sort(cmpRef)) {
    const items = [...sub.library.items.values()]
      .filter(
        (i) =>
          i.type === "other" &&
          i.definedBy === typeRef &&
          !seenRefs.has(i.ref) &&
          runtimeCanSeeItem(i, rt),
      )
      .sort((a, b) => cmpRef(a.ref, b.ref));
    for (const it of items) seenRefs.add(it.ref);
    if (items.length === 0) {
      sections.push(`# ${typeRef}\n(none)`);
    } else {
      const packed = packWholeLines(
        items.map(presentLine),
        AGENT_CATEGORY_BUDGET,
        (n) => `... (${n} more omitted)`,
      );
      sections.push(`# ${typeRef}\n${packed}`);
    }
  }

  const namedItems = [...rt.reads.refs]
    .filter((ref) => !seenRefs.has(ref))
    .sort(cmpRef)
    .map((ref) => sub.library.items.get(ref))
    .filter((i): i is Item => i !== undefined && runtimeCanSeeItem(i, rt));
  for (const it of namedItems) seenRefs.add(it.ref);
  if (namedItems.length > 0) {
    const packed = packWholeLines(
      namedItems.map(presentLine),
      AGENT_CATEGORY_BUDGET,
      (n) => `... (${n} more omitted)`,
    );
    sections.push(`# Named items\n${packed}`);
  }

  return sections.length > 0 ? sections.join("\n\n") : "# Materials\n(none)";
}

function buildDynamicEffectSchema(rt: Runtime): Readonly<Record<string, Json>> {
  const ownStates = rt.writes.states
    .map((ref) => ref.slice(rt.package.length + 1))
    .sort(cmpRef);
  const allowedActions: string[] = [];
  if (rt.writes.thing) allowedActions.push("give");
  if (ownStates.length > 0) allowedActions.push("set", "add");

  const allowedClause =
    allowedActions.length > 0
      ? `Permitted actions for this runtime: ${allowedActions.join(", ")}.`
      : "This runtime has no write permissions for dynamic effects.";

  return {
    type: "object",
    description: `Effect written as { "do": [ ... ] } (runs once). Only "give", "set", and "add" actions are supported; each entry has exactly one of those keys. ${allowedClause}`,
    properties: {
      do: {
        type: "array",
        minItems: 1,
        description:
          'Non-empty list of actions. Each action object has exactly one key: "give", "set", or "add".',
        items: {
          type: "object",
          properties: {
            give: {
              type: "object",
              description: rt.writes.thing
                ? 'Transfer a public unlocked thing (locked "by: owner" things are forbidden, even from this package). Write "thing" as "<package>#<id>" (or bare id for own things); write "from" and "to" as "player", "<package>#<id>", or "none" ("from: none" only for this package\'s own unlocked things; not both "none").'
                : "Not permitted for this runtime (requires writes: [thing]).",
              properties: {
                thing: { type: "string" },
                from: { type: "string" },
                to: { type: "string" },
                count: {
                  type: "integer",
                  minimum: 1,
                  maximum: MAX_THING_COUNT,
                  description: "Whole number >= 1; defaults to 1.",
                },
              },
              required: ["thing", "from", "to"],
              additionalProperties: false,
            },
            set: {
              type: "object",
              description:
                ownStates.length > 0
                  ? `Map a writable state of "${rt.package}" to its new value. Name states as bare id, or "<id>[<character-ref>].<field>" for per-character or record states. Writable states: ${ownStates.join(", ")}.`
                  : "Not permitted for this runtime (no writable states declared in writes).",
              additionalProperties: true,
            },
            add: {
              type: "object",
              description:
                ownStates.length > 0
                  ? `Map a writable numeric state of "${rt.package}" to a number delta. Name states as bare id, or "<id>[<character-ref>].<field>". Writable states: ${ownStates.join(", ")}.`
                  : "Not permitted for this runtime (no writable states declared in writes).",
              additionalProperties: { type: "number" },
            },
          },
          additionalProperties: false,
        },
      },
    },
    required: ["do"],
    additionalProperties: false,
  };
}

function summarizeTypeFields(typeItem: TypeItem): string {
  const parts = Object.entries(typeItem.fields).map(([name, field]) => {
    const opt = field.optional ? " (optional)" : " (required)";
    if (field.means === "event") {
      return `${name}: ${field.spec.kind === "list" ? "1-20 event sentences" : "event sentence"}${opt}`;
    }
    if (field.means === "effect") {
      return `${name}: { do: [...] } with only give/set/add${opt}`;
    }
    return `${name}: ${field.spec.kind}${opt}`;
  });
  return parts.length > 0 ? parts.join("; ") : "common fields only";
}

/**
 * Generates the `create` ModelTool from `rt.creates` and active `TypeItem`
 * definitions, using the exact YAML field names authors write.
 */
export function buildAgentCreateTool(rt: Runtime, library: Library): ModelTool {
  const kinds: readonly CreateKind[] = rt.creates.kinds;
  const customTypes: TypeItem[] = rt.creates.types
    .map((ref) => library.items.get(ref))
    .filter((i): i is TypeItem => i?.type === "type");

  const typeLabelOf = (t: TypeItem): string =>
    t.package === rt.package ? t.id : t.ref;

  const allTypeLabels = [...kinds, ...customTypes.map(typeLabelOf)];
  const multiTarget = allTypeLabels.length > 1;

  const descLines: string[] = [
    'Create one new session item using YAML field names. Never include "acts", "secret", or "by". "id" must be unique (omit to derive from "name").',
    "Allowed types:",
  ];
  for (const k of kinds) {
    switch (k) {
      case "note":
        descLines.push(
          "- note: type, name, optional id, text, about, keys, always (boolean), plus extra fields.",
        );
        break;
      case "character":
        descLines.push(
          '- character: type, name, optional id, text, about, keys, at (place ref or "none"), playable (boolean), plus extra fields.',
        );
        break;
      case "place":
        descLines.push(
          "- place: type, name, optional id, text, about, keys, plus extra fields.",
        );
        break;
      case "thing":
        descLines.push(
          rt.writes.thing
            ? '- thing: type, name, optional id, text, about, keys, stock ({ "<holder>": <count >= 1> }, holders are "player" or a character/place ref, checked by give checks), plus extra fields (e.g. weight in grams).'
            : "- thing: type, name, optional id, text, about, keys, plus extra fields (e.g. weight in grams). Cannot set stock without writes: [thing].",
        );
        break;
    }
  }
  for (const t of customTypes) {
    descLines.push(
      `- ${typeLabelOf(t)}: type, name, optional id, text, about, keys; ${summarizeTypeFields(t)}.`,
    );
  }

  const properties: Record<string, Json> = {
    type: {
      type: "string",
      enum: allTypeLabels,
      description: "Kind or type of item to create.",
    },
    id: {
      type: "string",
      description:
        'Optional unique ID (letters, digits, "-", "_"). Derived from "name" if omitted.',
    },
    name: {
      type: "string",
      description: "Display name shown to players.",
    },
    text: {
      type: "string",
      description: "Prose description of the item.",
    },
    about: {
      type: "string",
      description: "Optional ref of a public existing item that this adds to.",
    },
    keys: {
      type: "array",
      items: { type: "string" },
      description: "Optional extra search keywords.",
    },
  };

  const addProp = (
    name: string,
    owner: string,
    schema: Readonly<Record<string, Json>>,
  ) => {
    const tagged =
      multiTarget && typeof schema.description === "string"
        ? { ...schema, description: `[${owner}] ${schema.description}` }
        : multiTarget
          ? { ...schema, description: `[${owner}]` }
          : schema;
    if (!Object.hasOwn(properties, name)) {
      properties[name] = tagged;
      return;
    }
    const prev = properties[name];
    const prevDesc =
      isRecord(prev) && typeof prev.description === "string"
        ? prev.description
        : "";
    const nextDesc =
      typeof tagged.description === "string"
        ? tagged.description
        : `[${owner}]`;
    properties[name] = {
      description: prevDesc ? `${prevDesc} | ${nextDesc}` : nextDesc,
    };
  };

  if (kinds.includes("note")) {
    addProp("always", "note", {
      type: "boolean",
      description: "Keep this note in front of the host every turn.",
    });
  }
  if (kinds.includes("character")) {
    addProp("at", "character", {
      type: "string",
      description:
        'Place ref ("<package>#<id>") where the character starts, or "none".',
    });
    addProp("playable", "character", {
      type: "boolean",
      description: "Whether a player may play this character.",
    });
  }
  if (kinds.includes("thing") && rt.writes.thing) {
    addProp("stock", "thing", {
      type: "object",
      description:
        'Initial counts by holder, e.g. { "player": 1 } or { "<package>#<id>": 2 }. Values are whole numbers >= 1; checked by active give checks.',
      additionalProperties: {
        type: "integer",
        minimum: 1,
        maximum: MAX_THING_COUNT,
      },
    });
  }

  for (const t of customTypes) {
    const owner = typeLabelOf(t);
    for (const [fieldName, fieldSpec] of Object.entries(t.fields)) {
      let schema: Readonly<Record<string, Json>>;
      if (fieldSpec.means === "event") {
        schema =
          fieldSpec.spec.kind === "list"
            ? {
                type: "array",
                items: { type: "string", maxLength: 300 },
                minItems: 1,
                maxItems: 20,
                description:
                  "Ordered list of 1-20 plain sentences describing what must happen in the story (judged one by one).",
              }
            : {
                type: "string",
                maxLength: 300,
                description:
                  "One plain sentence describing what must happen in the story (judged by the judge).",
              };
      } else if (fieldSpec.means === "effect") {
        schema = buildDynamicEffectSchema(rt);
      } else {
        schema = specToSchema(fieldSpec.spec);
      }
      addProp(fieldName, owner, schema);
    }
  }

  const singleCustom = kinds.length === 0 && customTypes.length === 1;
  const required = singleCustom
    ? [
        "type",
        "name",
        ...Object.entries(customTypes[0]!.fields)
          .filter(([, f]) => !f.optional)
          .map(([k]) => k),
      ]
    : ["type", "name"];
  const closed = kinds.length === 0;

  return {
    name: "create",
    description: descLines.join("\n"),
    input: objSchema(properties, required, closed),
  };
}

function buildAgentChangeTool(rt: Runtime): ModelTool {
  const names = rt.writes.states
    .map((ref) => ref.slice(rt.package.length + 1))
    .sort(cmpRef);
  return {
    name: "change",
    description: `Update one of this package's writable states (${names.join(", ")}). Give state, why (players may see why, so keep secrets out of it), and exactly one of set, add, push, or remove.`,
    input: CHANGE_ITEM_SCHEMA,
  };
}

function buildAgentAnswerTool(rt: Runtime): ModelTool {
  return {
    name: "answer",
    description:
      "Submit your final structured result. All required fields must match the declared schema; your run ends immediately when accepted.",
    input: fieldsToJsonSchema(rt.output!),
  };
}

/** Attaches `[character]` for own `each: character` states when supplied separately. */
function withRuntimeCharacter(
  change: Readonly<Record<string, Json>>,
  library: Library,
  pkg: string,
): Readonly<Record<string, Json>> {
  const { state, character } = change;
  if (typeof state !== "string" || typeof character !== "string") return change;
  const p = parseRef(state);
  if (!p || p.key !== undefined) return change;
  const target = library.items.get(`${p.package ?? pkg}#${p.id}`);
  if (target?.type !== "state" || target.each !== "character") return change;
  return { ...change, state: formatRef({ ...p, key: character.trim() }) };
}

function handleAgentChange(
  input: Json,
  sub: Draft,
  rt: Runtime,
  actor: Actor,
  random: () => number,
): string {
  if (!isRecord(input)) return "Error: change input must be an object.";
  const list = Array.isArray(input.changes)
    ? input.changes
    : typeof input.state === "string"
      ? [input]
      : undefined;
  if (!list?.length)
    return "Error: change requires a state name and operation.";

  return list
    .map((entry) => {
      if (!isRecord(entry) || typeof entry.state !== "string")
        return "Refused: each change needs a state name.";
      const raw = withRuntimeCharacter(entry, sub.library, rt.package);
      const beforeLen = sub.events.length;
      const res = sub.change(actor, raw);
      if (typeof res === "string") return `Refused ${raw.state}: ${res}`;
      if (sub.events.length > beforeLen) {
        runConditionTriggers(sub, random);
      }
      const note = res.note ? ` (${res.note})` : "";
      const key = res.change.key ? `[${res.change.key}]` : "";
      return `Changed ${res.change.state}${key}: ${JSON.stringify(res.change.before)} -> ${JSON.stringify(res.change.after)}${note}`;
    })
    .join("\n");
}

/**
 * Runs one agent runtime (`at: call` or `at: after`) in a forked draft,
 * committing writes only on completion and rolling back everything (including
 * tool writes and tool `call` records) on failure while preserving `asked`
 * judge logs and author-visible problems.
 */
export async function runAgentRuntime(
  draft: Draft,
  rt: Runtime,
  payload: AgentRunPayload,
  env: RuntimeEnv,
  invokeTool: (
    sub: Draft,
    toolRt: Runtime,
    by: Actor,
    rawInput: unknown,
    toolEnv: RuntimeEnv,
  ) => Promise<RuntimeCallOutcome>,
  onSuccess?: (sub: Draft) => void,
): Promise<
  | { readonly value: Json }
  | { readonly failure: string; readonly timedOut: boolean }
> {
  if (!env.model) {
    return { failure: "no model configured", timedOut: false };
  }
  if (env.signal?.aborted) {
    return { failure: "timed out", timedOut: true };
  }

  const sub = draft.fork();
  const limitMs = env.settleMs ?? DEFAULT_LIMITS.settleMs;
  const timeout = AbortSignal.timeout(limitMs);
  const signal = env.signal ? AbortSignal.any([env.signal, timeout]) : timeout;
  const actor: Actor = { kind: "runtime", ref: rt.ref };

  // Share mutable per-turn ask counters and log `asked` directly onto the
  // outermost draft so judge quota survives even when this agent rolls back.
  const askCounts =
    env.askCounts ?? new Map(draft.state.asksByTurn.get(draft.turn) ?? []);
  const askDraft = env.askDraft ?? draft;
  const toolEnv: RuntimeEnv = {
    ...env,
    signal,
    askCounts,
    askDraft,
    // Function tools cannot invoke agents, so hostBudget is not passed further down.
    hostBudget: undefined,
  };

  const pkgToolRuntimes = rt.tools
    .map((ref) => sub.library.runtimes.get(ref))
    .filter((r): r is Runtime => r !== undefined && r.fn !== undefined);
  const toolRegistry = buildRuntimeToolRegistry(
    pkgToolRuntimes,
    AGENT_KERNEL_TOOLS,
  );
  const packageTools = [...toolRegistry.byToolName.entries()].map(
    ([name, fnRt]) => runtimeToModelTool(fnRt, name),
  );

  const hasChange = rt.writes.states.length > 0;
  const hasCreate =
    rt.creates.kinds.length > 0 ||
    rt.creates.types.some((ref) => sub.library.items.get(ref)?.type === "type");
  const hasOutput = rt.output !== undefined;

  const changeTool = hasChange ? buildAgentChangeTool(rt) : undefined;
  const createTool = hasCreate
    ? buildAgentCreateTool(rt, sub.library)
    : undefined;
  const answerTool = hasOutput ? buildAgentAnswerTool(rt) : undefined;

  const allTools: readonly ModelTool[] = [
    ...packageTools,
    ...(changeTool ? [changeTool] : []),
    ...(createTool ? [createTool] : []),
    ...(answerTool ? [answerTool] : []),
  ];

  const systemText = agentRuntimeRules({
    language: env.language ?? "English",
    authorPrompt: rt.agent!,
    hasFunctionTools: packageTools.length > 0,
    hasChange,
    hasCreate,
    hasOutput,
  });
  const userText = buildAgentMaterials(rt, sub, payload);

  let outOfBudget = false;
  const meteredModel: Model = (req) => {
    if (env.hostBudget && !env.hostBudget.spend()) {
      outOfBudget = true;
      throw new Error("host call limit reached");
    }
    return env.model!(req);
  };

  let acceptedOutput: Readonly<Record<string, Json>> | undefined;

  const runTool = async (call: ModelToolCall): Promise<string> => {
    const clean = toJson(call.input);
    if (!clean.ok) return `Error: ${clean.reason}`;

    if (call.name === "answer" && hasOutput) {
      if (!isRecord(clean.value)) {
        return "Error: answer input must be a JSON object.";
      }
      const misfits = allMisfits(rt.output!, clean.value);
      if (misfits.length > 0) {
        return `Error: ${misfits.map((m) => m.reason).join("; ")}. Fix the fields and call answer again.`;
      }
      acceptedOutput = clean.value;
      return "Accepted.";
    }

    if (call.name === "change" && hasChange) {
      return handleAgentChange(clean.value, sub, rt, actor, env.random);
    }

    if (call.name === "create" && hasCreate) {
      try {
        const ref = createFromRuntime({
          sub,
          rt,
          rawInput: clean.value,
          random: env.random,
          language: env.language,
        });
        return `Created ${ref}.`;
      } catch (err) {
        return `Refused: ${errorMessage(err)}`;
      }
    }

    const toolRt = toolRegistry.byToolName.get(call.name);
    if (!toolRt) return `Error: unknown tool "${call.name}".`;
    const res = await invokeTool(sub, toolRt, actor, clean.value, toolEnv);
    return "error" in res ? `Error: ${res.error}.` : JSON.stringify(res.output);
  };

  try {
    const loopRes = await runAgentLoop({
      model: meteredModel,
      initialMessages: [
        { role: "system", text: systemText },
        { role: "user", text: userText },
      ],
      getTools: (step) => {
        if (step === AGENT_MAX_STEPS - 1) {
          return answerTool ? [answerTool] : [];
        }
        return allTools;
      },
      getToolChoice: (step) => {
        if (step === AGENT_MAX_STEPS - 1) {
          return hasOutput ? { tool: "answer" } : "none";
        }
        return "auto";
      },
      allowLastStepTool: hasOutput,
      maxSteps: AGENT_MAX_STEPS,
      // Model calls (not individual tool calls) are metered by `meteredModel` and `maxSteps`.
      budget: createCallBudget(Number.MAX_SAFE_INTEGER),
      signal,
      runTool,
      stopAfterCall: () => acceptedOutput !== undefined,
      onNoToolCalls: hasOutput
        ? (step) =>
            step < AGENT_MAX_STEPS - 1
              ? "Call the answer tool with all required output fields to submit your result."
              : undefined
        : undefined,
      report: (p) => sub.problems.push(p),
    });
    if (signal.aborted) throw abortError(signal.reason);

    if (hasOutput && acceptedOutput === undefined) {
      draft.problems.push(...sub.problems);
      return {
        failure: "did not submit a valid answer within the step limit",
        timedOut: false,
      };
    }

    const outValue: Json = hasOutput ? acceptedOutput! : loopRes.text;
    emitReturnMessages(sub, rt, outValue);
    onSuccess?.(sub);
    draft.absorb(sub);
    return { value: outValue };
  } catch (err) {
    draft.problems.push(...sub.problems);
    const timedOut = !outOfBudget && signal.aborted;
    return {
      failure: outOfBudget
        ? "host call limit reached"
        : timedOut
          ? "timed out"
          : errorMessage(err),
      timedOut,
    };
  }
}
