/**
 * Agent runtime runner (`runAgentRuntime`) and materials builder: forked draft,
 * host-model 6-step loop via `runAgentLoop`, 8,000-char category packing via
 * `section`, and shared `change`/`create`/package-tool execution.
 */
import {
  fitStoryBlock,
  formatValue,
  neutralizeTags,
  oneLine,
  section,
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
  type Item,
  type Json,
  type Library,
  type Model,
  type ModelTool,
  type ModelToolCall,
  type Runtime,
  type RuntimeStory,
} from "../types.js";
import { allMisfits, isRecord, toJson } from "../values.js";
import { abortError, createCallBudget, DEFAULT_LIMITS } from "./budget.js";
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

const AGENT_MAX_STEPS = 6;
export const AGENT_CATEGORY_BUDGET = 8_000;
const AGENT_KERNEL_TOOLS = new Set(["change", "create", "answer"]);
const omitMore = (n: number) => `... (${n} more omitted)`;

function formatStorySection(
  story: RuntimeStory,
  sees: (item: Item) => boolean,
  library: Library,
): string {
  const actions = story.actions
    .filter((a) => a.text.trim().length > 0)
    .map((a) => {
      const ch = a.character ? library.items.get(a.character) : undefined;
      const text = neutralizeTags(a.text.trim());
      return ch && sees(ch)
        ? `- ${oneLine(ch.name)} (${ch.ref}): ${text}`
        : `- ${text}`;
    });
  const parts = actions.length
    ? [
        `## Players' words\n${truncateText(actions.join("\n"), 2_000, "... (truncated)")}`,
      ]
    : [];
  const earlier = [...story.earlier]
    .reverse()
    .map((e) => `- Turn ${e.turn}: ${neutralizeTags(e.summary)}`);
  const used = parts[0] ? parts[0].length + 2 : 0;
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
      rem >= 64
        ? section(header, earlier, rem, omitMore)!
        : `${header}\n${omitMore(earlier.length)}`,
    );
  }
  return `# story\n${parts.join("\n\n")}`;
}

function buildAgentMaterials(
  rt: Runtime,
  sub: Draft,
  payload: RuntimePayload,
): string {
  const sees = (item: Item) => runtimeSeesSecretOrPublic(item, rt);
  const presentLine = (item: Item): string => {
    const json = formatValue(
      presentItemForCode(item, sees, sub.library, sub.state),
    );
    return item.secret ? `[secret] ${json}` : json;
  };
  const sections: string[] = [];

  if (payload.kind === "call" && Object.keys(payload.input).length > 0) {
    sections.push(
      `# Input\n${truncateText(formatValue(payload.input), AGENT_CATEGORY_BUDGET, "... (truncated)")}`,
    );
  } else if (payload.kind === "after") {
    sections.push(
      payload.events.length === 0
        ? "# Events\n(none this turn)"
        : section(
            "# Events",
            payload.events.map((e) => formatValue(e as unknown as Json)),
            AGENT_CATEGORY_BUDGET,
            omitMore,
          )!,
    );
  }
  if (rt.reads.kinds.includes("story")) {
    const story = readRuntimeStory(sub);
    sections.push(
      story
        ? formatStorySection(story, sees, sub.library)
        : "# story\n(no story written yet)",
    );
  }

  const seen = new Set<string>();
  const add = (heading: string, raw: readonly Item[], showEmpty: boolean) => {
    const items = [...new Set(raw)]
      .filter((i) => !seen.has(i.ref) && runtimeCanSeeItem(i, rt))
      .sort((a, b) => cmpRef(a.ref, b.ref));
    for (const i of items) seen.add(i.ref);
    if (items.length > 0)
      sections.push(
        section(
          heading,
          items.map(presentLine),
          AGENT_CATEGORY_BUDGET,
          omitMore,
        )!,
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
  return sections.length > 0 ? sections.join("\n\n") : "# Materials\n(none)";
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
  onSuccess?: (sub: Draft) => void,
): Promise<RuntimeOutcome> {
  if (!env.model) return { failure: "no model configured", timedOut: false };
  if (env.signal?.aborted) return { failure: "timed out", timedOut: true };

  const sub = draft.fork();
  const timeout = AbortSignal.timeout(env.settleMs ?? DEFAULT_LIMITS.settleMs);
  const signal = env.signal ? AbortSignal.any([env.signal, timeout]) : timeout;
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
    if (call.name === "answer" && answerTool) {
      if (!isRecord(clean.value))
        return "Error: answer input must be a JSON object.";
      const misfits = allMisfits(rt.output!, clean.value);
      if (misfits.length > 0)
        return `Error: ${misfits.map((m) => m.reason).join("; ")}. Fix the fields and call answer again.`;
      acceptedOutput = clean.value;
      return "Accepted.";
    }
    if (call.name === "change" && changeTool) {
      return applyChangeTool(clean.value, sub, actor, {
        from: rt.package,
        onApplied: () => runConditionTriggers(sub, env.random),
      });
    }
    if (call.name === "create" && createTool) {
      try {
        return `Created ${createFromRuntime({ sub, rt, rawInput: clean.value, random: env.random, language: env.language })}.`;
      } catch (err) {
        return `Refused: ${errorMessage(err)}`;
      }
    }
    const toolRt = toolRegistry.byToolName.get(call.name);
    if (!toolRt) return `Error: unknown tool "${call.name}".`;
    const res = await invokeTool(sub, toolRt, actor, clean.value, toolEnv);
    return "error" in res ? `Error: ${res.error}.` : JSON.stringify(res.output);
  };

  const lastStep = AGENT_MAX_STEPS - 1;
  try {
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
        { role: "user", text: buildAgentMaterials(rt, sub, payload) },
      ],
      getTools: (s) =>
        s === lastStep ? (answerTool ? [answerTool] : []) : allTools,
      getToolChoice: (s) =>
        s === lastStep ? (answerTool ? { tool: "answer" } : "none") : "auto",
      allowLastStepTool: Boolean(answerTool),
      maxSteps: AGENT_MAX_STEPS,
      budget: createCallBudget(Number.MAX_SAFE_INTEGER),
      signal,
      runTool,
      stopAfterCall: () => acceptedOutput !== undefined,
      onNoToolCalls: answerTool
        ? (s) =>
            s < lastStep
              ? "Call the answer tool with all required output fields to submit your result."
              : undefined
        : undefined,
      report: (p) => sub.problems.push(p),
    });
    if (signal.aborted) throw abortError(signal.reason);
    if (answerTool && acceptedOutput === undefined)
      throw new Error("did not submit a valid answer within the step limit");
    const outValue: Json = answerTool ? acceptedOutput! : loopRes.text;
    emitReturnMessages(sub, rt, outValue);
    onSuccess?.(sub);
    draft.absorb(sub);
    return { value: outValue };
  } catch (err) {
    draft.problems.push(...sub.problems);
    const timedOut = !outOfBudget && signal.aborted;
    return { failure: timedOut ? "timed out" : errorMessage(err), timedOut };
  }
}
