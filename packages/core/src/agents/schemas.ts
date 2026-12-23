/** Shared tool schemas and small tool-input helpers used by host, keeper, and agent runtimes. */
import { fieldsToJsonSchema, locate, specToSchema } from "../items/index.js";
import { formatRef, parseRef } from "../refs.js";
import { cmpRef, type Draft } from "../state/index.js";
import type {
  Actor,
  CreateKind,
  Json,
  Library,
  ModelTool,
  Runtime,
  TypeItem,
} from "../types.js";
import { isRecord, MAX_THING_COUNT, sameJson } from "../values.js";
import { TOOL_TEXT } from "./prompts.js";

const STR = { type: "string" } as const;
const NUM = { type: "number" } as const;
const COUNT = {
  type: "integer",
  minimum: 1,
  maximum: MAX_THING_COUNT,
} as const;
const STR_LIST = { type: "array", items: STR } as const;

export const objSchema = (
  properties: Readonly<Record<string, Json>>,
  required?: readonly string[],
  closed = false,
): Readonly<Record<string, Json>> => ({
  type: "object",
  properties,
  ...(required ? { required } : {}),
  ...(closed ? { additionalProperties: false } : {}),
});

export const CHANGE_ITEM_SCHEMA = objSchema(
  {
    state: STR,
    character: {
      type: "string",
      description: "Whose value, for a state that each character has.",
    },
    set: {},
    add: NUM,
    push: {},
    remove: {},
    why: STR,
  },
  ["state", "why"],
);

const GIVE_ITEM_SCHEMA = objSchema(
  {
    thing: STR,
    from: {
      type: "string",
      description: '"player", or the character or place it leaves.',
    },
    to: {
      type: "string",
      description: '"player", a character or place, or "none" if used up.',
    },
    count: {
      ...COUNT,
      description: "How many; defaults to 1.",
    },
  },
  ["thing", "from", "to"],
);

const KEEPER_GIVE_ITEM_SCHEMA = objSchema(
  {
    thing: STR,
    from: STR,
    to: STR,
    count: COUNT,
    why: STR,
  },
  ["thing", "from", "to", "why"],
);

const KEEPER_MOVE_ITEM_SCHEMA = objSchema(
  {
    who: STR,
    to: STR,
  },
  ["who", "to"],
);

export const HOST_TOOLS: readonly ModelTool[] = [
  {
    name: "look",
    description: TOOL_TEXT.look,
    input: objSchema({ ref: STR, query: STR }, undefined, true),
  },
  {
    name: "change",
    description: TOOL_TEXT.change,
    input: objSchema(
      { changes: { type: "array", items: CHANGE_ITEM_SCHEMA } },
      ["changes"],
    ),
  },
  {
    name: "create",
    description: TOOL_TEXT.create,
    input: objSchema(
      {
        type: {
          type: "string",
          enum: ["note", "character", "place", "thing", "state"],
        },
        name: STR,
        text: STR,
        secret: { type: "boolean" },
        about: {
          type: "string",
          description: "Ref of an existing item that this adds to.",
        },
        keys: STR_LIST,
        at: {
          type: "string",
          description:
            "Where a character starts (place) or who/where holds a new thing (required for thing).",
        },
        count: {
          ...COUNT,
          description: "Starting count for a new thing; defaults to 1.",
        },
        value: {},
        kind: {
          type: "string",
          enum: ["number", "text", "flag", "list", "record"],
        },
        min: NUM,
        max: NUM,
        options: STR_LIST,
        each: { type: "string", enum: ["character"] },
        rule: STR,
      },
      ["type", "name"],
    ),
  },
  {
    name: "plan",
    description: TOOL_TEXT.plan,
    input: objSchema({}, undefined, true),
  },
];

/** What `plan` becomes once the story is told and nobody waits for the notes. */
export const WRITE_PLAN_TOOL: ModelTool = {
  name: "plan",
  description: TOOL_TEXT.writePlan,
  input: objSchema({ text: STR }, ["text"], true),
};

export function buildGiveTool(hasEvents = false): ModelTool {
  const props: Record<string, Json> = {
    gives: { type: "array", items: GIVE_ITEM_SCHEMA },
    why: STR,
    ...(hasEvents
      ? {
          apart: {
            type: "boolean",
            description:
              "Set true only when repeating a refused give because this transfer is separate from the named event.",
          },
        }
      : {}),
  };
  return {
    name: "give",
    description: TOOL_TEXT.give,
    input: objSchema(props, ["gives", "why"]),
  };
}

