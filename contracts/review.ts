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

const isAbortError = (err: unknown) => err instanceof Error && err.name === "AbortError";
const isPartialFailure = (res: unknown) =>
  typeof res === "object" && res !== null && "ok" in res && (res as { ok?: unknown }).ok === false;

/** Runs parallel reviewers followed by sequential after-hooks without letting bookkeeping failures discard a paid turn. */
export async function runTurnHooks(
  reviewers: readonly { review(input: { before: string; news: string; story: string }): Promise<unknown> }[],
  afterHooks: readonly { after(input: { before: string; news: string; story: string }): Promise<unknown> }[],
  payload: { before: string; news: string; story: string },
  onError?: () => Promise<unknown> | unknown,
): Promise<void> {
  let failed = 0;
  const onFail = (err: unknown) => {
    if (!isAbortError(err)) failed++;
  };
  const results = await Promise.all(reviewers.map((r) => r.review(payload).catch((err) => { onFail(err); return null; })));
  for (const res of results) if (isPartialFailure(res)) failed++;
  for (const hook of afterHooks) await hook.after(payload).catch(onFail);
  if (failed > 0 && onError) await Promise.resolve(onError()).catch(() => {});
}
