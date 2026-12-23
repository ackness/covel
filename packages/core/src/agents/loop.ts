/** Shared tool-calling loop for both the host and keeper agents. */
import { errorMessage } from "../state/index.js";
import type {
  Json,
  Model,
  ModelMessage,
  ModelRequest,
  ModelTool,
  ModelToolCall,
  Problem,
} from "../types.js";
import { isRecord, sameJson } from "../values.js";
import { abortError, callModel, type CallBudget } from "./budget.js";

/** Identical calls share an answer, even when another tool handles them first. */
export interface ReplyCall {
  readonly call: ModelToolCall;
  readonly tool: ModelTool | undefined;
  text?: string;
}

export interface AgentLoopOptions {
  readonly model: Model;
  readonly initialMessages: readonly ModelMessage[];
  readonly getTools: (step: number) => readonly ModelTool[];
  readonly getToolChoice?: (step: number) => ModelRequest["toolChoice"];
  /** Receives a reply that may be the final text while it is being written. */
  readonly onText?: ModelRequest["onText"];
  readonly maxSteps: number;
  readonly budget: CallBudget;
  readonly signal: AbortSignal;
  readonly runTool: (
    call: ModelToolCall,
    signal: AbortSignal,
    step: number,
    calls: readonly ReplyCall[],
  ) => Promise<string> | string;
  readonly report: (problem: Problem) => void;
  readonly shouldStop?: () => boolean;
  /** Stops immediately after a tool call finishes without running remaining calls in the same reply. */
  readonly stopAfterCall?: () => boolean;
  /** Lower ranks run first. Ties and tool results keep the model's order. */
  readonly rankCall?: (call: ModelToolCall) => number;
  /**
   * Whether the same call twice in one reply runs only once (default: always).
   * `since` holds the calls between the two.
   */
  readonly dedupeCalls?:
    false | ((call: ModelToolCall, since: readonly ReplyCall[]) => boolean);
  /** Called when a forced tool choice was skipped; returning text appends a user reminder and continues. */
  readonly onSkippedTool?: (
    toolName: string,
    step: number,
  ) => string | undefined;
  /** When true, the final step uses `getToolChoice(step)` instead of forcing `"none"`. */
  readonly allowLastStepTool?: boolean;
  /** Called when a reply has no tool calls and none was forced by name; returning text appends a reminder and continues. */
  readonly onNoToolCalls?: (step: number) => string | undefined;
}

export async function runAgentLoop(opts: AgentLoopOptions): Promise<{
  readonly text: string;
  readonly messages: readonly ModelMessage[];
}> {
  const messages: ModelMessage[] = [...opts.initialMessages];

  for (let step = 0; step < opts.maxSteps; step++) {
    if (opts.signal.aborted) throw abortError(opts.signal.reason);

    const tools = opts.getTools(step);
    const toolChoice =
      opts.budget.remaining() === 0 ||
      (step === opts.maxSteps - 1 && !opts.allowLastStepTool)
        ? "none"
        : (opts.getToolChoice?.(step) ?? "auto");

    const reply = await callModel(opts.model, {
      messages: [...messages],
      tools,
      toolChoice,
      signal: opts.signal,
      ...(opts.onText && (toolChoice === "auto" || toolChoice === "none")
        ? { onText: opts.onText }
        : {}),
    });
    if (opts.signal.aborted) throw abortError(opts.signal.reason);

    if (toolChoice === "none") {
      return { text: reply.text, messages };
    }
    if (reply.toolCalls.length === 0) {
      const reminder =
        typeof toolChoice === "object"
          ? opts.onSkippedTool?.(toolChoice.tool, step)
          : opts.onNoToolCalls?.(step);
      if (reminder !== undefined) {
        if (reply.text.trim().length > 0 || reply.continuation !== undefined) {
          messages.push({
            role: "assistant",
            text: reply.text,
            toolCalls: [],
            continuation: reply.continuation,
          });
        }
        messages.push({ role: "user", text: reminder });
        continue;
      }
      return { text: reply.text, messages };
    }

    messages.push({
      role: "assistant",
      text: reply.text,
      toolCalls: reply.toolCalls,
      continuation: reply.continuation,
    });

    const calls: ReplyCall[] = [];
    const results = reply.toolCalls.map((call) => {
      // Some models stutter.
      const { dedupeCalls } = opts;
      const twin = calls
        .map(
          (a) =>
            a.call.name === call.name &&
            sameJson(a.call.input as Json, call.input as Json),
        )
        .lastIndexOf(true);
      if (
        twin >= 0 &&
        dedupeCalls !== false &&
        (dedupeCalls?.(call, calls.slice(twin + 1)) ?? true)
      )
        return calls[twin]!;
      const entry: ReplyCall = {
        call,
        tool: tools.find((t) => t.name === call.name),
      };
      calls.push(entry);
      return entry;
    });
    const { rankCall } = opts;
    if (rankCall) calls.sort((a, b) => rankCall(a.call) - rankCall(b.call));
    for (const entry of calls) {
      entry.text ??= await answerCall(entry, step, opts, calls);
      if (opts.stopAfterCall?.()) return { text: "", messages };
    }
    for (const [i, call] of reply.toolCalls.entries())
      messages.push({
        role: "tool",
        callId: call.id,
        text: results[i]!.text!,
      });
    if (
      typeof toolChoice === "object" &&
      !reply.toolCalls.some((c) => c.name === toolChoice.tool)
    ) {
      const reminder = opts.onSkippedTool?.(toolChoice.tool, step);
      if (reminder !== undefined) {
        messages.push({ role: "user", text: reminder });
      }
    }
    if (opts.shouldStop?.()) return { text: "", messages };
  }
  return { text: "", messages };
}

/** Some models write a list inside the arguments as JSON text. */
function parseNested(input: unknown, tool: ModelTool): unknown {
  const fields = tool.input.properties;
  if (!isRecord(input) || !isRecord(fields)) return input;
  return Object.fromEntries(
    Object.entries(input).map(([name, value]) => {
      const field = Object.hasOwn(fields, name) ? fields[name] : undefined;
      const nested =
        isRecord(field) && (field.type === "array" || field.type === "object");
      try {
        return [
          name,
          nested && typeof value === "string" ? JSON.parse(value) : value,
        ];
      } catch {
        return [name, value];
      }
    }),
  );
}

async function answerCall(
  { call, tool }: ReplyCall,
  step: number,
  opts: AgentLoopOptions,
  calls: readonly ReplyCall[],
): Promise<string> {
  const { signal } = opts;
  if (signal.aborted) throw abortError(signal.reason);
  if (!opts.budget.spend())
    return "Error: call limit reached; finish without more tool calls.";
  if (!tool) return `Error: unknown tool "${call.name}".`;
  let text: string;
  try {
    const input = parseNested(call.input, tool);
    text = await opts.runTool({ ...call, input }, signal, step, calls);
  } catch (err) {
    text = "Error: the tool failed.";
    if (!signal.aborted)
      opts.report({
        level: "error",
        message: `Tool "${call.name}" threw: ${errorMessage(err)}`,
      });
  }
  if (signal.aborted) throw abortError(signal.reason);
  return text;
}
