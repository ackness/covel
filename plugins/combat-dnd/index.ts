import { z } from "zod";
import { definePlugin, every, fail, kernel, main, view, type Ctx, type Text } from "#kernel";
import { character } from "#contracts/character";
import { combat, conditionSchema, encounter, onHitSchema } from "#contracts/combat";
import { facts } from "#contracts/facts";
import { health } from "#contracts/health";
import { diceSchema, items, parseDice } from "#contracts/items";
import { time } from "#contracts/time";

const ID = "official.combat-dnd";
const PLAYER_HP = 20;

const foeSettingSchema = z.strictObject({
  id: z.string().trim().min(1),
  name: z.string().trim().min(1),
  about: z.string().default(""),
  hp: z.int().min(1).max(200),
  ac: z.int().min(5).max(30).default(12),
  attack: z.int().min(-5).max(20).default(3),
  damage: diceSchema.default("1d6"),
  morale: z.int().min(0).max(200).optional(),
  initiative: z.int().min(-10).max(20).default(0),
  parley: z.boolean().default(true),
  onHit: onHitSchema.optional(),
});
const settings = z.strictObject({
  foes: z.array(foeSettingSchema).default([]).meta({ description: "Preset enemies for D&D-style encounters", grows: true }),
  attackAttr: z.string().trim().min(1).default("might"),
  armorAttr: z.string().trim().min(1).default("agility"),
  restAttr: z.string().trim().min(1).default("endurance"),
  parleyAttr: z.string().trim().min(1).default("presence"),
  hitDie: diceSchema.default("1d8"),
  hitDice: z.int().min(1).max(20).default(2),
  proficiency: z.int().min(0).max(6).default(2),
  downed: z.string().default(""),
});

const activeFoeSchema = z.object({
  id: z.string(), name: z.string(), hp: z.int(), maxHp: z.int(), ac: z.int(),
  attack: z.int(), damage: z.string(), morale: z.int().optional(),
  initiative: z.int(), parley: z.boolean(), onHit: onHitSchema.optional(),
  status: z.enum(["up", "down", "fled"]),
});
const fightSchema = z.object({
  round: z.int().min(1), playerInit: z.int(), hp: z.int(), maxHp: z.int(),
  foes: z.array(activeFoeSchema).min(1),
});

const uses = { kernel, health: every(health), items: every(items), character: every(character), time: every(time) };
const state = {
  fight: fightSchema.nullable().default(null),
  hitDice: z.int().min(0).nullable().default(null),
  conditions: z.array(conditionSchema).default([]),
};
type C = Ctx<typeof uses, typeof state, typeof settings>;

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const d = (ctx: C, sides: number) => 1 + Math.floor(ctx.random() * sides);
const fmtMod = (n: number) => (n >= 0 ? `+ ${n}` : `- ${-n}`);
const meanDice = (spec: string) => { const p = parseDice(spec); return p ? p.count * (p.sides + 1) / 2 + p.mod : 0; };

function rollDiceExpr(ctx: C, spec: string, crit = false, extra = 0): number {
  const p = parseDice(spec) ?? { count: 1, sides: 4, mod: 0 };
  let sum = p.mod + extra;
  for (let i = 0; i < p.count * (crit ? 2 : 1); i++) sum += d(ctx, p.sides);
  return Math.max(1, sum);
}

function rollAttack(ctx: C, bonus: number, ac: number, mode: "normal" | "adv" | "dis" = "normal") {
  const [a, b] = mode === "normal" ? [d(ctx, 20), 0] : [d(ctx, 20), d(ctx, 20)];
  const nat = mode === "adv" ? Math.max(a, b) : mode === "dis" ? Math.min(a, b) : a;
  const total = nat + bonus;
  const crit = nat === 20;
  return { nat, total, crit, hit: crit || (nat !== 1 && total >= ac) };
}

async function attrMod(ctx: C, id: string): Promise<number> {
  const attrs = await ctx.use.character[0]?.attributes(null);
  return attrs?.find((a) => same(a.id, id))?.mod ?? 0;
}

async function playerStats(ctx: C) {
  const [atkMod, armMod, carried] = await Promise.all([
    attrMod(ctx, ctx.settings.attackAttr),
    attrMod(ctx, ctx.settings.armorAttr),
    ctx.use.items[0]?.list(null).catch(() => []) ?? Promise.resolve([]),
  ]);
  const equipped = carried.filter((i) => i.equipped);
  const armor = Math.max(0, ...equipped.map((i) => i.effects?.armor ?? 0));
  const weapon = equipped.map((i) => i.effects?.damage).filter((s): s is string => Boolean(s)).sort((a, b) => meanDice(b) - meanDice(a))[0] ?? "1d4";
  return { atkMod, atkBonus: atkMod + ctx.settings.proficiency, ac: 10 + armMod + armor, weapon };
}

