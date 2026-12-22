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

export async function runAgentLoop(opts: AgentLoopOptions): Promise<{
  readonly text: string;
  readonly steps: number;
  readonly messages: readonly ModelMessage[];
  readonly problems: readonly Problem[];
}> {
  const messages: ModelMessage[] = [...opts.initialMessages];
  const problems: Problem[] = [];
  let steps = 0;

  for (let step = 0; step < opts.maxSteps; step++) {
    if (opts.signal.aborted) throw abortError(opts.signal.reason);
    if (opts.budget.expired()) throw new Error("Turn time limit reached");

    const tools = opts.getTools();
    const toolChoice =
      step === opts.maxSteps - 1 || opts.budget.remaining() === 0
        ? "none"
        : (opts.getToolChoice?.(step) ?? "auto");

    steps++;
    const reply = await opts.model({
      messages: [...messages],
      tools,
      toolChoice,
      signal: opts.signal,
    });
    if (opts.signal.aborted) throw abortError(opts.signal.reason);

    messages.push({
      role: "assistant",
      text: reply.text,
      toolCalls: reply.toolCalls,
      continuation: reply.continuation,
    });

    if (toolChoice === "none" || reply.toolCalls.length === 0) {
      return {
        text: reply.toolCalls.length === 0 ? reply.text : "",
        steps,
        messages,
        problems,
      };
    }

    const listed = new Set(tools.map((t) => t.name));
    for (const call of reply.toolCalls) {
      if (opts.signal.aborted) throw abortError(opts.signal.reason);
      if (!opts.budget.spend()) {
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
        const res = await opts.runTool(call, opts.signal);
        if (opts.signal.aborted) throw abortError(opts.signal.reason);
        if (res.problem) problems.push(res.problem);
        messages.push({ role: "tool", callId: call.id, text: res.text });
      } catch (err) {
        if (opts.signal.aborted) throw abortError(opts.signal.reason);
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
    if (opts.shouldStop?.()) return { text: "", steps, messages, problems };
  }
  return { text: "", steps, messages, problems };
}
