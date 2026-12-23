/**
 * Agent runtime runner (`runAgentRuntime`) and materials builder: forked draft,
 * host-model 6-step loop via `runAgentLoop`, whole-entry 8,000-char packing,
 * secret-copy refusal, wall-clock timeout, and shared `change`/`create`/tool execution.
 */
import {
  fitStoryBlock,
  formatActionForContext,
  formatValue,
  neutralizeTags,
  oneLine,
  truncateText,
} from "../context/index.js";
import {
  cmpRef,
  errorMessage,
  presentItemForCode,
  runtimeCanSeeItem,
  runtimeSeesSecretOrPublic,
  type Draft,
} from "../state/index.js";
import { runConditionTriggers } from "../triggers/index.js";
import {
  READ_KINDS,
  type Actor,
  type AfterEvent,
  type Item,
  type Json,
  type Library,
  type LogEvent,
  type Model,
  type ModelTool,
  type ModelToolCall,
  type PlayerAction,
  type Runtime,
  type RuntimeStory,
} from "../types.js";
import { allMisfits, isRecord, toJson } from "../values.js";
import {
  abortError,
  AGENT_MAX_STEPS,
  createCallBudget,
  DEFAULT_LIMITS,
} from "./budget.js";
import { runAgentLoop } from "./loop.js";
import { agentRuntimeRules } from "./prompts.js";
import { createFromRuntime } from "./runtime-create.js";
import {
  buildRuntimeToolRegistry,
  emitReturnMessages,
  readRuntimeStory,
  runtimeToModelTool,
  type RuntimeCallOutcome,
  type RuntimeEnv,
  type RuntimeOutcome,
  type RuntimePayload,
} from "./runtimes.js";
import {
  applyChangeTool,
  buildAgentAnswerTool,
  buildAgentChangeTool,
  buildAgentCreateTool,
} from "./schemas.js";
import { findCopiedSecret } from "./secret-copy.js";

export const AGENT_CATEGORY_BUDGET = 8_000;
const AGENT_KERNEL_TOOLS = new Set(["change", "create", "answer"]);
const omitMore = (n: number) => `... (${n} more omitted)`;

/**
 * Lazily packs whole lines up to `maxChars` without ever emitting a partial line.
 * Stops calling `render` as soon as the next entry does not fit.
 */
function packWholeLines<T>(
  items: readonly T[],
  render: (item: T, index: number) => string,
  maxChars: number,
): { readonly text: string; readonly count: number } {
  const kept: string[] = [];
  let used = 0;
  for (let i = 0; i < items.length; i++) {
    const line = render(items[i]!, i);
    const extra = line.length + (kept.length > 0 ? 1 : 0);
    const remaining = items.length - (i + 1);
    const reserve = remaining > 0 ? 1 + omitMore(remaining).length : 0;
    if (used + extra + reserve > maxChars) break;
    kept.push(line);
    used += extra;
  }
  const omitted = items.length - kept.length;
  if (omitted === 0) return { text: kept.join("\n"), count: kept.length };
  const note = omitMore(omitted);
  return {
    text: kept.length === 0 ? note : [...kept, note].join("\n"),
    count: kept.length,
  };
}

/**
 * Formats one `after` step event for `# Events`. An individually oversized event
 * shrinks to item ref/name and step so it never blocks later events.
 */
function formatAfterEvent(
  event: AfterEvent,
  stepRef: string | undefined,
  maxChars: number,
  library: Library,
): string {
  const full = formatValue(event as unknown as Json);
  if (full.length <= maxChars) return full;
  const trig = stepRef ? library.triggers.get(stepRef) : undefined;
  return formatValue({
    item: {
      ref: event.item.ref,
      name: event.item.name.slice(0, 200),
    },
    ...(stepRef ? { step: stepRef } : {}),
    ...(trig?.event ? { event: trig.event } : {}),
    left: event.left,
  });
}

