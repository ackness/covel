/**
 * Host agent turn execution: wires kernel tools (look, change, create, plan,
 * conditional happened) and dynamic abilities, runs the shared loop, retries
 * once on an empty story, and parses <choices>.
 */
import {
  buildHostMessages,
  formatSpecSummary,
  formatValue,
  getWatchableSecretTriggers,
  neutralizeTags,
  truncateText,
  wrapPackageBlock,
} from "../context/index.js";
import type { CoreDeps, SearchDoc } from "../deps.js";
import {
  resolveItem,
  type Draft,
  type GameState,
} from "../state/index.js";
import { canTriggerFire, fireTrigger } from "../triggers/index.js";
import type {
  Ability,
  CharacterItem,
  ChangeRequest,
  Item,
  Json,
  Library,
  Model,
  ModelMessage,
  ModelTool,
  ModelToolCall,
  PlayerAction,
  Problem,
  StateItem,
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
import { runAgentLoop, type LoopToolResult } from "./loop.js";
import { TOOL_TEXT } from "./prompts.js";

const HOST_MAX_STEPS = 12;
const LOOK_QUERY_LIMIT = 8;
const LOOK_CHAR_BUDGET = 6_000;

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
  readonly opening?: {
    readonly startItem: Item;
    readonly playerLine?: string;
  };
}

export interface HostTurnResult {
  readonly story: string;
  readonly choices: readonly string[];
  readonly problems: readonly Problem[];
}

const LOOK_TOOL: ModelTool = {
  name: "look",
  description: TOOL_TEXT.look,
  input: {
    type: "object",
    properties: {
      ref: { type: "string" },
      query: { type: "string" },
    },
    additionalProperties: false,
  },
};

const CHANGE_TOOL: ModelTool = {
  name: "change",
  description: TOOL_TEXT.change,
  input: {
    type: "object",
    properties: {
      changes: {
        type: "array",
        items: {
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
        },
      },
    },
    required: ["changes"],
  },
};

const CREATE_TOOL: ModelTool = {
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
};

const PLAN_TOOL: ModelTool = {
  name: "plan",
  description: TOOL_TEXT.plan,
  input: {
    type: "object",
    properties: { text: { type: "string" } },
    required: ["text"],
    additionalProperties: false,
  },
};

const HAPPENED_TOOL: ModelTool = {
  name: "happened",
  description: TOOL_TEXT.happened,
  input: {
    type: "object",
    properties: {
      triggers: { type: "array", items: { type: "string" } },
    },
    required: ["triggers"],
    additionalProperties: false,
  },
};

function formatStateValuesForLook(state: StateItem, draft: Draft): string {
  const lines = [
    `Spec: ${formatSpecSummary(state.spec)}${state.each ? ` | each ${state.each}` : ""}${state.byCode ? " | by code only" : ""}`,
  ];
  if (state.rule) lines.push(`Rule: ${neutralizeTags(state.rule)}`);
  if (state.each === "character") {
    const chars = draft
      .allItems()
      .filter((i): i is CharacterItem => i.type === "character");
    const vals = chars.map(
      (c) =>
        `${neutralizeTags(c.name)} (${c.ref}): ${formatValue(draft.getWhole(state, c.ref))}`,
    );
    lines.push(
      `Values: ${vals.length > 0 ? vals.join(", ") : `default ${formatValue(state.initial)}`}`,
    );
  } else {
    lines.push(`Value: ${formatValue(draft.getWhole(state))}`);
  }
  return lines.join("\n");
}

function formatFullItem(item: Item, draft: Draft): string {
  const parts = [
    `${item.ref} (${neutralizeTags(item.name)}) [${item.type === "other" ? item.typeName : item.type}]${item.secret ? " [secret]" : ""}`,
  ];
  if (item.type === "playbook" && item.summary)
    parts.push(`Summary: ${neutralizeTags(item.summary)}`);
  if (item.type === "state") parts.push(formatStateValuesForLook(item, draft));
  if (item.text) parts.push(neutralizeTags(item.text));
  if (Object.keys(item.data).length > 0)
    parts.push(`Data: ${formatValue(item.data)}`);
  return wrapPackageBlock(item.package, parts.join("\n"));
}