async function liveFight(ctx: C) {
  const fight = await ctx.state.get("fight");
  const kept = await ctx.use.health[0]?.get(null);
  if (!fight || !kept) return { fight, isKept: Boolean(kept) };
  return { fight: { ...fight, hp: Math.max(0, kept.now), maxHp: kept.max }, isKept: true };
}

async function finish(ctx: C, fight: z.infer<typeof fightSchema>, isKept: boolean, outcome: "won" | "downed" | "fled" | "parleyed") {
  if (isKept) await ctx.use.health[0]!.set({ now: Math.max(0, fight.hp) });
  await ctx.state.set("fight", null);
  await ctx.use.kernel.handoff({
    data: {
      reason: "combat", outcome,
      foes: fight.foes.map(({ name, status }) => ({ name, status })),
      playerHp: Math.max(0, fight.hp), playerMaxHp: fight.maxHp,
      ...(outcome === "downed" && ctx.settings.downed ? { downed: ctx.settings.downed } : {}),
    },
  });
}

async function round(ctx: C, action: "attack" | "defend" | "flee", targetId?: string): Promise<null> {
  const { fight, isKept } = await liveFight(ctx);
  if (!fight) throw fail("not_allowed", "There is no fight");
  const standing = () => fight.foes.filter((f) => f.status === "up");
  const target = targetId ? standing().find((f) => f.id === targetId) : standing()[0];
  if (action === "attack" && !target) throw fail("not_found", `No standing enemy ${targetId ?? ""}`);
  const stats = await playerStats(ctx);

  const lines: Text[] = [];
  let outcome: "won" | "downed" | "fled" | undefined;
  const foeStrike = (foe: z.infer<typeof activeFoeSchema>) => {
    const roll = rollAttack(ctx, foe.attack, stats.ac, action === "defend" ? "dis" : "normal");
    const vals = { enemy: foe.name, nat: roll.nat, mod: fmtMod(foe.attack), total: roll.total, ac: stats.ac };
    if (!roll.hit) { lines.push({ key: "foe_miss", values: vals }); return; }
    const dmg = rollDiceExpr(ctx, foe.damage, roll.crit);
    fight.hp = Math.max(0, fight.hp - dmg);
    lines.push({ key: roll.crit ? "foe_crit" : "foe_hit", values: { ...vals, damage: dmg } });
    if (fight.hp === 0) outcome = "downed";
  };

  const faster = standing().filter((f) => f.initiative > fight.playerInit);
  const slower = standing().filter((f) => f.initiative <= fight.playerInit);
  for (const foe of faster) if (!outcome) foeStrike(foe);

  if (!outcome) {
    if (action === "flee") {
      if (d(ctx, 2) === 2) { outcome = "fled"; lines.push({ key: "escaped" }); }
      else lines.push({ key: "stuck" });
    } else if (action === "defend") {
      lines.push({ key: "defended" });
    } else if (target) {
      const roll = rollAttack(ctx, stats.atkBonus, target.ac);
      const vals = { enemy: target.name, nat: roll.nat, mod: fmtMod(stats.atkBonus), total: roll.total, ac: target.ac };
      if (!roll.hit) {
        lines.push({ key: "player_miss", values: vals });
      } else {
        const dmg = rollDiceExpr(ctx, stats.weapon, roll.crit, stats.atkMod);
        target.hp = Math.max(0, target.hp - dmg);
        lines.push({ key: roll.crit ? "player_crit" : "player_hit", values: { ...vals, damage: dmg } });
        if (target.hp === 0) {
          target.status = "down";
          lines.push({ key: "foe_down", values: { enemy: target.name } });
          if (standing().length === 0) outcome = "won";
        }
      }
    }
  }

  for (const foe of slower) if (!outcome && foe.status === "up") foeStrike(foe);
  for (const text of lines) await ctx.show({ type: "text", text });
  if (outcome) { await finish(ctx, fight, isKept, outcome); return null; }
  fight.round += 1;
  if (isKept) await ctx.use.health[0]!.set({ now: Math.max(0, fight.hp) });
  await ctx.state.set("fight", fight);
  return null;
}

