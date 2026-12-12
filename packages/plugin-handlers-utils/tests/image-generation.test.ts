import { describe, expect, it, vi } from "vitest";
import {
  runImageGeneration,
  type ImageGenerationHandlerContext,
  type ImageGenerationPluginConfig,
} from "../src/image-generation.js";
import type { ImageGenerationResult } from "../src/types.js";

/** Narrows a result to the success branch, failing the test with the skip reason otherwise. */
function expectSuccess(
  result: ImageGenerationResult,
): Extract<ImageGenerationResult, { outcome: "success" }> {
  if (result.outcome !== "success") {
    throw new Error(`expected a successful result, got ${result.outcome}`);
  }
  return result;
}

const config: ImageGenerationPluginConfig = {
  source: "test-image-flow",
  triggerTopic: "image.generate.requested",
  planRequest(_settings, { prompt }) {
    return {
      prompt,
      presetId: "image",
      size: "1024x1024",
      n: 1,
      requestTimeoutMs: 30000,
    };
  },
};

function makeContext() {
  const available = vi.fn(() => false);
  const generate = vi.fn().mockResolvedValue({
    refs: [{ id: "media-1", mime: "image/png", size: 4 }],
    warnings: [],
    cached: false,
  });
  const set = vi.fn().mockResolvedValue(undefined);
  const ctx: ImageGenerationHandlerContext = {
    triggerEvent: {
      topic: "image.generate.requested",
      data: { prompt: "a quiet garden" },
    },
    images: { isAvailable: available, generate },
    pluginData: { set },
    random: { int: (min) => min },
  };
  return { ctx, available, generate, set };
}

describe("runImageGeneration model availability", () => {
  it.each([1, 2, 3])(
    "returns one final gallery entry per image when the provider returns %s images",
    async (count) => {
      const { ctx, available, generate, set } = makeContext();
      available.mockReturnValue(true);
      generate.mockResolvedValue({
        refs: Array.from({ length: count }, (_, index) => ({
          id: `media-${index}`,
          mime: "image/png",
          size: 4,
        })),
        warnings: [],
        cached: false,
      });
      const result = expectSuccess(await runImageGeneration(ctx, config));
      const rows = new Map<string, unknown>();
      expect(set).not.toHaveBeenCalled();
      for (const entry of result.effects?.pluginData ?? [])
        rows.set(entry.key, entry.value);
      expect(rows.size).toBe(count);
      expect([...rows.values()]).toEqual(
        Array.from({ length: count }, () =>
          expect.objectContaining({ status: "done" }),
        ),
      );
      expect(
        rows.get((result.value as { imageId: string }).imageId),
      ).toMatchObject({
        imageIndex: 0,
        status: "done",
      });
    },
  );
  it("skips repeated missing-model attempts without gallery writes, then generates when configured", async () => {
    const { ctx, available, generate, set } = makeContext();

    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await runImageGeneration(ctx, config)).toEqual({
        outcome: "skipped",
        skipReason: "image model unavailable",
      });
    }
    expect(available).toHaveBeenCalledTimes(2);
    expect(available).toHaveBeenNthCalledWith(1, "image");
    expect(generate).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();

    available.mockReturnValue(true);
    const result = expectSuccess(await runImageGeneration(ctx, config));

    expect(result.outcome).toBe("success");
    expect(generate).toHaveBeenCalledTimes(1);
    expect(set).not.toHaveBeenCalled();
    expect(result.effects.pluginData).toMatchObject([
      {
        namespace: "images",
        value: { status: "done", ref: { id: "media-1" } },
      },
    ]);
  });

  it("skips when the images context is absent", async () => {
    const { ctx, set } = makeContext();
    expect(
      await runImageGeneration({ ...ctx, images: undefined }, config),
    ).toEqual({
      outcome: "skipped",
      skipReason: "image model unavailable",
    });
    expect(set).not.toHaveBeenCalled();
  });

  it("keeps provider failures visible after an available model starts generating", async () => {
    const { ctx, available, generate, set } = makeContext();
    available.mockReturnValue(true);
    generate.mockRejectedValue(new Error("provider failed"));

    const result = expectSuccess(await runImageGeneration(ctx, config));

    expect(result.outcome).toBe("success");
    expect(result.value).toMatchObject({
      status: "failed",
      error: "provider failed",
    });
    expect(set).not.toHaveBeenCalled();
    expect(result.effects.pluginData).toMatchObject([
      {
        namespace: "images",
        key: expect.any(String),
        value: { status: "failed" },
      },
    ]);
  });

  it("draws the image ID's random part from ctx.random", async () => {
    const { ctx, available } = makeContext();
    available.mockReturnValue(true);
    const int = vi.fn(() => 35);
    const result = expectSuccess(
      await runImageGeneration({ ...ctx, random: { int } }, config),
    );
    expect(int).toHaveBeenCalledWith(0, 36 ** 6);
    expect((result.value as { imageId: string }).imageId).toMatch(
      /^img-[0-9a-z]+-00000z$/,
    );
  });
});
