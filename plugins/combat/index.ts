import { z } from "zod";
import { definePlugin, fail, kernel, main, view, type Ctx, type Text } from "#kernel";
import { combat } from "#contracts/combat";

const ID = "official.combat";
const PLAYER_HP = 20;

const uses = { kernel };
const state = {
  fight: z
    .object({
      enemy: z.string(),
      enemyHp: z.int(),
      enemyMaxHp: z.int(),
      enemyAttack: z.int(),
      hp: z.int(),
    })
    .nullable()
    .default(null),
};
type C = Ctx<typeof uses, typeof state>;

const roll = (ctx: C, highest: number) => 1 + Math.floor(ctx.random() * highest);

/** One round: the player deals `damage`, then the enemy hits back if it still stands. */
async function round(ctx: C, action: "attack" | "defend" | "flee"): Promise<null> {
  const fight = await ctx.state.get("fight");
  if (!fight) throw fail("not_allowed", "There is no fight");

  const lines: Text[] = [];
  let outcome: "won" | "lost" | "fled" | undefined;
  if (action === "flee") {
    if (roll(ctx, 2) === 2) outcome = "fled";
    lines.push({ key: outcome ? "escaped" : "stuck" });
  } else {
    const damage = action === "attack" ? 1 + roll(ctx, 6) : roll(ctx, 2);
    fight.enemyHp = Math.max(0, fight.enemyHp - damage);
    lines.push({ key: "hit", values: { enemy: fight.enemy, damage } });
    if (fight.enemyHp === 0) outcome = "won";
  }
  if (!outcome) {
    const hit = roll(ctx, fight.enemyAttack);
    const taken = action === "defend" ? Math.floor(hit / 2) : hit;
    fight.hp = Math.max(0, fight.hp - taken);
    lines.push({ key: "taken", values: { enemy: fight.enemy, damage: taken } });
    if (fight.hp === 0) outcome = "lost";
  }

  for (const text of lines) await ctx.show({ type: "text", text });
  await ctx.state.set("fight", outcome ? null : fight);
  if (outcome)
    await ctx.use.kernel.handoff({
      data: { reason: "combat", enemy: fight.enemy, outcome, playerHp: fight.hp, playerMaxHp: PLAYER_HP },
    });
  return null;
}

/** A turn-based fight that never asks a model. */
export const combatPlugin = definePlugin({ id: ID, uses, state })
  .provide(combat, {
    async start({ enemy, hp, attack }, ctx) {
      if (await ctx.state.get("fight")) throw fail("conflict", "A fight is already going on");
      await ctx.state.set("fight", { enemy, enemyHp: hp, enemyMaxHp: hp, enemyAttack: attack, hp: PLAYER_HP });
      await ctx.use.kernel.handoff({ to: ID, data: null });
      return { started: true as const };
    },
    attack: (_, ctx) => round(ctx, "attack"),
    defend: (_, ctx) => round(ctx, "defend"),
    flee: (_, ctx) => round(ctx, "flee"),
  })
  .provide(main, {
    async respond(_, ctx) {
      await ctx.show({ type: "text", text: { key: "choose" } });
      return null;
    },
    async takeOver(_, ctx) {
      const fight = await ctx.state.get("fight");
      if (fight) await ctx.show({ type: "text", text: { key: "begins", values: { enemy: fight.enemy } } });
      return null;
    },
  })
  .provide(view, {
    async show(_, ctx) {
      const fight = await ctx.state.get("fight");
      if (!fight) return [];
      const option = (method: "attack" | "defend" | "flee") => ({
        label: { key: method },
        call: `combat@1/${method}`,
        input: null,
      });
      return [
        {
          place: "panel" as const,
          block: {
            type: "card" as const,
            title: { key: "fight" },
            rows: [
              [{ key: "you" }, `${fight.hp}/${PLAYER_HP}`],
              [fight.enemy, `${fight.enemyHp}/${fight.enemyMaxHp}`],
            ] as [Text, Text][],
          },
        },
        {
          place: "focus" as const,
          block: {
            type: "choices" as const,
            options: [option("attack"), option("defend"), option("flee")],
          },
        },
      ];
    },
  });
