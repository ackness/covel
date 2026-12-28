import { z } from "zod";
import { definePlugin, every, view, type Ctx } from "#kernel";
import { character, persona } from "#contracts/character";
import { facts } from "#contracts/facts";

const uses = { characters: every(character) };
const settings = z.strictObject({
  name: z.string().trim().max(80).default("").describe("Player character name").meta({ player: true }),
  text: z
    .string()
    .trim()
    .max(600)
    .default("")
    .describe("Brief persona description (pronouns, appearance, role, or personality)")
    .meta({ player: true }),
});

type C = Ctx<typeof uses, {}, typeof settings>;

function tellText(ctx: C): string {
  const { name, text } = ctx.settings;
  if (name && text) return ctx.t("tell_full", { name, text });
  if (name) return ctx.t("tell_name", { name });
  if (text) return ctx.t("tell_text", { text });
  return "";
}

/** Supplies a reusable player name and short profile for worlds without bespoke character creation. */
export default definePlugin({ id: "official.persona", uses, settings })
  .provide(persona, {
    name: async (_, ctx) => (ctx.use.characters.length === 0 && ctx.settings.name ? ctx.settings.name : null),
  })
  .provide(facts, {
    async tell(_, ctx): Promise<Record<string, string>> {
      if (ctx.use.characters.length > 0) return {};
      const persona = tellText(ctx);
      return persona ? { persona } : {};
    },
    async check(_, ctx): Promise<string> {
      if (ctx.use.characters.length > 0) return "";
      const { name, text } = ctx.settings;
      if (name && text) return `${name}: ${text}`;
      return name || text;
    },
  })
  .provide(view, {
    async show(_, ctx) {
      if (ctx.use.characters.length > 0) return [];
      const { name, text } = ctx.settings;
      if (!name && !text) return [];
      return [
        {
          place: "panel" as const,
          block: {
            type: "card" as const,
            title: { key: "title" },
            ...(text ? { text } : {}),
            rows: name ? [{ name: { key: "settings.name" }, value: name }] : [],
          },
        },
      ];
    },
  });
