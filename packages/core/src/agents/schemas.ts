/** Shared tool schemas and small tool-input helpers used by host and keeper. */
import { locate } from "../items/index.js";
import { formatRef, parseRef } from "../refs.js";
import type { Json, Library, ModelTool, TriggerItem } from "../types.js";
import { TOOL_TEXT } from "./prompts.js";

const STR = { type: "string" } as const;
const NUM = { type: "number" } as const;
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
        type: { type: "string", enum: ["note", "character", "state"] },
        name: STR,
        text: STR,
        secret: { type: "boolean" },
        about: {
          type: "string",
          description: "Ref of an existing item that this adds to.",
        },
        keys: STR_LIST,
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

export const HAPPENED_TOOL: ModelTool = {
  name: "happened",
  description: TOOL_TEXT.happened,
  input: objSchema({ triggers: STR_LIST }, ["triggers"], true),
};

export const RECORD_TOOL: ModelTool = {
  name: "record",
  description: TOOL_TEXT.record,
  input: objSchema(
    {
      changes: { type: "array", items: CHANGE_ITEM_SCHEMA },
      characters: {
        type: "array",
        items: objSchema({ name: STR, text: STR }, ["name"]),
      },
      happened: STR_LIST,
      summary: STR,
    },
    ["summary"],
  ),
};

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

/** Matches a full trigger ref or a unique bare trigger id on `allowed`. */
export function matchAllowedTrigger(
  raw: string,
  allowed: ReadonlyMap<string, TriggerItem>,
): TriggerItem | undefined {
  const name = raw.trim();
  const direct = allowed.get(name);
  if (direct) return direct;
  const byId = [...allowed.values()].filter((t) => t.id === name);
  return byId.length === 1 ? byId[0] : undefined;
}