function findAbilityByName(
  library: Library,
  registry: AbilityRegistry,
  raw: string,
): Ability | undefined {
  const trimmed = raw.trim();
  const byTool = registry.byToolName.get(trimmed);
  if (byTool) return byTool;
  const direct = library.abilities.get(trimmed);
  if (direct) return direct;
  const matches = [...library.abilities.values()].filter(
    (a) => a.name === trimmed,
  );
  return matches.length === 1 ? matches[0] : undefined;
}

function handleLook(
  input: Json,
  draft: Draft,
  state: GameState,
  deps: CoreDeps,
  registry: AbilityRegistry,
  activeAbilityRefs: Set<string>,
): string {
  if (!isRecord(input)) return "Error: look input must be an object.";
  const ref = typeof input.ref === "string" ? input.ref.trim() : "";
  const query = typeof input.query === "string" ? input.query.trim() : "";

  if (ref) {
    const ability = findAbilityByName(draft.library, registry, ref);
    if (ability) {
      activeAbilityRefs.add(ability.ref);
      const toolName = registry.toolNameOf.get(ability.ref) ?? ability.name;
      return truncateText(
        wrapPackageBlock(
          ability.package,
          [
            `Ability: ${ability.ref} (tool: ${toolName})`,
            `Description: ${neutralizeTags(ability.description)}`,
            `Input: ${formatValue(deps.fieldsToJsonSchema(ability.input))}`,
          ].join("\n"),
        ),
        LOOK_CHAR_BUDGET,
      );
    }

    const res = resolveItem(draft.library, draft.created, ref, {
      lenient: true,
    });
    if (!res.ok) {
      if (res.reason === "ambiguous")
        return `Ambiguous ref "${ref}". Use one of: ${res.candidates.join(", ")}`;
      const hint =
        res.candidates.length > 0
          ? ` Did you mean: ${res.candidates.join(", ")}?`
          : "";
      return `Not found: "${ref}".${hint}`;
    }

    const item = draft.getItem(res.ref)!;
    const blocks = [formatFullItem(item, draft)];

    // Include every about item (including any states attached to this item).
    const aboutItems = draft.about(item.ref);
    if (aboutItems.length > 0) {
      blocks.push(
        "About:\n" + aboutItems.map((a) => formatFullItem(a, draft)).join("\n"),
      );
    }

    // For a character, show its current values of every each: character state.
    if (item.type === "character") {
      const charStates = draft
        .allItems()
        .filter(
          (i): i is StateItem => i.type === "state" && i.each === "character",
        );
      if (charStates.length > 0) {
        const lines = charStates.map(
          (st) =>
            `- ${st.ref} (${neutralizeTags(st.name)})${st.secret ? " [secret]" : ""}: ${formatValue(draft.getWhole(st, item.ref))}`,
        );
        blocks.push(`Character states:\n${lines.join("\n")}`);
      }
    }

    return truncateText(blocks.join("\n\n"), LOOK_CHAR_BUDGET);
  }

  if (query) {
    const docs: SearchDoc[] = [];
    const meta = new Map<
      string,
      { type: string; secret: boolean; excerpt: string; isAbility?: boolean }
    >();

    for (const item of draft.allItems()) {
      const text = [
        item.text,
        item.type === "state" && item.rule ? item.rule : "",
        item.type === "playbook" ? item.summary : "",
      ]
        .filter(Boolean)
        .join(" ");
      docs.push({ ref: item.ref, title: item.name, text, keys: item.keys });
      meta.set(item.ref, {
        type: item.type === "other" ? item.typeName : item.type,
        secret: item.secret,
        excerpt: text || item.name,
      });
    }

    for (const ability of draft.library.abilities.values()) {
      const key = `ability:${ability.ref}`;
      docs.push({
        ref: key,
        title: ability.name,
        text: ability.description,
      });
      meta.set(key, {
        type: "ability",
        secret: false,
        excerpt: ability.description,
        isAbility: true,
      });
    }

    for (const story of state.stories) {
      const key = `turn#${story.turn}`;
      const summary = state.summaries.get(story.turn) ?? "";
      docs.push({
        ref: key,
        title: `Turn ${story.turn}`,
        text: summary ? `${summary}\n${story.text}` : story.text,
      });
      meta.set(key, {
        type: "story",
        secret: false,
        excerpt: summary || story.text,
      });
    }

    const hits = deps.createSearch(docs)(query, LOOK_QUERY_LIMIT);
    if (hits.length === 0) return `No matches for "${query}".`;

    const lines = hits.map((hit) => {
      const info = meta.get(hit.ref)!;
      const displayRef = info.isAbility ? hit.ref.slice("ability:".length) : hit.ref;
      if (info.isAbility) activeAbilityRefs.add(displayRef);
      const snippet = truncateText(
        neutralizeTags(info.excerpt).replace(/\s+/g, " "),
        160,
        "...",
      );
      return `- ${displayRef} [${info.type}]${info.secret ? " [secret]" : ""}: ${snippet}`;
    });
    return truncateText(lines.join("\n"), LOOK_CHAR_BUDGET);
  }

  return "Error: look requires either ref or query.";
}

