import { expect, it } from "vitest";
import { runImageGeneration } from "@covel/plugin-handlers-utils/image-generation";
import { createMemoryStore } from "@covel/store/memory";
import { createExecutionWriteBuffer } from "../src/function-runtime/execution-write-buffer.js";
import { createPluginDataWriter } from "../src/function-runtime/plugin-handler-helpers.js";
import { normalizeHandlerResult } from "../src/commit/normalize-handler-result.js";
import { materializeHandlerSuccess } from "../src/commit/materialize-handler-output.js";
import { processRuntimeResult } from "../src/session/session-runtime-result.js";

it.each([0, 1, 2])(
  "commits final gallery records for %i images",
  async (count) => {
    const store = createMemoryStore();
    const ids = {
      sessionId: "session",
      turnId: "turn",
      pluginId: "gallery",
      runtimeId: "gallery/draw",
    };
    const buffer = createExecutionWriteBuffer();
    const refs = Array.from({ length: count }, (_, i) => ({
      id: String(i).repeat(64),
      mime: "image/png",
      size: 12,
    }));
    const raw = await runImageGeneration(
      {
        pluginData: createPluginDataWriter(store, ids, buffer),
        manualPayload: { prompt: "a tree" },
        random: { int: (min) => min },
        images: {
          isAvailable: () => true,
          generate: async () => ({ refs, warnings: [], cached: false }),
        },
      },
      {
        source: ids.pluginId,
        triggerTopic: "draw",
        planRequest: (_, { prompt }) => ({
          prompt,
          presetId: "image",
          size: "1024x1024",
          n: Math.max(1, count),
          requestTimeoutMs: 30000,
        }),
      },
    );
    const { outcome } = normalizeHandlerResult(raw);
    if (outcome.outcome !== "success")
      throw new Error("expected gallery result");
    const materialized = materializeHandlerSuccess(outcome, raw, buffer);
    const result = await processRuntimeResult(
      {
        ...ids,
        status: "success",
        output: materialized.output ?? null,
        effects: materialized.effects,
        pendingProposals: [...(materialized.pendingProposals ?? []), ...buffer],
      },
      store,
      ids.sessionId,
      "system",
      { enforceImageFlow: true },
    );
    expect(result.failedProposals).toEqual([]);
    const rows = await store.queryPluginData({
      sessionId: ids.sessionId,
      pluginId: ids.pluginId,
      namespace: "images",
    });
    expect(rows).toHaveLength(Math.max(1, count));
    if (!count) expect(rows[0]?.value).toMatchObject({ status: "failed" });
    for (const [imageIndex, ref] of refs.entries()) {
      expect(rows.map((row) => row.value)).toContainEqual(
        expect.objectContaining({ status: "done", imageIndex, ref }),
      );
    }
  },
);
