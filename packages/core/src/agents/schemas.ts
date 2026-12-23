/** Shared tool schemas and small tool-input helpers used by host and keeper. */
import { locate } from "../items/index.js";
import { formatRef, parseRef } from "../refs.js";
import type { Json, Library, ModelTool } from "../types.js";
import { MAX_THING_COUNT } from "../values.js";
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
    input: objSchema({ text: STR }, ["text"], true),
  },
];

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
            case: {
              type: "integer",
              minimum: 1,
              description: "1-based case number, when the event has cases.",
            },
          },
          ["event", "because"],
        ),
      },
    },
    undefined,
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
): Readonly<Record<string, Json>> {
  const { state, character } = change;
  if (typeof state !== "string" || typeof character !== "string") return change;
  // Found without it: the state has one value, or its name says whose.
  const ref = locate(library, state).ok ? undefined : parseRef(state);
  return ref
    ? { ...change, state: formatRef({ ...ref, key: character.trim() }) }
    : change;
}

/** An agent gives a name; the kernel makes the ID from it. */
export const withoutId = (
  item: Readonly<Record<string, Json>>,
): Readonly<Record<string, Json>> =>
  Object.fromEntries(Object.entries(item).filter(([field]) => field !== "id"));
