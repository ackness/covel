import { z } from "zod";
import { definePlugin, every, view } from "#kernel";
import { model } from "#contracts/model";
import { review } from "#contracts/review";

const COUNT = 3;

/**
 * Ideas for what to do next, for players who do not know what is possible. They are asked for with nothing but what
 * the player has read and can see, so they cannot give a secret away.
 */
export const guide = definePlugin({
  id: "official.guide",
  uses: { model, views: every(view) },
  state: { ideas: z.array(z.string()).default([]) },
})
  .provide(review, {
    async review({ news, story }, ctx) {
      const seen = (await Promise.all(ctx.use.views.map((shown) => shown.show(null)))).flat().map(({ block }) => block);
      const cards = seen.filter((block) => block.type === "card");
      // Long texts such as old notes would only make every request longer.
      const known = JSON.stringify(cards, (_, value) => (typeof value === "string" ? value.slice(0, 500) : value));
      // What the game reported may hold more than the narrator told of it.
      const said = news.startsWith("[player]") ? `${news}\n\n` : "";
      const language = new Intl.DisplayNames("en", { type: "language" }).of(ctx.language) ?? ctx.language;
      // Without new ideas the old ones have to go, they belong to another moment.
      const text = await ctx.use.model
        .text({
          purpose: "suggest",
          messages: [
            { role: "system", text: ctx.t("rules", { language, count: COUNT }) },
            { role: "user", text: `[known]\n${known}\n\n[passage]\n${said}[narrator] ${story}` },
          ],
        })
        .then((answer) => answer.text, () => "");
      const lines = text.split("\n").map((line) => line.replace(/^\s*([-*]|\d+[.)])\s*/, "").trim());
      await ctx.state.set("ideas", lines.filter(Boolean).slice(0, COUNT));
      return null;
    },
  })
  .provide(view, {
    async show(_, ctx) {
      const ideas = await ctx.state.get("ideas");
      if (ideas.length === 0) return [];
      const options = ideas.map((text) => ({ label: text, call: "main@1/respond", input: { text } }));
      return [{ place: "ideas" as const, block: { type: "choices" as const, options } }];
    },
  });
