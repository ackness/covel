import { z } from "zod";
import { defineContract, fail, type BlockInput } from "#kernel";

export const openingSchema = z.strictObject({
  id: z.string().trim().min(1),
  title: z.string().trim().min(1).optional(),
  summary: z.string().trim().min(1).optional(),
  text: z.string().trim().min(1).describe("Opening passage shown verbatim without calling a model"),
});
export type Opening = z.infer<typeof openingSchema>;

export const openingsSchema = z
  .array(openingSchema)
  .default([])
  .refine((list) => new Set(list.map((o) => o.id)).size === list.length, "opening ids must be unique")
  .describe("Optional fixed opening passages; one seeds immediately without calling a model, two or more let the player pick");

export const opening = defineContract("opening@1", {
  methods: {
    pick: {
      description: "Choose an opening passage before the story begins.",
      input: z.strictObject({ id: z.string().trim().min(1) }),
      output: z.null(),
      effect: "write",
      callers: ["player"],
    },
  },
});

/** True when a main@1/takeOver event represents the initial story start (or character handoff). */
export function isStartEvent(data: unknown): boolean {
  return typeof data === "object" && data !== null && !Array.isArray(data) && (data as { reason?: unknown }).reason === "start";
}

const clipSummary = (text: string) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= 140 ? flat : `${flat.slice(0, 137)}...`;
};

/** Builds focus card + choices blocks letting the player pick one of several fixed openings. */
export function openingFocusBlocks(openings: readonly Opening[], titleKey: string): { place: "focus"; block: BlockInput }[] {
  return [
    { place: "focus", block: { type: "card", title: { key: titleKey }, rows: openings.map((o, i) => ({ name: o.title ?? `#${i + 1}`, value: o.summary ?? clipSummary(o.text) })) } },
    { place: "focus", block: { type: "choices", options: openings.map((o, i) => ({ label: o.title ?? `#${i + 1}`, call: "opening@1/pick", input: { id: o.id } })) } },
  ];
}

type OpeningCtx = {
  state: { get(key: "awaitingOpening"): Promise<boolean>; set(key: "awaitingOpening", value: boolean): Promise<void> };
  settings: { openings: readonly Opening[] };
  show(block: BlockInput): Promise<void>;
};

export async function handleOpeningRespond(ctx: OpeningCtx, next: () => Promise<null>): Promise<null> {
  if (await ctx.state.get("awaitingOpening")) {
    await ctx.show({ type: "text", text: { key: "opening_choose" } });
    return null;
  }
  return next();
}

export async function handleOpeningTakeOver(
  ctx: OpeningCtx,
  data: unknown,
  fresh: boolean,
  seed: (chosen: Opening) => Promise<null>,
  next: () => Promise<null>,
): Promise<null> {
  const { openings } = ctx.settings;
  if (fresh && isStartEvent(data) && openings.length > 0) {
    if (openings.length === 1) return seed(openings[0]!);
    await ctx.state.set("awaitingOpening", true);
    return null;
  }
  return next();
}

export async function handleOpeningPick(ctx: OpeningCtx, id: string, seed: (chosen: Opening) => Promise<null>): Promise<null> {
  if (!(await ctx.state.get("awaitingOpening"))) throw fail("not_allowed", "No opening selection is open");
  const chosen = ctx.settings.openings.find((o) => o.id === id);
  if (!chosen) throw fail("not_found", `No opening "${id}"`);
  await ctx.state.set("awaitingOpening", false);
  return seed(chosen);
}

export async function openingFocusIfAwaiting(ctx: Pick<OpeningCtx, "state" | "settings">) {
  return (await ctx.state.get("awaitingOpening")) && ctx.settings.openings.length >= 2
    ? openingFocusBlocks(ctx.settings.openings, "opening_title")
    : undefined;
}

type ProseSeedCtx = {
  state: { append(key: "talk", value: { role: "system" | "user" | "assistant"; text: string }): Promise<void> };
  use: { plots: readonly { settle(input: null): Promise<unknown> }[] };
  show(block: BlockInput): Promise<void>;
};

export async function seedProseOpening(
  ctx: ProseSeedCtx,
  system: { role: "system"; text: string },
  chosen: Opening,
  learn: (news: string) => Promise<string>,
): Promise<null> {
  await ctx.state.append("talk", system);
  for (const keeper of ctx.use.plots) await keeper.settle(null);
  const news = '[event] {"reason":"start"}';
  const updates = await learn(news);
  await ctx.state.append("talk", { role: "user", text: updates ? `${news}\n\n[facts]\n${updates}` : news });
  await ctx.state.append("talk", { role: "assistant", text: chosen.text });
  await ctx.show({ type: "text", text: chosen.text });
  return null;
}
