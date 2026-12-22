/** Host agent turn: kernel tools, dynamic abilities, empty-story retry, <choices>. */
import {
  buildHostMessages,
  watchableSentenceTriggers,
} from "../context/index.js";
import { parseCreated } from "../items/index.js";
import type { Draft, GameState } from "../state/index.js";
import { canTriggerFire, fireTrigger } from "../triggers/index.js";
import type {
  ChangeRequest,
  Item,
  Json,
  Library,
  Model,
  ModelTool,
  ModelToolCall,
  PlayerAction,
  Problem,
  TriggerItem,
} from "../types.js";
import { isRecord, toJson } from "../values.js";
import {
  abortError,
  abilityToModelTool,
  invokeAbility,
  selectInitialAbilities,
  type AbilityEnv,
  type AbilityRegistry,
} from "./ability.js";
import type { TurnBudget, TurnCallCache } from "./budget.js";
import { parseChoices } from "./choices.js";
import { handleLook } from "./look.js";
import { runAgentLoop, type LoopToolResult } from "./loop.js";
import { TOOL_TEXT } from "./prompts.js";

const HOST_MAX_STEPS = 12;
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
  { state: STR, set: {}, add: NUM, push: {}, remove: {}, why: STR },
  ["state", "why"],
);

export const toChangeRequest = (
  raw: Readonly<Record<string, Json>>,
): ChangeRequest => ({
  state: raw.state as string,
  set: raw.set,
  add: typeof raw.add === "number" ? raw.add : undefined,
  push: raw.push,
  remove: raw.remove,
  why: typeof raw.why === "string" ? raw.why : "",
});