export const MOVE_TOOL: ModelTool = {
  name: "move",
  description: TOOL_TEXT.move,
  input: objSchema(
    {
      who: {
        type: "string",
        description: '"player", or the character who moved.',
      },
      to: {
        type: "string",
        description: 'Destination place, or "none" when leaving known places.',
      },
    },
    ["who", "to"],
    true,
  ),
};

export const SETTLE_TOOL: ModelTool = {
  name: "settle",
  description: TOOL_TEXT.settle,
  input: objSchema(
    {
      held: {
        type: "array",
        description:
          "Confirm held events from earlier turns (and any follow-up step unlocked from confirming one for that same earlier turn): whether each happened, and which case if it has cases.",
        items: objSchema(
          {
            event: STR,
            happened: { type: "boolean" },
            case: {
              type: "integer",
              minimum: 1,
              description: "1-based case number, when the event has cases.",
            },
          },
          ["event", "happened"],
        ),
      },
      events: {
        type: "array",
        description:
          "Events that the players' actions just caused to happen now.",
        items: objSchema(
          {
            event: STR,
            because: {
              type: "string",
              description:
                "What was said or done this turn that makes every part of its sentence true.",
            },
            happened: {
              type: "boolean",
              description:
                "Whether that makes it true. False for one you only considered: nothing comes of it.",
            },
            case: {
              type: "integer",
              minimum: 1,
              description: "1-based case number, when the event has cases.",
            },
          },
          ["event", "because", "happened"],
        ),
      },
    },
    undefined,
    true,
  ),
};

export function buildSettleTool(withSpeech = false): ModelTool {
  if (!withSpeech) return SETTLE_TOOL;
  return {
    name: "settle",
    description: TOOL_TEXT.settle,
    input: objSchema(
      {
        ...(SETTLE_TOOL.input.properties as Readonly<Record<string, Json>>),
        speech: {
          type: "array",
          description:
            'Spoken lines from "# Spoken lines" without a fixed recipient: { words: line number, to: public [acts] character or "none" }. Omit unspoken lines.',
          items: objSchema(
            { words: { type: "integer", minimum: 1 }, to: STR },
            ["words", "to"],
            true,
          ),
        },
      },
      undefined,
      true,
    ),
  };
}

export const SPEAK_TOOL: ModelTool = {
  name: "speak",
  description: TOOL_TEXT.speak,
  input: objSchema(
    {
      character: STR,
      words: {
        type: "string",
        description:
          "What a player said aloud to this character without quotation marks: phrases copied exactly from the action, in the same order. Leave out thoughts, intentions and narration, and do not reword; only Chinese pronouns may change. Omit when nothing was said to them, or when it is a numbered spoken line.",
      },
    },
    ["character"],
    true,
  ),
};

export const HEAR_TOOL: ModelTool = {
  name: "hear",
  description: TOOL_TEXT.hear,
  input: objSchema(
    {
      character: STR,
      words: {
        type: "array",
        items: { type: "integer", minimum: 1 },
        minItems: 1,
      },
    },
    ["character", "words"],
    true,
  ),
};

export const VERDICT_TOOL: ModelTool = {
  name: "verdict",
  description:
    "Report for each numbered event whether it actually happened in this turn's story.",
  input: objSchema(
    {
      verdicts: {
        type: "array",
        description: "One entry per numbered event.",
        items: objSchema(
          {
            event: {
              type: "integer",
              minimum: 1,
              description: "1-based event number from the list.",
            },
            answer: {
              type: "string",
              enum: ["yes", "no", "unsure"],
            },
            paragraph: {
              type: "integer",
              minimum: 1,
              description:
                "1-based paragraph number in this turn's story that shows it happened (required when answer is yes).",
            },
            case: {
              type: "integer",
              minimum: 1,
              description:
                "1-based case number, required when answer is yes and the event lists cases.",
            },
          },
          ["event", "answer"],
        ),
      },
    },
    ["verdicts"],
    true,
  ),
};

function givesProps(refused: number | undefined): Record<string, Json> {
  const gives = { type: "array", items: KEEPER_GIVE_ITEM_SCHEMA };
  if (refused === undefined) return { gives };
  if (refused === 0) return {};
  return {
    exchanges: {
      type: "array",
      description:
        "Corrections of exchanges that were refused. What is recorded already does not belong here.",
      items: objSchema(
        {
          exchange: {
            type: "integer",
            minimum: 1,
            maximum: refused,
            description: "The number under which it was refused.",
          },
          gives,
        },
        ["exchange", "gives"],
      ),
    },
  };
}

