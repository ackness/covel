/** Host agent turn: kernel tools, dynamic abilities, empty-story retry, <choices>. */
import { buildHostMessages } from "../context/index.js";
import { parseCreated, resolveHolder, resolvePlace } from "../items/index.js";
import {
  cmpRef,
  formatUnresolved,
  type Draft,
  type GameState,
} from "../state/index.js";
import { canTriggerFire, fireTrigger } from "../triggers/index.js";
import {
  NONE,
  type Item,
  type Json,
  type Library,
  type Model,
  type ModelTool,
  type ModelToolCall,
  type PlayerAction,
  type TriggerItem,
} from "../types.js";
import { isRecord, MAX_THING_COUNT, toJson } from "../values.js";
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
  GIVE_TOOL,
  HAPPENED_TOOL,
  HOST_TOOLS,
  matchAllowedTrigger,
  MOVE_TOOL,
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

function handleGive(input: Json, draft: Draft): string {
  if (!isRecord(input)) return "Error: give input must be an object.";
  const request =
    (!Object.hasOwn(input, "gives") || input.gives === undefined) &&
    typeof input.thing === "string"
      ? { gives: [input], why: input.why }
      : input;
  const res = draft.give({ kind: "host" }, request);
  if (typeof res === "string") return `Refused: ${res}`;
  if (res.note) return `No change (${res.note}).`;
  return `Gave: ${res.gives.map((g) => `${g.thing} x${g.count} (${g.from} -> ${g.to})`).join(", ")}.`;
}

function handleMove(input: Json, draft: Draft): string {
  const res = draft.move({ kind: "host" }, input);
  if (typeof res === "string") return `Refused: ${res}`;
  const dest = res.to === NONE ? "unknown" : res.to;
  return res.note
    ? `No change: ${res.who} is already at ${dest}.`
    : `Moved ${res.who} to ${dest}.`;
}

function handleCreate(input: Json, draft: Draft): string {
  if (!isRecord(input)) return "Error: created item must be an object.";
  const raw = withoutId(input);
  if (Object.hasOwn(raw, "stock") && raw.stock !== undefined)
    return 'Error: use "at" and "count" instead of "stock" when creating a thing.';
  const type = typeof raw.type === "string" ? raw.type.trim() : undefined;
  let payload: Record<string, Json> = {
    ...raw,
    ...(type !== undefined ? { type } : {}),
  };

  if (type === "thing") {
    if (typeof raw.at !== "string" || !raw.at.trim())
      return 'Error: creating a thing requires "at" (who holds it or which place it is in).';
    const holder = resolveHolder(draft.library, raw.at, {
      players: draft.state.players,
    });
    if (!holder.ok) return `Error: ${formatUnresolved(holder)}.`;
    const count = raw.count === undefined ? 1 : raw.count;
    if (
      typeof count !== "number" ||
      !Number.isInteger(count) ||
      count < 1 ||
      count > MAX_THING_COUNT
    )
      return `Error: "count" must be a whole number between 1 and ${MAX_THING_COUNT}.`;
    delete payload.at;
    delete payload.count;
    payload = { ...payload, stock: Object.fromEntries([[holder.ref, count]]) };
  } else if (type === "character" && raw.at !== undefined) {
    if (typeof raw.at !== "string" || !raw.at.trim())
      return 'Error: "at" must be a place name or ref.';
    const place = resolvePlace(draft.library, raw.at, { allowNone: true });
    if (!place.ok) return `Error: ${formatUnresolved(place)}.`;
    if (place.ref === NONE) delete payload.at;
    else payload.at = place.ref;
  }

  const parsed = parseCreated(payload, (ref) => draft.library.items.has(ref));
  if (!parsed.ok) return `Error: ${parsed.reason}`;
  let item = parsed.item;
  if (item.about) {
    const target = draft.library.resolve(item.about);
    if (target.ok) item = { ...item, about: target.ref };
  }
  draft.push({ type: "create", by: { kind: "host" }, item });
  if (item.type === "thing") {
    const [[holder, count] = []] = Object.entries(item.stock);
    if (holder && count !== undefined)
      return `Created thing ${item.ref} (${item.name}), ${count} at ${holder}.`;
  }
  return `Created ${item.type} ${item.ref} (${item.name}).`;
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
    const items = [...draft.library.items.values()];
    const hasThings = items.some((i) => i.type === "thing");
    const hasPlaces = items.some((i) => i.type === "place");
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
      ...(hasThings ? [GIVE_TOOL] : []),
      ...(hasPlaces ? [MOVE_TOOL] : []),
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
      case "give":
        return handleGive(clean.value, draft);
      case "move":
        return handleMove(clean.value, draft);
      case "create":
        return handleCreate(clean.value, draft);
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
