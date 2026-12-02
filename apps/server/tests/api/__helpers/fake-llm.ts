import { submittedStory } from "../../helpers/output-submission.js";
/**
 * Test helpers — fake LLMAdapter and fake LoadedRuntime factory.
 *
 * Used by tests that need to drive executeTurn() without real LLM calls.
 * The fake LLM submits a deterministic story (story schema) through submit-output so the
 * executor can commit a narrative.append proposal.
 */

import type { LLMAdapter, LLMResponse } from "@covel/runtime";
import type { LoadedRuntime, PluginRegistryEntry } from "@covel/plugin-loader";
import type { RuntimeManifest } from "@covel/shared";

export interface FakeLlmCall {
  readonly model?: string;
  readonly messageCount: number;
  readonly toolCount: number;
}

export interface FakeLLMHandle {
  readonly llm: LLMAdapter;
  readonly calls: readonly FakeLlmCall[];
}

/**
 * Build a fake LLMAdapter that returns the same canned narrative for every
 * generate() call and exposes the call log for assertions.
 */
export function makeFakeLLM(narrative: string): FakeLLMHandle {
  const calls: FakeLlmCall[] = [];

  const llm: LLMAdapter = {
    async generate(params): Promise<LLMResponse> {
      calls.push({
        model: params.model,
        messageCount: params.messages.length,
        toolCount: params.tools?.length ?? 0,
      });
      return submittedStory(narrative, undefined, {
        inputTokens: 10,
        outputTokens: 20,
      });
    },
  };

  return { llm, calls };
}

/**
 * Build a minimal LoadedRuntime for an agent runtime that emits one narrative
 * line. Pair with makeFakeLLM to drive executeTurn() end-to-end without
 * touching disk or a real provider.
 */
export function makeFakeLoadedRuntime(args: {
  name: string;
  pluginId?: string;
  promptTemplate?: string;
  outputKind?: "story" | "system";
}): LoadedRuntime {
  const manifest: RuntimeManifest = {
    name: args.name,
    pluginId: args.pluginId ?? args.name,
    description: "fake runtime for tests",
    stage: "narrative",
    runtimeType: "agent",
    outputKind: args.outputKind ?? "story",
    trigger: { type: "auto" },
  };

  return {
    manifest,
    promptTemplate:
      args.promptTemplate ??
      "You are a test narrator. Submit a single narrative line.",
  };
}

export function narratorEntry(
  loaded: LoadedRuntime,
  source: "builtin" | "community" = "builtin",
): PluginRegistryEntry {
  return {
    id: loaded.manifest.pluginId,
    source,
    summary: {
      id: loaded.manifest.pluginId,
      name: loaded.manifest.pluginId,
      description: "",
      kind: "plugin",
      runtimeCount: 1,
    },
    manifests: [
      {
        runtime: {},
        manifest: loaded.manifest,
        promptTemplate: loaded.promptTemplate,
        rawFrontmatter: {},
      },
    ],
    status: "registered",
  };
}