function handleChange(input: Json, draft: Draft): string {
  if (!isRecord(input)) return "Error: change input must be an object.";
  const rawList = Array.isArray(input.changes)
    ? input.changes
    : typeof input.state === "string"
      ? [input]
      : undefined;
  if (!rawList || rawList.length === 0)
    return "Error: change requires a non-empty changes list.";

  const lines: string[] = [];
  for (const raw of rawList) {
    if (!isRecord(raw) || typeof raw.state !== "string") {
      lines.push("Refused: each change needs a state name.");
      continue;
    }
    const req: ChangeRequest = {
      state: raw.state,
      ...(raw.set !== undefined ? { set: raw.set } : {}),
      ...(typeof raw.add === "number" ? { add: raw.add } : {}),
      ...(raw.push !== undefined ? { push: raw.push } : {}),
      ...(raw.remove !== undefined ? { remove: raw.remove } : {}),
      why: typeof raw.why === "string" ? raw.why : "",
    };
    const res = draft.change({ kind: "host" }, req);
    if (!res.ok) {
      lines.push(`Refused ${raw.state}: ${res.reason}`);
    } else {
      const note = res.note ? ` (${res.note})` : "";
      lines.push(
        `Changed ${res.change.state}${res.change.key ? `[${res.change.key}]` : ""}: ${JSON.stringify(res.change.before)} -> ${JSON.stringify(res.change.after)}${note}`,
      );
    }
  }
  return lines.join("\n");
}

function handleCreate(input: Json, draft: Draft, deps: CoreDeps): string {
  const parsed = deps.parseCreated(input, (ref) => draft.hasItem(ref));
  if (!parsed.ok) return `Error: ${parsed.reason}`;
  draft.create({ kind: "host" }, parsed.item);
  return `Created ${parsed.item.type} ${parsed.item.ref} (${parsed.item.name}).`;
}