function formatStorySection(
  story: RuntimeStory,
  sees: (item: Item) => boolean,
  library: Library,
): string {
  const wordsPart = (title: string, actions: readonly PlayerAction[]) => {
    const lines = actions
      .map((a) => ({ a, raw: formatActionForContext(a, library).trim() }))
      .filter((x) => x.raw.length > 0)
      .map(({ a, raw }) => {
        const ch = a.character ? library.items.get(a.character) : undefined;
        const text = neutralizeTags(raw);
        return ch && sees(ch)
          ? `- ${oneLine(ch.name)} (${ch.ref}): ${text}`
          : `- ${text}`;
      });
    return lines.length
      ? [
          `## ${title}\n${truncateText(lines.join("\n"), 2_000, "... (truncated)")}`,
        ]
      : [];
  };
  const parts = [
    ...wordsPart("Players' words right now (not told yet)", story.now),
    ...wordsPart(`Players' words in turn ${story.turn}`, story.actions),
  ];
  const earlier = [...story.earlier]
    .reverse()
    .map((e) => `- Turn ${e.turn}: ${neutralizeTags(e.summary)}`);
  const used = parts.reduce((sum, part) => sum + part.length + 2, 0);
  parts.push(
    fitStoryBlock(
      story.turn,
      story.text,
      Math.max(128, AGENT_CATEGORY_BUDGET - used - (earlier.length ? 120 : 0)),
      "... (story truncated)",
    ),
  );
  if (earlier.length) {
    const header = "## Earlier summaries (newest first)";
    const rem =
      AGENT_CATEGORY_BUDGET - parts.join("\n\n").length - 2 - header.length - 1;
    parts.push(
      `${header}\n${packWholeLines(earlier, (line) => line, rem).text}`,
    );
  }
  return `# story\n${parts.join("\n\n")}`;
}

function buildAgentMaterials(
  rt: Runtime,
  sub: Draft,
  payload: RuntimePayload,
  now: readonly PlayerAction[] | undefined,
): { readonly text: string; readonly deliveredCount: number } {
  const sees = (item: Item) => runtimeSeesSecretOrPublic(item, rt);
  const presentLine = (item: Item): string => {
    const json = formatValue(
      presentItemForCode(item, sees, sub.library, sub.state),
    );
    return item.secret ? `[secret] ${json}` : json;
  };
  const sections: string[] = [];
  let deliveredCount = 0;

  if (payload.kind === "call" && Object.keys(payload.input).length > 0) {
    sections.push(`# Input\n${formatValue(payload.input)}`);
  } else if (payload.kind === "after") {
    if (payload.events.length === 0) {
      sections.push("# Events\n(none this turn)");
    } else {
      const maxEventChars =
        payload.events.length === 1
          ? AGENT_CATEGORY_BUDGET
          : AGENT_CATEGORY_BUDGET -
            1 -
            omitMore(payload.events.length - 1).length;
      const packed = packWholeLines(
        payload.events,
        (e, i) =>
          formatAfterEvent(
            e,
            payload.stepRefs?.[i],
            maxEventChars,
            sub.library,
          ),
        AGENT_CATEGORY_BUDGET,
      );
      deliveredCount = packed.count;
      sections.push(`# Events\n${packed.text}`);
    }
  }
  if (rt.reads.kinds.includes("story")) {
    const story = readRuntimeStory(sub, now);
    sections.push(
      story
        ? formatStorySection(story, sees, sub.library)
        : "# story\n(no story written yet)",
    );
  }

  const seen = new Set<string>();
  const add = (heading: string, raw: readonly Item[], showEmpty: boolean) => {
    const items = raw
      .filter((i) => !seen.has(i.ref) && runtimeCanSeeItem(i, rt))
      .sort((a, b) => cmpRef(a.ref, b.ref));
    for (const i of items) seen.add(i.ref);
    if (items.length > 0)
      sections.push(
        `${heading}\n${packWholeLines(items, presentLine, AGENT_CATEGORY_BUDGET).text}`,
      );
    else if (showEmpty) sections.push(`${heading}\n(none)`);
  };
  const all = [...sub.library.items.values()];
  const byRefs = (refs: readonly string[]) =>
    refs
      .map((r) => sub.library.items.get(r))
      .filter((i): i is Item => i !== undefined);

  if (rt.writes.states.length)
    add("# Writable states", byRefs(rt.writes.states), false);
  for (const k of READ_KINDS)
    if (k !== "story" && rt.reads.kinds.includes(k))
      add(
        `# ${k}`,
        all.filter((i) => i.type === k),
        true,
      );
  for (const t of [...rt.reads.types].sort(cmpRef))
    add(
      `# ${t}`,
      all.filter((i) => i.type === "other" && i.definedBy === t),
      true,
    );
  if (rt.reads.refs.length) add("# Named items", byRefs(rt.reads.refs), false);
  return {
    text: sections.length > 0 ? sections.join("\n\n") : "# Materials\n(none)",
    deliveredCount,
  };
}