export function buildRecordTool(
  opts: {
    readonly hasThings?: boolean;
    readonly hasPlaces?: boolean;
    readonly summaryOnly?: boolean;
    /** Once gives were reported, only refused exchanges can be recorded: 1 to this number. */
    readonly refusedExchanges?: number;
  } = {},
): ModelTool {
  if (opts.summaryOnly) {
    return {
      name: "record",
      description:
        "Write down a short summary of this part of the story without recording state changes, gives, moves, or characters.",
      input: objSchema({ summary: STR }, ["summary"], true),
    };
  }
  const charProps: Record<string, Json> = {
    name: STR,
    text: STR,
    ...(opts.hasPlaces
      ? {
          at: {
            type: "string",
            description: "Place where this character appeared.",
          },
        }
      : {}),
  };
  const props: Record<string, Json> = {
    changes: { type: "array", items: CHANGE_ITEM_SCHEMA },
    ...(opts.hasThings ? givesProps(opts.refusedExchanges) : {}),
    ...(opts.hasPlaces
      ? { moves: { type: "array", items: KEEPER_MOVE_ITEM_SCHEMA } }
      : {}),
    characters: {
      type: "array",
      items: objSchema(charProps, ["name"]),
    },
    summary: STR,
  };
  return {
    name: "record",
    description: TOOL_TEXT.record,
    input: objSchema(props, ["summary"]),
  };
}

/** Puts the `character` of a change where names of states have it: "trust[mara]". */
export function withCharacter(
  change: Readonly<Record<string, Json>>,
  library: Library,
  from?: string,
): Readonly<Record<string, Json>> {
  const { state, character } = change;
  if (typeof state !== "string" || typeof character !== "string") return change;
  // Found without it: the state has one value, or its name says whose.
  const ref = locate(library, state, from, from !== undefined).ok
    ? undefined
    : parseRef(state);
  return ref && ref.key === undefined
    ? { ...change, state: formatRef({ ...ref, key: character.trim() }) }
    : change;
}

/** Shared handler for `change` tool calls from both the host and agent runtimes. */
export function applyChangeTool(
  input: Json,
  draft: Draft,
  by: Actor,
  opts?: {
    readonly from?: string;
    readonly onApplied?: () => void;
  },
): string {
  if (!isRecord(input)) return "Error: change input must be an object.";
  const list = Array.isArray(input.changes)
    ? input.changes
    : typeof input.state === "string"
      ? [input]
      : undefined;
  if (!list?.length) return "Error: change requires a non-empty changes list.";

  return list
    .map((entry) => {
      if (!isRecord(entry) || typeof entry.state !== "string")
        return "Refused: each change needs a state name.";
      const raw = withCharacter(entry, draft.library, opts?.from);
      const before = draft.events.length;
      const res = draft.change(by, raw);
      // As it was asked for: the full name would tell hidden states from missing ones.
      if (typeof res === "string") return `Refused ${entry.state}: ${res}`;
      if (draft.events.length > before) opts?.onApplied?.();
      const note = res.note ? ` (${res.note})` : "";
      const key = res.change.key ? `[${res.change.key}]` : "";
      return `Changed ${res.change.state}${key}: ${JSON.stringify(res.change.before)} -> ${JSON.stringify(res.change.after)}${note}`;
    })
    .join("\n");
}

const DYNAMIC_GIVE_SCHEMA = {
  ...objSchema(
    { thing: STR, from: STR, to: STR, count: COUNT },
    ["thing", "from", "to"],
    true,
  ),
  description:
    'Transfer a public unlocked thing (never by: owner, even from this package). thing: "<package>#<id>" (or own id); from/to: "player", "<package>#<id>", or "none" (from: "none" only for own unlocked things; not both "none"); count defaults to 1.',
} as const;

const CREATE_KIND_PROPS: Record<
  CreateKind,
  Readonly<Record<string, Readonly<Record<string, Json>>>>
> = {
  note: {
    always: { type: "boolean", description: "Show to the host every turn." },
  },
  character: {
    at: {
      type: "string",
      description: 'Starting place ref ("<package>#<id>") or "none".',
    },
    playable: { type: "boolean" },
  },
  place: {},
  thing: {
    stock: {
      type: "object",
      description:
        'Initial counts by holder ("player" or "<package>#<id>"), checked by give checks.',
      additionalProperties: COUNT,
    },
  },
};

const EVENT_STR = { type: "string", maxLength: 300 } as const;
const EVENT_SCHEMA = { ...EVENT_STR, description: "One event sentence." };
const EVENT_LIST_SCHEMA = {
  type: "array",
  items: EVENT_STR,
  minItems: 1,
  maxItems: 20,
  description: "1-20 ordered event sentences.",
};

const writableStateIds = (rt: Runtime): string[] =>
  rt.writes.states.map((r) => r.slice(rt.package.length + 1)).sort(cmpRef);

