import { z } from "zod";
import { definePlugin, every, fail, kernel, main, view, type Ctx, type Text } from "#kernel";
import { activity } from "#contracts/activity";
import { combat } from "#contracts/combat";
import { health } from "#contracts/health";

const ID = "official.combat";
/** For worlds that do not count health; every fight starts afresh then. */
const PLAYER_HP = 20;

const uses = { kernel, health: every(health) };
const state = {
  fight: z
    .object({
      enemy: z.string(),
      enemyHp: z.int(),
      enemyMaxHp: z.int(),
      enemyAttack: z.int(),
      hp: z.int(),
      maxHp: z.int(),
    })
    .nullable()
    .default(null),
};
type C = Ctx<typeof uses, typeof state>;

/** The world may keep the health of the player beyond this fight; then only that number counts. */
async function current(ctx: C) {
  const fight = await ctx.state.get("fight");
  const kept = await ctx.use.health[0]?.get(null);
  if (!fight || !kept) return { fight, isKept: Boolean(kept) };
  return { fight: { ...fight, hp: Math.max(1, kept.now), maxHp: kept.max }, isKept: true };
}

const roll = (ctx: C, highest: number) => 1 + Math.floor(ctx.random() * highest);

/** One round: the player deals `damage`, then the enemy hits back if it still stands. */
async function round(ctx: C, action: "attack" | "defend" | "flee"): Promise<null> {
  const { fight, isKept } = await current(ctx);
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
  // Whoever loses a fight is beaten, not dead: what follows is up to the story.
  if (isKept) await ctx.use.health[0]!.set({ now: Math.max(1, fight.hp) });
  await ctx.state.set("fight", outcome ? null : fight);
  if (outcome)
    await ctx.use.kernel.handoff({
      data: { reason: "combat", enemy: fight.enemy, outcome, playerHp: Math.max(1, fight.hp), playerMaxHp: fight.maxHp },
    });
  return null;
}

/** A turn-based fight that never asks a model. */
export default definePlugin({ id: ID, uses, state })
  .provide(combat, {
    async start({ enemy, hp, attack }, ctx) {
      if (await ctx.state.get("fight")) throw fail("conflict", "A fight is already going on");
      await ctx.state.set("fight", { enemy, enemyHp: hp, enemyMaxHp: hp, enemyAttack: attack, hp: PLAYER_HP, maxHp: PLAYER_HP });
      return ctx.use.kernel.handoff({ to: ID, data: null });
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
  .provide(activity, {
    locked: async (_, ctx) => ((await ctx.state.get("fight")) ? { locked: true, reason: "Finish the fight first" } : { locked: false }),
  })
  .provide(view, {
    async show(_, ctx) {
      const { fight } = await current(ctx);
      if (!fight) return [];
      const option = (method: "attack" | "defend" | "flee") => ({
        label: { key: method },
        call: `combat@1/${method}`,
        input: null,
      });
      return [
        {
          place: "focus" as const,
          block: {
            type: "card" as const,
            title: { key: "fight" },
            rows: [
              { name: { key: "you" }, value: `${fight.hp}/${fight.maxHp}`, share: fight.hp / fight.maxHp },
              { name: fight.enemy, value: `${fight.enemyHp}/${fight.enemyMaxHp}`, share: fight.enemyHp / fight.enemyMaxHp },
            ],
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
