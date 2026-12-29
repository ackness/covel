import { z } from "zod";
import { defineContract } from "#kernel";

export const reviewResultSchema = z.union([z.null(), z.strictObject({ ok: z.literal(false) })]);
export type ReviewResult = z.infer<typeof reviewResultSchema>;

export const review = defineContract("review@1", {
  methods: {
    review: {
      description:
        "Turn what was just told into changes of the game. The story itself stays as it is. Reviewers run side by side: two that change the same value conflict, and the later one is lost, so each thing has one reviewer.",
      input: z.object({
        /** The story just before, already reviewed. */
        before: z.string(),
        /** As in `facts@1/tell`: "[player] ..." or "[event] ...". */
        news: z.string(),
        story: z.string(),
      }),
      output: reviewResultSchema,
      effect: "write",
    },
  },
});

export type Passage = z.infer<typeof review.methods.review.input>;

/** Runs parallel reviewers followed by sequential after-hooks without letting bookkeeping failures discard a paid turn. */
export async function runTurnHooks(
  reviewers: readonly { review(input: Passage): Promise<ReviewResult> }[],
  afterHooks: readonly { after(input: Passage): Promise<null> }[],
  payload: Passage,
  onError?: () => Promise<unknown> | unknown,
): Promise<void> {
  const onFail = (err: unknown): ReviewResult => err instanceof Error && err.name === "AbortError" ? null : { ok: false };
  const results = await Promise.all(reviewers.map((r) => r.review(payload).catch(onFail)));
  for (const hook of afterHooks) results.push(await hook.after(payload).catch(onFail));
  if (results.some((r) => r?.ok === false) && onError) await Promise.resolve(onError()).catch(() => {});
}
