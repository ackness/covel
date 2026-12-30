import { z } from "zod";
import { definePlugin, every, view, type Text } from "#kernel";
import { model } from "#contracts/model";
import { review } from "#contracts/review";

const COUNT = 3;
const MAX_KNOWN_CHARS = 1800;

function briefText(text: Text | undefined, max = 100): string {
  if (!text) return "";
  const raw = typeof text === "string" ? text : text.values ? `${text.key}(${Object.values(text.values).join(",")})` : text.key;
  const clean = raw.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 3)}...` : clean;
}

function summarizeCards(cards: readonly { title: Text; text?: Text; rows?: readonly { name: Text; value: Text }[] }[]): string {
  const lines: string[] = [];
  let len = 0;
  for (const card of cards) {
    const title = briefText(card.title, 40);
    const parts: string[] = [];
    if (card.text) parts.push(briefText(card.text, 120));
    for (const row of (card.rows ?? []).slice(0, 8)) parts.push(`${briefText(row.name, 32)}=${briefText(row.value, 60)}`);
    if (!parts.length) continue;
    const line = `${title}: ${parts.join("; ")}`;
    if (len + line.length > MAX_KNOWN_CHARS) break;
    lines.push(line);
    len += line.length + 1;
  }
  return lines.join("\n");
}

/**
 * Ideas for what to do next, for players who do not know what is possible. They are asked for with nothing but what
 * the player has read and can see, so they cannot give a secret away.
 */
export default definePlugin({
  id: "official.guide",
  uses: { model, views: every(view) },
  state: { ideas: z.array(z.string()).default([]) },
})
  .provide(review, {
    async review({ news, story }, ctx) {
      // What the game reported may hold more than the narrator told of it.
      const said = news.startsWith("[player]") || news.startsWith("[gm]") ? `${news}\n\n` : "";
      const language = new Intl.DisplayNames("en", { type: "language" }).of(ctx.language) ?? ctx.language;
      // Without new ideas the old ones have to go, they belong to another moment.
      let text = "";
      try {
        const seen = (await Promise.all(ctx.use.views.map((shown) => shown.show(null)))).flat().map(({ block }) => block);
        const known = summarizeCards(seen.filter((block) => block.type === "card"));
        const answer = await ctx.use.model.text({
          purpose: "suggest",
          messages: [
            { role: "system", text: ctx.t("rules", { language, count: COUNT }) },
            { role: "user", text: `${known ? `[known]\n${known}\n\n` : ""}[passage]\n${said}[narrator] ${story}` },
          ],
        });
        text = answer.text;
      } catch (error) {
        if (ctx.signal.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
        await ctx.state.set("ideas", []);
        return null;
      }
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