async function handleHappened(
  input: Json,
  allowedSecrets: ReadonlyMap<string, TriggerItem>,
  reportedSecrets: Set<string>,
  draft: Draft,
  turn: number,
  env: AbilityEnv,
  problems: Problem[],
): Promise<string> {
  if (!isRecord(input)) return "Error: happened input must be an object.";
  const rawList = Array.isArray(input.triggers)
    ? input.triggers
    : typeof input.trigger === "string"
      ? [input.trigger]
      : typeof input.id === "string"
        ? [input.id]
        : undefined;
  if (!rawList || rawList.length === 0)
    return "Error: happened requires triggers.";

  const lines: string[] = [];
  for (const entry of rawList) {
    if (typeof entry !== "string") {
      lines.push("Refused: trigger name must be text.");
      continue;
    }
    const trigger = allowedSecrets.get(entry.trim());
    if (!trigger) {
      lines.push(`Refused: unknown event "${entry}".`);
      continue;
    }
    reportedSecrets.add(trigger.ref);
    if (canTriggerFire(trigger, draft, turn)) {
      await fireTrigger(trigger, draft, turn, env, problems);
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

  const watchableSecrets = getWatchableSecretTriggers(draft);
  const allowedSecrets = new Map(watchableSecrets.map((t) => [t.ref, t]));
  const reportedSecrets = new Set<string>();
  const activeAbilityRefs = new Set<string>(
    selectInitialAbilities(library, state.recentAbilities),
  );
  const extraProblems: Problem[] = [];

  const abilityEnv: AbilityEnv = {
    turn,
    model,
    random,
    deps,
    budget,
    callCache,
    signal,
  };

  const getTools = (): readonly ModelTool[] => {
    const tools: ModelTool[] = [LOOK_TOOL, CHANGE_TOOL, CREATE_TOOL, PLAN_TOOL];
    if (allowedSecrets.size > 0) tools.push(HAPPENED_TOOL);
    const abilityTools: ModelTool[] = [];
    for (const ref of activeAbilityRefs) {
      const ability = library.abilities.get(ref);
      const toolName = abilityRegistry.toolNameOf.get(ref);
      if (ability && toolName) {
        abilityTools.push(
          abilityToModelTool(ability, toolName, deps.fieldsToJsonSchema),
        );
      }
    }
    abilityTools.sort((a, b) => a.name.localeCompare(b.name));
    return [...tools, ...abilityTools];
  };

  const initialMessages = buildHostMessages({
    library,
    state,
    draft,
    language,
    actions,
    createSearch: deps.createSearch,
    ...(opening ? { opening } : {}),
  });

  const runTool = async (call: ModelToolCall): Promise<LoopToolResult> => {
    const clean = toJson(call.input);
    if (!clean.ok) return { text: `Error: ${clean.reason}` };

    switch (call.name) {
      case "look":
        return {
          text: handleLook(
            clean.value,
            draft,
            state,
            deps,
            abilityRegistry,
            activeAbilityRefs,
          ),
        };
      case "change":
        return { text: handleChange(clean.value, draft) };
      case "create":
        return { text: handleCreate(clean.value, draft, deps) };
      case "plan":
        if (!isRecord(clean.value) || typeof clean.value.text !== "string")
          return { text: "Error: plan requires text." };
        draft.setPlan(clean.value.text);
        return { text: "Plan updated." };
      case "happened":
        return {
          text: await handleHappened(
            clean.value,
            allowedSecrets,
            reportedSecrets,
            draft,
            turn,
            abilityEnv,
            extraProblems,
          ),
        };
      default: {
        const ability = abilityRegistry.byToolName.get(call.name);
        if (!ability) return { text: `Error: unknown tool "${call.name}".` };
        // Budget was already spent by runAgentLoop for this tool call.
        const res = await invokeAbility(
          ability,
          { kind: "host" },
          clean.value,
          draft,
          abilityEnv,
          { spendBudget: false },
        );
        if (!res.ok) {
          return {
            text: `Error: ${res.message}.`,
            ...(res.problem ? { problem: res.problem } : {}),
          };
        }
        return { text: JSON.stringify(res.output) };
      }
    }
  };

  const loopRes = await runAgentLoop({
    model,
    initialMessages,
    getTools,
    maxSteps: HOST_MAX_STEPS,
    budget,
    signal,
    runTool,
  });

  let parsed = parseChoices(loopRes.text);

  // Empty story: ask once more; if still empty, fail the turn so nothing is stored.
  if (parsed.story.length === 0) {
    if (signal.aborted) throw abortError(signal.reason);
    if (budget.expired()) throw new Error("Turn time limit reached");
    const retryMessages: ModelMessage[] = [
      ...loopRes.messages,
      { role: "user", text: "Please write the story for this turn now." },
    ];
    const retryReply = await model({
      messages: retryMessages,
      tools: getTools(),
      toolChoice: "none",
      signal,
    });
    if (signal.aborted) throw abortError(signal.reason);
    parsed =
      retryReply.toolCalls.length === 0
        ? parseChoices(retryReply.text)
        : { story: "", choices: [] };
    if (parsed.story.length === 0) {
      throw new Error("Host returned an empty story");
    }
  }

  // Reset any non-once secret sentence triggers that did not happen this turn.
  for (const trigger of watchableSecrets) {
    if (reportedSecrets.has(trigger.ref) || trigger.once) continue;
    if (!draft.triggerStatus(trigger.ref).armed) {
      draft.recordTrigger(trigger.ref, "reset", turn);
    }
  }

  return {
    story: parsed.story,
    choices: parsed.choices,
    problems: [...loopRes.problems, ...extraProblems, ...draft.problems],
  };
}
