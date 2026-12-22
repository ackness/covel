/** Host agent turn: kernel tools, dynamic abilities, empty-story retry, <choices>. */
import {
  buildHostMessages,
  watchableSentenceTriggers,
} from "../context/index.js";
import type { CoreDeps } from "../deps.js";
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

export const CHANGE_ITEM_SCHEMA: Readonly<Record<string, Json>> = {
  type: "object",
  properties: {
    state: { type: "string" },
    set: {},
    add: { type: "number" },
    push: {},
    remove: {},
    why: { type: "string" },
  },
  required: ["state", "why"],
};

export function toChangeRequest(
  raw: Readonly<Record<string, Json>>,
): ChangeRequest {
  return {
    state: raw.state as string,
    set: raw.set,
    add: typeof raw.add === "number" ? raw.add : undefined,
    push: raw.push,
    remove: raw.remove,
    why: typeof raw.why === "string" ? raw.why : "",
  };
}

export interface HostTurnOptions {
  readonly turn: number;
  readonly library: Library;
  readonly state: GameState;
  readonly draft: Draft;
  readonly language: string;
  readonly actions: readonly PlayerAction[];
  readonly model: Model;
  readonly random: () => number;
  readonly deps: CoreDeps;
  readonly abilityRegistry: AbilityRegistry;
  readonly budget: TurnBudget;
  readonly callCache: TurnCallCache;
  readonly signal: AbortSignal;
  readonly opening?: { readonly startItem: Item; readonly playerLine?: string };
}

export interface HostTurnResult {
  readonly story: string;
  readonly choices: readonly string[];
  readonly problems: readonly Problem[];
}

const HOST_TOOLS: readonly ModelTool[] = [
  {
    name: "look",
    description: TOOL_TEXT.look,
    input: {
      type: "object",
      properties: { ref: { type: "string" }, query: { type: "string" } },
      additionalProperties: false,
    },
  },
  {
    name: "change",
    description: TOOL_TEXT.change,
    input: {
      type: "object",
      properties: { changes: { type: "array", items: CHANGE_ITEM_SCHEMA } },
      required: ["changes"],
    },
  },
  {
    name: "create",
    description: TOOL_TEXT.create,
    input: {
      type: "object",
      properties: {
        type: { type: "string", enum: ["note", "character", "state"] },
        id: { type: "string" },
        name: { type: "string" },
        text: { type: "string" },
        secret: { type: "boolean" },
        about: { type: "string" },
        keys: { type: "array", items: { type: "string" } },
        value: {},
        kind: {
          type: "string",
          enum: ["number", "text", "flag", "list", "record"],
        },
        min: { type: "number" },
        max: { type: "number" },
        options: { type: "array", items: { type: "string" } },
        each: { type: "string", enum: ["character"] },
        rule: { type: "string" },
      },
      required: ["type", "name"],
    },
  },
  {
    name: "plan",
    description: TOOL_TEXT.plan,
    input: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
      additionalProperties: false,
    },
  },
];

const HAPPENED_TOOL: ModelTool = {
  name: "happened",
  description: TOOL_TEXT.happened,
  input: {
    type: "object",
    properties: { triggers: { type: "array", items: { type: "string" } } },
    required: ["triggers"],
    additionalProperties: false,
  },
};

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

export async function runHostTurn(
  options: HostTurnOptions,
): Promise<HostTurnResult> {
  const {
    turn,
    library,
    state,
    draft,
    language,
    actions,
    model,
    random,
    deps,
    abilityRegistry,
    budget,
    callCache,
    signal,
    opening,
  } = options;

  const watchableSecrets = watchableSentenceTriggers(draft, true);
  const allowedSecrets = new Map(watchableSecrets.map((t) => [t.ref, t]));
  const reportedSecrets = new Set<string>();
  const activeAbilities = new Set(
    selectInitialAbilities(library, state.recentAbilities),
  );
  const extraProblems: Problem[] = [];
  const env: AbilityEnv = {
    turn,
    model,
    random,
    deps,
    budget,
    callCache,
    signal,
  };

  const getTools = (): readonly ModelTool[] => {
    const abilityTools = [...activeAbilities]
      .map((ref) => {
        const a = library.abilities.get(ref);
        const name = abilityRegistry.toolNameOf.get(ref);
        return a && name
          ? abilityToModelTool(a, name, deps.fieldsToJsonSchema)
          : undefined;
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
            deps,
            registry: abilityRegistry,
            activeAbilities,
          }),
        };
      case "change":
        return { text: handleChange(clean.value, draft) };
      case "create": {
        const parsed = deps.parseCreated(clean.value, (ref) =>
          draft.hasItem(ref),
        );
        if (!parsed.ok) return { text: `Error: ${parsed.reason}` };
        draft.push({ type: "create", by: { kind: "host" }, item: parsed.item });
        return {
          text: `Created ${parsed.item.type} ${parsed.item.ref} (${parsed.item.name}).`,
        };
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
    model,
    initialMessages: buildHostMessages({
      library,
      state,
      draft,
      language,
      actions,
      createSearch: deps.createSearch,
      opening,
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
    const retry = await model({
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