/** Runs one `call` or `after` agent runtime in a forked draft, rolling back on failure. */
export async function runAgentRuntime(
  draft: Draft,
  rt: Runtime,
  payload: RuntimePayload,
  env: RuntimeEnv,
  invokeTool: (
    sub: Draft,
    toolRt: Runtime,
    by: Actor,
    rawInput: unknown,
    toolEnv: RuntimeEnv,
  ) => Promise<RuntimeCallOutcome>,
  onSuccess?: (sub: Draft, deliveredCount?: number) => void,
): Promise<RuntimeOutcome> {
  if (!env.model) return { failure: "no model configured", timedOut: false };
  if (env.signal?.aborted) return { failure: "timed out", timedOut: true };

  const sub = draft.fork();
  const limitMs = env.settleMs ?? DEFAULT_LIMITS.settleMs;
  const startedAt = performance.now();
  const ac = new AbortController();
  const timeout = AbortSignal.timeout(Math.max(0, limitMs));
  const signal = env.signal
    ? AbortSignal.any([env.signal, timeout, ac.signal])
    : AbortSignal.any([timeout, ac.signal]);
  const checkDeadline = () => {
    if (performance.now() - startedAt > limitMs && !ac.signal.aborted) {
      ac.abort(abortError("timed out"));
    }
    if (signal.aborted) throw abortError(signal.reason);
  };
  const actor: Actor = { kind: "runtime", ref: rt.ref };

  // Share ask quota and log `asked` directly on the outermost draft so it survives rollbacks.
  const toolEnv: RuntimeEnv = {
    ...env,
    signal,
    askCounts:
      env.askCounts ?? new Map(draft.state.asksByTurn.get(draft.turn) ?? []),
    askDraft: env.askDraft ?? draft,
    hostBudget: undefined,
  };

  const toolRegistry = buildRuntimeToolRegistry(
    rt.tools
      .map((r) => sub.library.runtimes.get(r))
      .filter((r): r is Runtime => r?.fn !== undefined),
    AGENT_KERNEL_TOOLS,
  );
  const changeTool =
    rt.writes.states.length > 0 ? buildAgentChangeTool(rt) : undefined;
  const createTool =
    rt.creates.kinds.length > 0 ||
    rt.creates.types.some((r) => sub.library.items.get(r)?.type === "type")
      ? buildAgentCreateTool(rt, sub.library)
      : undefined;
  const answerTool = rt.output ? buildAgentAnswerTool(rt) : undefined;
  const allTools: readonly ModelTool[] = [
    ...[...toolRegistry.byToolName].map(([n, r]) => runtimeToModelTool(r, n)),
    ...[changeTool, createTool, answerTool].filter(
      (t): t is ModelTool => t !== undefined,
    ),
  ];

  let outOfBudget = false;
  const meteredModel: Model = async (req) => {
    checkDeadline();
    if (env.hostBudget && !env.hostBudget.spend()) {
      outOfBudget = true;
      throw new Error("host call limit reached");
    }
    const reply = await env.model!(req);
    checkDeadline();
    return reply;
  };

  /** Why a call must not stand: players would read a secret that the agent put in. */
  const secretRefusal = (
    { name, input }: { readonly name: string; readonly input: Json },
    events: readonly LogEvent[],
    after: Draft,
  ): string | undefined => {
    const schema = allTools.find((t) => t.name === name)?.input.properties;
    const params = new Set(isRecord(schema) ? Object.keys(schema) : []);
    const drafts = [draft, sub, after] as const;
    const copied = findCopiedSecret(input, params, events, drafts, rt);
    if (!copied) return undefined;
    sub.problems.push({
      level: "notice",
      package: rt.package,
      item: rt.id,
      message: `Agent "${rt.ref}" was stopped from showing players something of secret "${copied.item.ref}"`,
    });
    return `Refused: players would read "${truncateText(copied.text, 200, "...")}", which is [secret]. Nothing of this call was kept; leave it out and try again.`;
  };
  /** Runs one tool call apart and keeps what it did only if no secret got out. */
  const guarded = async (
    call: { readonly name: string; readonly input: Json },
    run: (attempt: Draft) => string | Promise<string>,
  ): Promise<string> => {
    const attempt = sub.fork();
    const reply = await run(attempt);
    const refusal = secretRefusal(call, attempt.events, attempt);
    if (refusal === undefined) sub.absorb(attempt);
    else sub.problems.push(...attempt.problems);
    return refusal ?? reply;
  };

  let acceptedOutput: Readonly<Record<string, Json>> | undefined;
  const execTool = async (call: ModelToolCall): Promise<string> => {
    const clean = toJson(call.input);
    if (!clean.ok) return `Error: ${clean.reason}`;
    if (call.name === "answer" && answerTool) {
      if (!isRecord(clean.value))
        return "Error: answer input must be a JSON object.";
      const misfits = allMisfits(rt.output!, clean.value);
      if (misfits.length > 0)
        return `Error: ${misfits.map((m) => m.reason).join("; ")}. Fix the fields and call answer again.`;
      const { notice } = clean.value;
      const refusal =
        typeof notice === "string"
          ? secretRefusal(
              { name: "answer", input: notice },
              [{ type: "notice", from: rt.ref, text: notice }],
              sub,
            )
          : undefined;
      if (refusal !== undefined) return refusal;
      acceptedOutput = clean.value;
      return "Accepted.";
    }
    const input = clean.value;
    return guarded({ name: call.name, input }, async (attempt) => {
      if (call.name === "change" && changeTool) {
        return applyChangeTool(clean.value, attempt, actor, {
          from: rt.package,
          onApplied: () => runConditionTriggers(attempt, env.random),
        });
      }
      if (call.name === "create" && createTool) {
        try {
          return `Created ${createFromRuntime({ sub: attempt, rt, rawInput: clean.value, random: env.random, language: env.language })}.`;
        } catch (err) {
          return `Refused: ${errorMessage(err)}`;
        }
      }
      const toolRt = toolRegistry.byToolName.get(call.name);
      if (!toolRt) return `Error: unknown tool "${call.name}".`;
      const res = await invokeTool(
        attempt,
        toolRt,
        actor,
        clean.value,
        toolEnv,
      );
      return "error" in res
        ? `Error: ${res.error}.`
        : JSON.stringify(res.output);
    });
  };
  const runTool = async (call: ModelToolCall): Promise<string> => {
    checkDeadline();
    const res = await execTool(call);
    checkDeadline();
    return res;
  };

  const lastStep = AGENT_MAX_STEPS - 1;
  try {
    const materials = buildAgentMaterials(rt, sub, payload, env.actions);
    const loopRes = await runAgentLoop({
      model: meteredModel,
      initialMessages: [
        {
          role: "system",
          text: agentRuntimeRules({
            language: env.language ?? "English",
            authorPrompt: rt.agent!,
            hasOutput: Boolean(answerTool),
          }),
        },
        { role: "user", text: materials.text },
      ],
      getTools: (s) => (answerTool && s === lastStep ? [answerTool] : allTools),
      getToolChoice: (s) =>
        answerTool && s === lastStep ? { tool: "answer" } : "auto",
      allowLastStepTool: Boolean(answerTool),
      dedupeCalls: false,
      maxSteps: AGENT_MAX_STEPS,
      budget: createCallBudget(Number.MAX_SAFE_INTEGER),
      signal,
      runTool,
      stopAfterCall: () => acceptedOutput !== undefined,
      onNoToolCalls: answerTool
        ? () =>
            "Call the answer tool with all required output fields to submit your result."
        : undefined,
      report: (p) => sub.problems.push(p),
    });
    checkDeadline();
    if (answerTool && acceptedOutput === undefined)
      throw new Error("did not submit a valid answer within the step limit");
    const outValue: Json = answerTool ? acceptedOutput! : loopRes.text;
    emitReturnMessages(sub, rt, outValue);
    onSuccess?.(sub, materials.deliveredCount);
    draft.absorb(sub);
    return { value: outValue };
  } catch (err) {
    draft.problems.push(...sub.problems);
    const timedOut = !outOfBudget && signal.aborted;
    return { failure: timedOut ? "timed out" : errorMessage(err), timedOut };
  }
}
