/** Shared tool-calling loop for both the host and keeper agents. */
import { errorMessage } from "../state/index.js";
import type {
  Json,
  Model,
  ModelMessage,
  ModelTool,
  ModelToolCall,
  Problem,
} from "../types.js";
import { sameJson } from "../values.js";
import { abortError, callModel, type CallBudget } from "./budget.js";

export interface AgentLoopOptions {
  readonly model: Model;
  readonly initialMessages: readonly ModelMessage[];
  readonly getTools: () => readonly ModelTool[];
  readonly getToolChoice?: (
    step: number,
  ) => "auto" | "none" | { readonly tool: string };
  readonly maxSteps: number;
  readonly budget: CallBudget;
  readonly signal: AbortSignal;
  readonly runTool: (
    call: ModelToolCall,
    signal: AbortSignal,
    step: number,
  ) => Promise<string> | string;
  readonly report: (problem: Problem) => void;
  readonly shouldStop?: () => boolean;
}

export async function runAgentLoop(opts: AgentLoopOptions): Promise<{
  readonly text: string;
  readonly messages: readonly ModelMessage[];
}> {
  const messages: ModelMessage[] = [...opts.initialMessages];

  for (let step = 0; step < opts.maxSteps; step++) {
    if (opts.signal.aborted) throw abortError(opts.signal.reason);

    const tools = opts.getTools();
    const toolChoice =
      step === opts.maxSteps - 1 || opts.budget.remaining() === 0
        ? "none"
        : (opts.getToolChoice?.(step) ?? "auto");

    const reply = await callModel(opts.model, {
      messages: [...messages],
      tools,
      toolChoice,
      signal: opts.signal,
    });
    if (opts.signal.aborted) throw abortError(opts.signal.reason);

    if (toolChoice === "none" || reply.toolCalls.length === 0) {
      return { text: reply.text, messages };
    }

    messages.push({
      role: "assistant",
      text: reply.text,
      toolCalls: reply.toolCalls,
      continuation: reply.continuation,
    });

    const listed = new Set(tools.map((t) => t.name));
    const answered: { readonly call: ModelToolCall; readonly text: string }[] =
      [];
    for (const call of reply.toolCalls) {
      // Some models stutter; the same call twice in one reply runs once.
      const twin = answered.find(
        (a) =>
          a.call.name === call.name &&
          sameJson(a.call.input as Json, call.input as Json),
      );
      const text = twin
        ? twin.text
        : await answerCall(call, listed.has(call.name), step, opts);
      answered.push({ call, text });
      messages.push({ role: "tool", callId: call.id, text });
    }
    if (opts.shouldStop?.()) return { text: "", messages };
  }
  return { text: "", messages };
}

async function answerCall(
  call: ModelToolCall,
  listed: boolean,
  step: number,
  opts: AgentLoopOptions,
): Promise<string> {
  const { signal } = opts;
  if (signal.aborted) throw abortError(signal.reason);
  if (!opts.budget.spend())
    return "Error: call limit reached; finish without more tool calls.";
  if (!listed) return `Error: unknown tool "${call.name}".`;
  let text: string;
  try {
    text = await opts.runTool(call, signal, step);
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
