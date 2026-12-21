import {
  characterSheetSegments,
  createNarrativeReview,
  currentCharacterOf,
  primarySeat,
  translate,
} from "@covel/plugin-handlers-utils";

export default function (covel) {
  // The sheets change as the story goes; in the prompt body they would
  // change the system prompt with them, every turn.
  covel.provideExtension("prompt.segment@1", "character-sheets", {
    handler: (_input, ctx) =>
      characterSheetSegments(ctx.world.characters, {
        currentCharacterId: currentCharacterOf(
          primarySeat(ctx.world.seats),
          ctx.world.characters,
          ctx.world.seats,
        )?.id,
        profiles: true,
        locale: ctx.locale,
        schema: ctx.world.characterSchema,
      }),
  });
  const review = createNarrativeReview(covel.pluginId);
  covel.on("PostContextAssembly", review.context);
  covel.on("PreLLMCall", review.prepare);
  covel.on("ReviewAgentOutput", (ctx, payload) => {
    const result = review.review(ctx, payload);
    if (result.replace?.correction || ctx.pluginId !== covel.pluginId)
      return result;
    const segments = Array.isArray(payload.output?.segments)
      ? payload.output.segments
      : [];
    const missing = segments.findIndex(
      (segment) =>
        segment &&
        typeof segment === "object" &&
        segment.kind === "action" &&
        (typeof segment.speaker !== "string" || !segment.speaker.trim()),
    );
    if (missing < 0) return result;
    return {
      action: "continue",
      replace: {
        correction: translate(
          ctx,
          "Segment {n} is an action segment without a speaker. Name the acting character in speaker, or change it to a narration segment.",
          { n: missing + 1 },
        ),
      },
    };
  });
  covel.on("TurnStop", review.cleanup);
}
