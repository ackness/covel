/** Host agent turn: kernel tools, dynamic abilities, empty-story retry, <choices>. */
import { buildHostMessages } from "../context/index.js";
import { parseCreated } from "../items/index.js";
import { cmpRef, type Draft, type GameState } from "../state/index.js";
import { canTriggerFire, fireTrigger } from "../triggers/index.js";
import type {
  Item,
  Json,
  Library,
  Model,
  ModelTool,
  ModelToolCall,
  PlayerAction,
  TriggerItem,
} from "../types.js";
import { isRecord, toJson } from "../values.js";
import {
  abilityToModelTool,
  selectInitialAbilities,
  type AbilityRegistry,
} from "./abilities.js";
import { invokeAbility, type AbilityEnv } from "./ability.js";
import {
  abortError,
  callModel,
  type CallBudget,
  type TurnCallCache,
} from "./budget.js";
import { parseChoices } from "./choices.js";
import { handleLook } from "./look.js";
import { runAgentLoop } from "./loop.js";
import {
  HAPPENED_TOOL,
  HOST_TOOLS,
  matchAllowedTrigger,
  withCharacter,
  withoutId,
} from "./schemas.js";

const HOST_MAX_STEPS = 12;

export interface HostTurnOptions {
  readonly baseLibrary: Library;
  readonly state: GameState;
  readonly draft: Draft;
  readonly language: string;
  readonly actions: readonly PlayerAction[];
  readonly model: Model;
  readonly random: () => number;
  readonly abilityRegistry: AbilityRegistry;
  readonly budget: CallBudget;
  readonly callCache: TurnCallCache;
  readonly signal: AbortSignal;
  readonly codeMs: number;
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
    .map((entry) => {
      if (!isRecord(entry) || typeof entry.state !== "string")
        return "Refused: each change needs a state name.";
      const raw = withCharacter(entry, draft.library);
      const res = draft.change({ kind: "host" }, raw);
      if (typeof res === "string") return `Refused ${raw.state}: ${res}`;
      const note = res.note ? ` (${res.note})` : "";
      const key = res.change.key ? `[${res.change.key}]` : "";
      return `Changed ${res.change.state}${key}: ${JSON.stringify(res.change.before)} -> ${JSON.stringify(res.change.after)}${note}`;
    })
    .join("\n");
}

async function handleHappened(
  input: Json,
  allowed: ReadonlyMap<string, TriggerItem>,
  reported: Set<string>,
  draft: Draft,
  env: AbilityEnv,
): Promise<string> {
  if (
    !isRecord(input) ||
    !Array.isArray(input.triggers) ||
    input.triggers.length === 0
  )
    return "Error: happened requires a non-empty triggers list.";

  const lines: string[] = [];
  const matched = new Map<string, TriggerItem>();
  for (const entry of input.triggers) {
    if (typeof entry !== "string") {
      lines.push("Refused: trigger name must be text.");
      continue;
    }
    const trigger = matchAllowedTrigger(entry, allowed);
    if (!trigger) {
      lines.push(`Refused: unknown event "${entry}".`);
      continue;
    }
    matched.set(trigger.ref, trigger);
  }
  for (const trigger of [...matched.values()].sort((a, b) =>
    cmpRef(a.ref, b.ref),
  )) {
    reported.add(trigger.ref);
    if (canTriggerFire(trigger, draft)) {
      await fireTrigger(trigger, draft, env);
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
}> {
  const { draft, baseLibrary, state, abilityRegistry, budget, signal } = opts;
  const { messages: initialMessages, watchedSecrets } = buildHostMessages({
    baseLibrary,
    state,
    draft,
    language: opts.language,
    actions: opts.actions,
    opening: opts.opening,
  });
  const allowedSecrets = new Map(watchedSecrets.map((t) => [t.ref, t]));
  const reportedSecrets = new Set<string>();
  const activeAbilities = new Set(
    selectInitialAbilities(baseLibrary, state.recentAbilities),
  );
  const env: AbilityEnv = {
    model: opts.model,
    random: opts.random,
    budget,
    callCache: opts.callCache,
    signal,
    codeMs: opts.codeMs,
  };

  const getTools = (): readonly ModelTool[] => {
    const abilityTools = [...activeAbilities]
      .map((ref) => {
        const a = baseLibrary.abilities.get(ref);
        const name = abilityRegistry.toolNameOf.get(ref);
        return a && name ? abilityToModelTool(a, name) : undefined;
      })
      .filter((t): t is ModelTool => t !== undefined)
      .sort((a, b) => cmpRef(a.name, b.name));
    return [
      ...HOST_TOOLS,
      ...(allowedSecrets.size > 0 ? [HAPPENED_TOOL] : []),
      ...abilityTools,
    ];
  };

  const runTool = async (call: ModelToolCall): Promise<string> => {
    const clean = toJson(call.input);
    if (!clean.ok) return `Error: ${clean.reason}`;
    switch (call.name) {
      case "look":
        return handleLook(clean.value, {
          draft,
          state,
          registry: abilityRegistry,
          activeAbilities,
        });
      case "change":
        return handleChange(clean.value, draft);
      case "create": {
        const parsed = parseCreated(
          isRecord(clean.value) ? withoutId(clean.value) : clean.value,
          (ref) => draft.library.items.has(ref),
        );
        if (!parsed.ok) return `Error: ${parsed.reason}`;
        let item = parsed.item;
        if (item.about) {
          const target = draft.library.resolve(item.about);
          if (target.ok) item = { ...item, about: target.ref };
        }
        draft.push({ type: "create", by: { kind: "host" }, item });
        return `Created ${item.type} ${item.ref} (${item.name}).`;
      }
      case "plan":
        if (!isRecord(clean.value) || typeof clean.value.text !== "string")
          return "Error: plan requires text.";
        draft.push({ type: "plan", text: clean.value.text });
        return "Plan updated.";
      case "happened":
        return handleHappened(
          clean.value,
          allowedSecrets,
          reportedSecrets,
          draft,
          env,
        );
      default: {
        const ability = abilityRegistry.byToolName.get(call.name);
        if (!ability) return `Error: unknown tool "${call.name}".`;
        const res = await invokeAbility(
          draft,
          ability,
          { kind: "host" },
          clean.value,
          env,
        );
        return "error" in res
          ? `Error: ${res.error}.`
          : JSON.stringify(res.output);
      }
    }
  };

  const loopRes = await runAgentLoop({
    model: opts.model,
    initialMessages,
    getTools,
    maxSteps: HOST_MAX_STEPS,
    budget,
    signal,
    runTool,
    report: (p) => draft.problems.push(p),
  });

  let parsed = parseChoices(loopRes.text);
  if (parsed.story.length === 0) {
    if (signal.aborted) throw abortError(signal.reason);
    const retry = await callModel(opts.model, {
      messages: [
        ...loopRes.messages,
        { role: "user", text: "Please write the story for this turn now." },
      ],
      tools: getTools(),
      toolChoice: "none",
      signal,
    });
    if (signal.aborted) throw abortError(signal.reason);
    parsed = parseChoices(retry.text);
    if (parsed.story.length === 0)
      throw new Error("Host returned an empty story");
  }

  for (const t of watchedSecrets) {
    if (
      !reportedSecrets.has(t.ref) &&
      !t.once &&
      !draft.triggerStatus(t.ref).armed
    ) {
      draft.push({ type: "trigger", trigger: t.ref, status: "reset" });
    }
  }

  return { story: parsed.story, choices: parsed.choices };
}
