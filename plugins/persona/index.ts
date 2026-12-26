import { z } from "zod";
import { definePlugin, view, type Ctx } from "#kernel";
import { facts } from "#contracts/facts";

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

type C = Ctx<{}, {}, typeof settings>;

function tellText(ctx: C): string {
  const { name, text } = ctx.settings;
  if (name && text) return ctx.t("tell_full", { name, text });
  if (name) return ctx.t("tell_name", { name });
  if (text) return ctx.t("tell_text", { text });
  return "";
}

/** Supplies a reusable player name and short profile for worlds without bespoke character creation. */
export default definePlugin({ id: "official.persona", settings })
  .provide(facts, {
    async tell(_, ctx): Promise<Record<string, string>> {
      const persona = tellText(ctx);
      return persona ? { persona } : {};
    },
    async check(_, ctx): Promise<string> {
      const { name, text } = ctx.settings;
      if (name && text) return `${name}: ${text}`;
      return name || text;
    },
  })
  .provide(view, {
    async show(_, ctx) {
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
