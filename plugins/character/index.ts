import { z } from "zod";
import { definePlugin, every, fail, kernel, main, view, type Block, type Ctx } from "#kernel";
import { character } from "#contracts/character";
import { facts } from "#contracts/facts";
import { items } from "#contracts/items";

const optionSchema = z.strictObject({
  id: z.string().describe("Unique across all questions"),
  name: z.string(),
  about: z.string().default("").describe("For the player, and for whoever judges what the character can do"),
  tell: z.string().default("").describe("More, only for the narrator"),
  items: z.array(z.strictObject({ name: z.string(), about: z.string().default(""), count: z.int().min(1).default(1) })).default([]).describe("Belongings gained when chosen"),
});
const questionSchema = z.strictObject({ id: z.string(), title: z.string(), options: z.array(optionSchema).min(1) });
const settings = z.strictObject({ questions: z.array(questionSchema).default([]).describe("Asked in order before the story begins") }).refine(
  ({ questions }) => {
    const ids = questions.flatMap(({ options }) => options.map(({ id }) => id));
    return new Set(ids).size === ids.length;
  },
  "two options have the same id",
);

const uses = { kernel, items: every(items) };
const state = {
  /** The answers so far, in the order of the questions; null when nobody was asked. */
  chosen: z.array(z.string()).nullable().default(null),
  /** What the player says about their character; with it the story begins. */
  words: z.string().nullable().default(null),
  told: z.boolean().default(false),
};
type C = Ctx<typeof uses, typeof state, typeof settings>;

const line = (title: string, { name, about }: z.infer<typeof optionSchema>) => `- ${title}: ${name}${about && ` (${about})`}`;

/** What was answered, and the question that is open. */
async function current(ctx: C) {
  const { questions } = ctx.settings;
  const asked = await ctx.state.get("chosen");
  const chosen = asked ?? [];
  const answers = chosen.map((id, i) => ({ title: questions[i]!.title, option: questions[i]!.options.find((option) => option.id === id)! }));
  return { asked: asked !== null, chosen, answers, open: asked ? questions[chosen.length] : undefined, words: await ctx.state.get("words") };
}

/** Asks what the world wants to know about the player's character and then lets the story begin. */
export const characterPlugin = definePlugin({ id: "official.character", uses, state, settings })
  .provide(main, {
    async takeOver(_, ctx) {
      await ctx.state.set("chosen", []);
      const { open } = await current(ctx);
      await ctx.show({ type: "text", text: { key: open ? "begin" : "describe" } });
      return null;
    },
    async respond({ text }, ctx) {
      if ((await current(ctx)).open) {
        await ctx.show({ type: "text", text: { key: "choose" } });
        return null;
      }
      await ctx.state.set("words", text);
      return ctx.use.kernel.handoff({ data: { reason: "start" } });
    },
  })
  .provide(character, {
    async choose({ option: id }, ctx) {
      const { chosen, open } = await current(ctx);
      const option = open?.options.find((option) => option.id === id);
      if (!open || !option) throw fail("not_allowed", `${id} answers no open question`);
      await ctx.state.set("chosen", [...chosen, id]);
      await ctx.show({ type: "text", text: { key: "chosen", values: { title: open.title, name: option.name } } });
      for (const keeper of ctx.use.items) for (const item of option.items) await keeper.gain(item);
      if (!(await current(ctx)).open) await ctx.show({ type: "text", text: { key: "describe" } });
      return null;
    },
  })
  .provide(facts, {
    async tell(_, ctx) {
      const { answers, words } = await current(ctx);
      if (words === null || (await ctx.state.get("told"))) return "";
      await ctx.state.set("told", true);
      const list = answers.map(({ title, option }) => `${line(title, option)}${option.tell && `. ${option.tell}`}`).join("\n");
      return ctx.t("tell", { list, words: JSON.stringify(words) });
    },
    async check(_, ctx) {
      const { answers } = await current(ctx);
      return answers.length === 0 ? "" : [ctx.t("list"), ...answers.map(({ title, option }) => line(title, option))].join("\n");
    },
  })
  .provide(view, {
    async show(_, ctx) {
      const { asked, answers, open, words } = await current(ctx);
      if (!asked) return [];
      const at = (place: "focus" | "ideas", block: Block) => ({ place, block });
      if (open)
        return [
          at("focus", { type: "card", title: open.title, rows: open.options.map(({ name, about }) => ({ name, value: about })) }),
          at("focus", { type: "choices", options: open.options.map(({ id, name }) => ({ label: name, call: "character@1/choose", input: { option: id } })) }),
        ];
      if (words === null) return [at("ideas", { type: "choices", options: [{ label: { key: "nothing" }, call: "main@1/respond", input: { text: ctx.t("nothing") } }] })];
      const rows = answers.map(({ title, option }) => ({ name: title, value: option.name }));
      return [{ place: "panel" as const, block: { type: "card" as const, title: { key: "title" }, text: words, rows } }];
    },
  });