function buildDynamicEffectSchema(rt: Runtime): Readonly<Record<string, Json>> {
  const states = writableStateIds(rt);
  const actions: Record<string, Json> = {};
  if (rt.writes.thing) actions.give = DYNAMIC_GIVE_SCHEMA;
  if (states.length > 0) {
    const scope = `state of "${rt.package}" (${states.join(", ")}; or "<id>[<character>].<field>")`;
    actions.set = {
      type: "object",
      description: `Map ${scope} to its new value.`,
      additionalProperties: true,
    };
    actions.add = {
      type: "object",
      description: `Map numeric ${scope} to a number delta.`,
      additionalProperties: NUM,
    };
  }
  const names = Object.keys(actions);
  const item = objSchema(actions, undefined, true);
  return {
    ...objSchema(
      { do: { type: "array", minItems: 1, items: item } },
      ["do"],
      true,
    ),
    description: names.length
      ? `Runs once. Write { "do": [...] } where each entry has one key from ${names.join(", ")}.`
      : "No actions are permitted by this runtime's writes.",
  };
}

/** Generates the agent `create` tool schema from `rt.creates` using YAML field names. */
export function buildAgentCreateTool(rt: Runtime, library: Library): ModelTool {
  const { kinds } = rt.creates;
  const customTypes = rt.creates.types
    .map((ref) => library.items.get(ref))
    .filter((i): i is TypeItem => i?.type === "type");
  const labelOf = (t: TypeItem) => (t.package === rt.package ? t.id : t.ref);

  const properties: Record<string, Json> = {
    type: { type: "string", enum: [...kinds, ...customTypes.map(labelOf)] },
    id: {
      type: "string",
      description: 'Unique ID (omit to derive from "name").',
    },
    name: STR,
    text: STR,
    about: { type: "string", description: "Ref of a public existing item." },
    keys: STR_LIST,
  };
  const addProp = (name: string, schema: Readonly<Record<string, Json>>) => {
    if (!Object.hasOwn(properties, name)) properties[name] = schema;
    else if (!sameJson(properties[name], schema)) properties[name] = {};
  };

  const lines = [
    'Create one session item using YAML field names (never "acts", "secret", or "by").',
  ];
  for (const k of kinds) {
    const kp = k === "thing" && !rt.writes.thing ? {} : CREATE_KIND_PROPS[k];
    const opt = Object.keys(kp);
    const extra =
      k === "thing" ? "extra fields (e.g. weight in grams)" : "extra fields";
    lines.push(
      `- ${k}: common fields${opt.length ? `, optional ${opt.join(", ")}` : ""}, ${extra}.`,
    );
    for (const [name, schema] of Object.entries(kp)) addProp(name, schema);
  }
  for (const t of customTypes) {
    const parts: string[] = [];
    for (const [name, f] of Object.entries(t.fields)) {
      const list = f.spec.kind === "list";
      const kind =
        f.means === "event"
          ? list
            ? "[event]"
            : "event"
          : (f.means ?? f.spec.kind);
      parts.push(`${name}: ${kind}${f.optional ? " (optional)" : ""}`);
      const schema =
        f.means === "event"
          ? list
            ? EVENT_LIST_SCHEMA
            : EVENT_SCHEMA
          : f.means === "effect"
            ? buildDynamicEffectSchema(rt)
            : specToSchema(f.spec);
      addProp(name, schema);
    }
    lines.push(`- ${labelOf(t)}: common fields; ${parts.join(", ")}.`);
  }

  const required = [
    "type",
    "name",
    ...(kinds.length === 0 && customTypes.length === 1
      ? Object.entries(customTypes[0]!.fields)
          .filter(([, f]) => !f.optional)
          .map(([k]) => k)
      : []),
  ];
  return {
    name: "create",
    description: lines.join("\n"),
    input: objSchema(properties, required, kinds.length === 0),
  };
}

export const buildAgentChangeTool = (rt: Runtime): ModelTool => ({
  name: "change",
  description: `Update a writable state of this package (${writableStateIds(rt).join(", ")}). Give state, why (players may see why, so keep secrets out of it), and one of set, add, push, or remove.`,
  input: CHANGE_ITEM_SCHEMA,
});

export const buildAgentAnswerTool = (rt: Runtime): ModelTool => ({
  name: "answer",
  description:
    "Submit your final structured result; the run ends immediately when accepted.",
  input: fieldsToJsonSchema(rt.output!),
});

/** An agent gives a name; the kernel makes the ID from it. */
export const withoutId = (
  item: Readonly<Record<string, Json>>,
): Readonly<Record<string, Json>> =>
  Object.fromEntries(Object.entries(item).filter(([field]) => field !== "id"));
