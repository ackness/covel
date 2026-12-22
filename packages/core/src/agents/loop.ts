/** Shared tool-calling loop for both the host and keeper agents. */
import { errorMessage } from "../state/index.js";
import type {
  Model,
  ModelMessage,
  ModelTool,
  ModelToolCall,
  Problem,
} from "../types.js";
import { abortError } from "./ability.js";
import type { TurnBudget } from "./budget.js";

export interface LoopToolResult {
  readonly text: string;
  readonly problem?: Problem;
}

export interface AgentLoopOptions {
  readonly model: Model;
  readonly initialMessages: readonly ModelMessage[];
  readonly getTools: () => readonly ModelTool[];
  readonly getToolChoice?: (
    step: number,
  ) => "auto" | "none" | { readonly tool: string };
  readonly maxSteps: number;
  readonly budget: TurnBudget;
  readonly signal: AbortSignal;
  readonly runTool: (
    call: ModelToolCall,
    signal: AbortSignal,
  ) => Promise<LoopToolResult> | LoopToolResult;
  readonly shouldStop?: () => boolean;
}

export interface AgentLoopResult {
  readonly text: string;
  readonly steps: number;
  readonly messages: readonly ModelMessage[];
  readonly problems: readonly Problem[];
}

export async function runAgentLoop(
  options: AgentLoopOptions,
): Promise<AgentLoopResult> {
  const {
    model,
    getTools,
    getToolChoice,
    maxSteps,
    budget,
    signal,
    runTool,
    shouldStop,
  } = options;
  const messages: ModelMessage[] = [...options.initialMessages];
  const problems: Problem[] = [];
  let steps = 0;

  for (let step = 0; step < maxSteps; step++) {
    if (signal.aborted) throw abortError(signal.reason);
    if (budget.expired()) throw new Error("Turn time limit reached");

    const tools = getTools();
    const toolChoice =
      step === maxSteps - 1 || budget.remaining() === 0
        ? "none"
        : (getToolChoice?.(step) ?? "auto");

    steps++;
    const reply = await model({
      messages: [...messages],
      tools,
      toolChoice,
      signal,
    });
    if (signal.aborted) throw abortError(signal.reason);

    messages.push({
      role: "assistant",
      text: reply.text,
      toolCalls: reply.toolCalls,
      continuation: reply.continuation,
    });

    if (toolChoice === "none") {
      return {
        text: reply.toolCalls.length === 0 ? reply.text : "",
        steps,
        messages,
        problems,
      };
    }
    if (reply.toolCalls.length === 0) {
      return { text: reply.text, steps, messages, problems };
    }

    const listed = new Set(tools.map((t) => t.name));
    for (const call of reply.toolCalls) {
      if (signal.aborted) throw abortError(signal.reason);
      if (!budget.spend()) {
        messages.push({
          role: "tool",
          callId: call.id,
          text: "Error: turn call limit or time limit reached; finish without more tool calls.",
        });
        continue;
      }
      if (!listed.has(call.name)) {
        messages.push({
          role: "tool",
          callId: call.id,
          text: `Error: unknown tool "${call.name}".`,
        });
        continue;
      }
      try {
        const res = await runTool(call, signal);
        if (signal.aborted) throw abortError(signal.reason);
        if (res.problem) problems.push(res.problem);
        messages.push({ role: "tool", callId: call.id, text: res.text });
      } catch (err) {
        if (signal.aborted) throw abortError(signal.reason);
        problems.push({
          level: "error",
          message: `Tool "${call.name}" threw: ${errorMessage(err)}`,
        });
        messages.push({
          role: "tool",
          callId: call.id,
          text: "Error: the tool failed.",
        });
      }
    }

    if (shouldStop?.()) return { text: "", steps, messages, problems };
  }

  return { text: "", steps, messages, problems };
}
