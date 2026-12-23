/**
 * Agent runtime runner (`runAgentRuntime`) and materials builder: forked draft,
 * host-model 6-step loop via `runAgentLoop`, whole-entry 8,000-char packing,
 * secret-copy refusal, wall-clock timeout, and shared `change`/`create`/tool execution.
 */
import {
  fitStoryBlock,
  formatValue,
  neutralizeTags,
  oneLine,
  truncateText,
} from "../context/index.js";
import { parseRef } from "../refs.js";
import { createSecretMatcher } from "../rules/describe.js";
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
const SECRET_COPY_REFUSAL =
  "contains [secret] content; remove it and try again.";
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
 * drops `text` first, then shrinks to item ref/name and step so it never blocks
 * later events.
 */
function formatAfterEvent(
  event: AfterEvent,
  stepRef: string | undefined,
  maxChars: number,
  library: Library,
): string {
  const full = formatValue(event as unknown as Json);
  if (full.length <= maxChars) return full;
  const { text: _text, ...withoutText } = event.item;
  const noText = formatValue({
    item: withoutText,
    left: event.left,
  } as unknown as Json);
  if (noText.length <= maxChars) return noText;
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
      `${header}\n${packWholeLines(earlier, (line) => line, rem).text}`,
    );
  }
  return `# story\n${parts.join("\n\n")}`;
}

function buildAgentMaterials(
  rt: Runtime,
  sub: Draft,
  payload: RuntimePayload,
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
    const story = readRuntimeStory(sub);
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

/**
 * True when `value` contains the name, ID, ref, or body text of any item that
 * is still secret and visible to `rt`. Shared across `answer.notice`, `create`,
 * and public `change` values.
 */
function containsVisibleSecret(
  value: Json,
  rt: Runtime,
  library: Library,
  createSchemaKeys?: ReadonlySet<string>,
): boolean {
  const secrets = [...library.items.values()].filter(
    (i) => i.secret && runtimeCanSeeItem(i, rt),
  );
  if (secrets.length === 0) return false;
  const matcher = createSecretMatcher([
    ...secrets,
    ...secrets.map((i) => ({
      ...i,
      name: /\p{L}|\p{N}/u.test(i.text) ? i.text : "",
      id: i.ref,
    })),
  ]);
  const walk = (v: Json, topCreate: boolean): boolean => {
    if (typeof v === "string") return matcher.matches(v);
    if (Array.isArray(v)) return v.some((entry) => walk(entry, false));
    if (isRecord(v)) {
      return Object.entries(v).some(([k, val]) => {
        if (topCreate && k === "type") return false;
        const badKey =
          !(topCreate && createSchemaKeys?.has(k)) && matcher.matches(k);
        return badKey || walk(val, false);
      });
    }
    return false;
  };
  return walk(value, createSchemaKeys !== undefined);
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
  const createSchemaKeys = isRecord(createTool?.input.properties)
    ? new Set(Object.keys(createTool.input.properties))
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

  const leaksSecret = (value: Json, forCreate = false) =>
    containsVisibleSecret(
      value,
      rt,
      sub.library,
      forCreate ? createSchemaKeys : undefined,
    );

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
      if (
        typeof clean.value.notice === "string" &&
        leaksSecret(clean.value.notice)
      )
        return `Refused: ${SECRET_COPY_REFUSAL}`;
      acceptedOutput = clean.value;
      return "Accepted.";
    }
    if (call.name === "change" && changeTool) {
      return applyChangeTool(clean.value, sub, actor, {
        from: rt.package,
        beforeChange: (raw) => {
          const p = parseRef(String(raw.state));
          const st =
            p && (p.package === undefined || p.package === rt.package)
              ? sub.library.items.get(`${rt.package}#${p.id}`)
              : undefined;
          return st?.type === "state" &&
            !st.secret &&
            rt.writes.states.includes(st.ref) &&
            ((raw.set !== undefined && leaksSecret(raw.set)) ||
              (raw.push !== undefined && leaksSecret(raw.push)))
            ? SECRET_COPY_REFUSAL
            : undefined;
        },
        onApplied: () => runConditionTriggers(sub, env.random),
      });
    }
    if (call.name === "create" && createTool) {
      if (leaksSecret(clean.value, true))
        return `Refused: ${SECRET_COPY_REFUSAL}`;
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
  const runTool = async (call: ModelToolCall): Promise<string> => {
    checkDeadline();
    const res = await execTool(call);
    checkDeadline();
    return res;
  };

  const lastStep = AGENT_MAX_STEPS - 1;
  try {
    const materials = buildAgentMaterials(rt, sub, payload);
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