/** D&D-style multi-enemy encounter plugin behind combat@1. */
export default definePlugin({ id: ID, uses, state, settings })
  .provide(combat, {
    async start(input, ctx) {
      if (await ctx.state.get("fight")) throw fail("conflict", "A fight is already going on");
      const rawFoes = input.enemies ?? [{
        name: input.enemy, ac: input.ac, damage: input.damage, morale: input.morale,
        initiative: input.initiative, parley: input.parley, onHit: input.onHit,
      }];
      const playerInit = d(ctx, 20) + (await attrMod(ctx, ctx.settings.armorAttr));
      const kept = await ctx.use.health[0]?.get(null);
      const foes = rawFoes.map((entry, idx) => {
        const preset = ctx.settings.foes.find((f) => same(f.id, entry.name) || same(f.name, entry.name));
        const hp = entry.hp ?? preset?.hp ?? input.hp;
        return {
          id: `foe-${idx + 1}`, name: preset?.name ?? entry.name, hp, maxHp: hp,
          ac: entry.ac ?? preset?.ac ?? 12, attack: entry.attack ?? preset?.attack ?? input.attack,
          damage: entry.damage ?? preset?.damage ?? "1d6", morale: entry.morale ?? preset?.morale,
          initiative: d(ctx, 20) + (entry.initiative ?? preset?.initiative ?? 0),
          parley: entry.parley ?? preset?.parley ?? true, onHit: entry.onHit ?? preset?.onHit, status: "up" as const,
        };
      }).sort((a, b) => b.initiative - a.initiative);
      await ctx.state.set("fight", { round: 1, playerInit, hp: kept?.now ?? PLAYER_HP, maxHp: kept?.max ?? PLAYER_HP, foes });
      return ctx.use.kernel.handoff({ to: ID, data: null });
    },
    attack: (input, ctx) => round(ctx, "attack", input?.target),
    defend: (_, ctx) => round(ctx, "defend"),
    flee: (_, ctx) => round(ctx, "flee"),
  })
  .provide(encounter, {
    parley: async () => { throw fail("unavailable", "Parley not enabled yet"); },
    rest: async () => { throw fail("unavailable", "Rest not enabled yet"); },
  })
  .provide(facts, {
    tell: async () => ({}),
    async check(_, ctx) {
      const list = ctx.settings.foes;
      return list.length === 0 ? "" : { rules: [ctx.t("foes_list"), ...list.map((f) => `- ${f.id}: ${f.name} (HP ${f.hp}, AC ${f.ac})${f.about ? ` - ${f.about}` : ""}`)].join("\n"), current: "" };
    },
  })
  .provide(main, {
    respond: async (_, ctx) => { await ctx.show({ type: "text", text: { key: "choose" } }); return null; },
    async takeOver(_, ctx) {
      const fight = await ctx.state.get("fight");
      if (fight) {
        const order = [{ name: ctx.t("you"), init: fight.playerInit }, ...fight.foes.map((f) => ({ name: f.name, init: f.initiative }))]
          .sort((a, b) => b.init - a.init).map((e) => `${e.name} (${e.init})`).join(", ");
        await ctx.show({ type: "text", text: { key: "begins", values: { foes: fight.foes.map((f) => f.name).join(", "), order } } });
      }
      return null;
    },
  })
  .provide(view, {
    async show(_, ctx) {
      const { fight } = await liveFight(ctx);
      if (!fight) return [];
      const { ac } = await playerStats(ctx);
      const standing = fight.foes.filter((f) => f.status === "up");
      const attacks = standing.map((f) => ({
        label: standing.length > 1 ? { key: "attack_target", values: { enemy: f.name } } : { key: "attack" },
        call: "combat@1/attack", input: { target: f.id },
      }));
      return [
        {
          place: "focus" as const,
          block: {
            type: "card" as const,
            title: { key: "fight", values: { round: fight.round } },
            rows: [
              { name: { key: "you" }, value: `${fight.hp}/${fight.maxHp} (AC ${ac})`, share: fight.maxHp > 0 ? fight.hp / fight.maxHp : 0 },
              ...fight.foes.map((f) => ({
                name: f.name,
                value: f.status === "up" ? `${f.hp}/${f.maxHp} (AC ${f.ac})` : { key: `status_${f.status}` },
                share: f.maxHp > 0 ? f.hp / f.maxHp : 0,
              })),
            ],
          },
        },
        {
          place: "focus" as const,
          block: { type: "choices" as const, options: [...attacks, { label: { key: "defend" }, call: "combat@1/defend", input: null }, { label: { key: "flee" }, call: "combat@1/flee", input: null }] },
        },
      ];
    },
  });
