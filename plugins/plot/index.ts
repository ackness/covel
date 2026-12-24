import { z } from "zod";
import { definePlugin, fail, view, type Ctx } from "#kernel";
import { facts } from "#contracts/facts";
import { plot } from "#contracts/plot";

const settings = z.object({
  points: z.array(
    z
      .strictObject({
        id: z.string(),
        /** What must have happened, in words. */
        when: z.string(),
        /** Shown to the player, under the name of its quest. Without a goal the point is a secret. */
        quest: z.string().optional(),
        goal: z.string().optional(),
        /** What the narrator brings into the next passage once this has happened. */
        tell: z.string().optional(),
        /** Points that must have happened before. */
        after: z.array(z.string()).default([]),
        /** Points that can no longer happen afterwards. */
        cancels: z.array(z.string()).default([]),
      })
      .refine((point) => (point.quest === undefined) === (point.goal === undefined), "quest and goal belong together"),
  ),
});
const state = {
  points: z.record(z.string(), z.enum(["done", "missed"])).default({}),
  /** Points the narrator has not been told about yet. */
  untold: z.array(z.string()).default([]),
};
type C = Ctx<{}, typeof state>;

/** The points that can happen now. */
async function open(ctx: C) {
  const { points } = settings.parse(ctx.settings);
  const known = await ctx.state.get("points");
  return points.filter((point) => !known[point.id] && point.after.every((id) => known[id] === "done"));
}

/**
 * What can happen in a story, once each: goals the player sees and events they do not. The narrator hears about a
 * secret only when it is due, so it cannot give it away.
 */
export const plotPlugin = definePlugin({ id: "official.plot", state })
  .provide(plot, {
    async happened({ id }, ctx) {
      const point = (await open(ctx)).find((point) => point.id === id);
      if (!point) throw fail("not_found", `${id} cannot happen now`);
      const known = await ctx.state.get("points");
      const missed = point.cancels.filter((other) => !known[other]).map((other) => [other, "missed" as const]);
      await ctx.state.set("points", { ...known, ...Object.fromEntries(missed), [id]: "done" });
      if (point.tell) await ctx.state.set("untold", [...(await ctx.state.get("untold")), id]);
      if (point.goal) await ctx.show({ type: "text", text: { key: "reached", values: { goal: point.goal } } });
      return null;
    },
  })
  .provide(facts, {
    async tell(_, ctx) {
      const untold = await ctx.state.get("untold");
      if (untold.length === 0) return "";
      await ctx.state.set("untold", []);
      const { points } = settings.parse(ctx.settings);
      return [ctx.t("bring"), ...points.filter(({ id }) => untold.includes(id)).map(({ tell }) => `- ${tell}`)].join("\n");
    },
    async check(_, ctx) {
      const points = await open(ctx);
      return points.length === 0 ? "" : [ctx.t("list"), ...points.map(({ id, when }) => `- ${id}: ${when}`)].join("\n");
    },
  })
  .provide(view, {
    async show(_, ctx) {
      const known = await ctx.state.get("points");
      const visible = settings.parse(ctx.settings).points.filter((point) => point.goal && point.after.every((id) => known[id] === "done"));
      return [...Map.groupBy(visible, (point) => point.quest!)].map(([quest, points]) => ({
        place: "panel" as const,
        block: {
          type: "card" as const,
          title: quest,
          rows: points.map(({ id, goal }) => ({ name: goal!, value: { key: known[id] ?? "open" } })),
        },
      }));
    },
  });