const HOST_TOOLS: readonly ModelTool[] = [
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
        id: STR,
        name: STR,
        text: STR,
        secret: { type: "boolean" },
        about: STR,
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

const HAPPENED_TOOL: ModelTool = {
  name: "happened",
  description: TOOL_TEXT.happened,
  input: objSchema({ triggers: STR_LIST }, ["triggers"], true),
};

export interface HostTurnOptions {
  readonly turn: number;
  readonly baseLibrary: Library;
  readonly state: GameState;
  readonly draft: Draft;
  readonly language: string;
  readonly actions: readonly PlayerAction[];
  readonly model: Model;
  readonly random: () => number;
  readonly abilityRegistry: AbilityRegistry;
  readonly budget: TurnBudget;
  readonly callCache: TurnCallCache;
  readonly signal: AbortSignal;
  readonly opening?: { readonly startItem: Item; readonly playerLine?: string };
}

function handleChange(input: Json, draft: Draft): string {
  if (!isRecord(input)) return "Error: change input must be an object.";
  const list = Array.isArray(input.changes)
    ? input.changes
    : typeof input.state === "string"
      ? [input]
      : undefined;
  if (!list?.length) return "Error: change requires a non-empty changes list.";

  return list
    .map((raw) => {
      if (!isRecord(raw) || typeof raw.state !== "string")
        return "Refused: each change needs a state name.";
      const res = draft.change({ kind: "host" }, toChangeRequest(raw));
      if (typeof res === "string") return `Refused ${raw.state}: ${res}`;
      const note = res.note ? ` (${res.note})` : "";
      const key = res.change.key ? `[${res.change.key}]` : "";
      return `Changed ${res.change.state}${key}: ${JSON.stringify(res.change.before)} -> ${JSON.stringify(res.change.after)}${note}`;
    })
    .join("\n");
}

async function handleHappened(
  input: Json,
  ctx: {
    readonly allowed: ReadonlyMap<string, TriggerItem>;
    readonly reported: Set<string>;
    readonly draft: Draft;
    readonly env: AbilityEnv;
    readonly problems: Problem[];
  },
): Promise<string> {
  if (!isRecord(input)) return "Error: happened input must be an object.";
  const list = Array.isArray(input.triggers)
    ? input.triggers
    : typeof input.trigger === "string"
      ? [input.trigger]
      : typeof input.id === "string"
        ? [input.id]
        : undefined;
  if (!list?.length) return "Error: happened requires triggers.";

  const lines: string[] = [];
  for (const entry of list) {
    if (typeof entry !== "string") {
      lines.push("Refused: trigger name must be text.");
      continue;
    }
    const trigger = ctx.allowed.get(entry.trim());
    if (!trigger) {
      lines.push(`Refused: unknown event "${entry}".`);
      continue;
    }
    ctx.reported.add(trigger.ref);
    if (canTriggerFire(trigger, ctx.draft, ctx.env.turn)) {
      await fireTrigger(trigger, ctx.draft, ctx.env, ctx.problems);
      lines.push(`Recorded: ${trigger.ref}.`);
    } else {
      lines.push(`Already active: ${trigger.ref}.`);
    }
  }
  return lines.join("\n");
}

export async function runHostTurn(opts: HostTurnOptions): Promise<{
  readonly story: string;
  readonly choices: readonly string[];
  readonly problems: readonly Problem[];
}> {
  const { draft, baseLibrary, state, abilityRegistry, budget, signal } = opts;
  const watchableSecrets = watchableSentenceTriggers(
    draft.library,
    draft,
    true,
  );
  const allowedSecrets = new Map(watchableSecrets.map((t) => [t.ref, t]));
  const reportedSecrets = new Set<string>();
  const activeAbilities = new Set(
    selectInitialAbilities(baseLibrary, state.recentAbilities),
  );
  const extraProblems: Problem[] = [];
  const env: AbilityEnv = {
    turn: opts.turn,
    model: opts.model,
    random: opts.random,
    budget,
    callCache: opts.callCache,
    signal,
  };

  const getTools = (): readonly ModelTool[] => {
    const abilityTools = [...activeAbilities]
      .map((ref) => {
        const a = baseLibrary.abilities.get(ref);
        const name = abilityRegistry.toolNameOf.get(ref);
        return a && name ? abilityToModelTool(a, name) : undefined;
      })
      .filter((t): t is ModelTool => t !== undefined)
      .sort((a, b) => a.name.localeCompare(b.name));
    return [
      ...HOST_TOOLS,
      ...(allowedSecrets.size > 0 ? [HAPPENED_TOOL] : []),
      ...abilityTools,
    ];
  };

  const runTool = async (call: ModelToolCall): Promise<LoopToolResult> => {
    const clean = toJson(call.input);
    if (!clean.ok) return { text: `Error: ${clean.reason}` };
    switch (call.name) {
      case "look":
        return {
          text: handleLook(clean.value, {
            draft,
            state,
            registry: abilityRegistry,
            activeAbilities,
          }),
        };
      case "change":
        return { text: handleChange(clean.value, draft) };
      case "create": {
        const parsed = parseCreated(clean.value, (ref) =>
          draft.library.items.has(ref),
        );
        if (!parsed.ok) return { text: `Error: ${parsed.reason}` };
        let item = parsed.item;
        if (item.about) {
          const target = draft.library.resolve(item.about);
          if (target.ok) item = { ...item, about: target.ref };
        }
        draft.push({ type: "create", by: { kind: "host" }, item });
        return { text: `Created ${item.type} ${item.ref} (${item.name}).` };
      }
      case "plan":
        if (!isRecord(clean.value) || typeof clean.value.text !== "string")
          return { text: "Error: plan requires text." };
        draft.push({ type: "plan", text: clean.value.text });
        return { text: "Plan updated." };
      case "happened":
        return {
          text: await handleHappened(clean.value, {
            allowed: allowedSecrets,
            reported: reportedSecrets,
            draft,
            env,
            problems: extraProblems,
          }),
        };
      default: {
        const ability = abilityRegistry.byToolName.get(call.name);
        if (!ability) return { text: `Error: unknown tool "${call.name}".` };
        const res = await invokeAbility(
          draft,
          ability,
          { kind: "host" },
          clean.value,
          env,
        );
        return "error" in res
          ? { text: `Error: ${res.error}.`, problem: res.problem }
          : { text: JSON.stringify(res.output) };
      }
    }
  };

  const loopRes = await runAgentLoop({
    model: opts.model,
    initialMessages: buildHostMessages({
      baseLibrary,
      state,
      draft,
      language: opts.language,
      actions: opts.actions,
      opening: opts.opening,
    }),
    getTools,
    maxSteps: HOST_MAX_STEPS,
    budget,
    signal,
    runTool,
  });

  let parsed = parseChoices(loopRes.text);
  if (parsed.story.length === 0) {
    if (signal.aborted) throw abortError(signal.reason);
    if (budget.expired()) throw new Error("Turn time limit reached");
    const retry = await opts.model({
      messages: [
        ...loopRes.messages,
        { role: "user", text: "Please write the story for this turn now." },
      ],
      tools: getTools(),
      toolChoice: "none",
      signal,
    });
    if (signal.aborted) throw abortError(signal.reason);
    parsed =
      retry.toolCalls.length === 0
        ? parseChoices(retry.text)
        : { story: "", choices: [] };
    if (parsed.story.length === 0)
      throw new Error("Host returned an empty story");
  }

  for (const t of watchableSecrets) {
    if (
      !reportedSecrets.has(t.ref) &&
      !t.once &&
      !draft.triggerStatus(t.ref).armed
    ) {
      draft.push({ type: "trigger", trigger: t.ref, status: "reset" });
    }
  }

  return {
    story: parsed.story,
    choices: parsed.choices,
    problems: [...loopRes.problems, ...extraProblems, ...draft.problems],
  };
}
