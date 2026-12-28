import { z } from "zod";
import { definePlugin, every, fail, kernel, main, toFailure, view, type Block, type Ctx, type Text } from "#kernel";
import { activity, requireUnlocked } from "#contracts/activity";
import { agent, clipText, MAX_CONTEXT, MAX_QUESTION, MAX_QUESTIONS, type AgentVerdict } from "#contracts/agent";
import { character } from "#contracts/character";
import { combat, conditionSchema, encounter, onHitSchema, type Condition } from "#contracts/combat";
import { facts } from "#contracts/facts";
import { health } from "#contracts/health";
import { diceSchema, items, parseDice } from "#contracts/items";
import { time } from "#contracts/time";
import { readValues, values } from "#contracts/values";
import { formatWatchLine, signals, watch, type WatchRecord } from "#contracts/watch";

const ID = "official.combat-dnd";
const PLAYER_HP = 20;
const COMBAT_WATCH = { poisoned: "combat-poisoned", frightened: "combat-frightened" } as const;

const foeSettingSchema = z.strictObject({
  id: z.string().trim().min(1), name: z.string().trim().min(1), about: z.string().default(""),
  hp: z.int().min(1).max(200), ac: z.int().min(5).max(30).default(12), attack: z.int().min(-5).max(20).default(3),
  damage: diceSchema.default("1d6"), morale: z.int().min(0).max(200).optional(),
  initiative: z.int().min(-10).max(20).default(0), parley: z.boolean().default(true), onHit: onHitSchema.optional(),
});
const settings = z.strictObject({
  foes: z.array(foeSettingSchema).default([]).meta({ description: "Preset enemies for D&D-style encounters", grows: true }),
  attackAttrs: z.array(z.string().trim().min(1)).min(1).default(["might", "agility"]),
  armorAttr: z.string().trim().min(1).default("agility"),
  restAttr: z.string().trim().min(1).default("endurance"),
  parleyAttr: z.string().trim().min(1).default("presence"),
  hitDie: diceSchema.default("1d8"), hitDice: z.int().min(1).max(20).default(2),
  proficiency: z.int().min(0).max(6).default(2), downed: z.string().default(""),
  shortRestParts: z.int().min(0).max(4).default(0).describe("Optional time parts advanced by a short rest"),
  restPlaces: z.array(z.string().trim().min(1)).default([]).describe("Optional scene place ids where a player long rest is allowed"),
});

const activeFoeSchema = z.object({
  id: z.string(), name: z.string(), hp: z.int(), maxHp: z.int(), ac: z.int(),
  attack: z.int(), damage: z.string(), morale: z.int().optional(),
  initiative: z.int(), parley: z.boolean(), onHit: onHitSchema.optional(),
  status: z.enum(["up", "down", "fled"]),
});
const edgeSchema = z.enum(["normal", "adv", "dis", "blocked"]);
const tacticsSchema = z.object({
  blockedWeapons: z.array(z.strictObject({ id: z.string(), reason: z.string() })).default([]),
  attackEdge: edgeSchema.default("normal"),
  foeEdges: z.record(z.string(), edgeSchema).optional(),
  note: z.string().optional(),
});
const fightSchema = z.object({
  round: z.int().min(1), playerInit: z.int(), hp: z.int(), maxHp: z.int(),
  foes: z.array(activeFoeSchema).min(1),
  conditions: z.array(z.object({ name: conditionSchema, rounds: z.int().min(1), persists: z.boolean().optional() })).default([]),
  tactics: tacticsSchema.optional(),
});

const uses = { kernel, health: every(health), items: every(items), character: every(character), time: every(time), providers: every(values), activities: every(activity), agents: every(agent), watches: every(watch) };
const state = {
  fight: fightSchema.nullable().default(null),
  hitDice: z.int().min(0).nullable().default(null),
  conditions: z.array(conditionSchema).default([]),
};
type C = Ctx<typeof uses, typeof state, typeof settings>;
type Attr = { id: string; name: string; mod: number };

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const d = (ctx: C, sides: number) => 1 + Math.floor(ctx.random() * sides);
const fmtMod = (n: number) => (n >= 0 ? `+ ${n}` : `- ${-n}`);
const meanDice = (spec: string) => { const p = parseDice(spec); return p ? p.count * (p.sides + 1) / 2 + p.mod : 0; };
const modOf = (attrs: Attr[], id: string) => attrs.find((a) => same(a.id, id))?.mod ?? 0;
const attrName = (attrs: Attr[], id: string) => attrs.find((a) => same(a.id, id))?.name ?? id;
const loadAttrs = async (ctx: C): Promise<Attr[]> => (await ctx.use.character[0]?.attributes(null)) ?? [];
const parseEdge = (c?: string | null): z.infer<typeof edgeSchema> => (c === "adv" || c === "dis" || c === "blocked" ? c : "normal");
const foeEdgeOf = (t: z.infer<typeof tacticsSchema> | undefined, id: string) => t?.foeEdges?.[id] ?? t?.attackEdge ?? "normal";
const fmtConds = (ctx: C, names: z.infer<typeof conditionSchema>[]) => names.map((c) => ctx.t(`cond_${c}`)).join(", ");
const isCombatWatch = (id: string) => id === COMBAT_WATCH.poisoned || id === COMBAT_WATCH.frightened;
const restWatches = (ctx: C) => (ctx.use.watches[0] ? ctx.use.watches[0].list({ scope: "player" }) : Promise.resolve([] as WatchRecord[]));
const hasWatchRest = (ctx: C, watches: readonly WatchRecord[]) => ctx.use.agents.length > 0 && watches.some((w) => !isCombatWatch(w.id) && Boolean(w.endWhen));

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

async function playerStats(ctx: C) {
  const [attrs, carried] = await Promise.all([
    loadAttrs(ctx),
    ctx.use.items[0] ? ctx.use.items[0].list(null) : Promise.resolve([]),
  ]);
  const atkMod = Math.max(...ctx.settings.attackAttrs.map((id) => modOf(attrs, id)));
  const equipped = carried.filter((i) => i.equipped);
  const armor = Math.max(0, ...equipped.map((i) => i.effects?.armor ?? 0));
  const weapons = equipped.filter((i) => Boolean(i.effects?.damage)).sort((a, b) => meanDice(b.effects!.damage!) - meanDice(a.effects!.damage!));
  const weapon = weapons[0]?.effects?.damage ?? "1d4";
  return { attrs, atkMod, atkBonus: atkMod + ctx.settings.proficiency, ac: 10 + modOf(attrs, ctx.settings.armorAttr) + armor, weapon, weapons };
}

async function lingeringConds(ctx: C): Promise<Condition[]> {
  const local = await ctx.state.get("conditions");
  const watchSvc = ctx.use.watches[0];
  if (!watchSvc) return local;
  const ids = new Set((await watchSvc.list({})).map((w) => w.id));
  const fromWatch = (["poisoned", "frightened"] as const).filter((c) => ids.has(COMBAT_WATCH[c]));
  return [...new Set([...fromWatch, ...local])];
}

async function syncLingering(ctx: C, next: Condition[]): Promise<void> {
  const watchSvc = ctx.use.watches[0];
  if (!watchSvc) { await ctx.state.set("conditions", next); return; }
  const ids = new Set((await watchSvc.list({})).map((w) => w.id));
  const fallback: Condition[] = [];
  for (const name of ["poisoned", "frightened"] as const) {
    const id = COMBAT_WATCH[name];
    if (next.includes(name) && !ids.has(id)) {
      try {
        await watchSvc.publish({ id, target: "player", state: ctx.t(`watch_${name}_state`), impact: ctx.t(`watch_${name}_impact`), endWhen: ctx.t(`watch_${name}_end`) });
      } catch (err) {
        if (toFailure(err).code === "conflict") fallback.push(name);
        else throw err;
      }
    } else if (!next.includes(name) && ids.has(id)) {
      await watchSvc.resolve({ id, outcome: "cleared", reason: ctx.t("watch_cleared") });
    }
  }
  const prevLocal = await ctx.state.get("conditions");
  if (fallback.length > 0 || prevLocal.length > 0) await ctx.state.set("conditions", fallback);
}

async function relevantCombatWatches(ctx: C, fight: z.infer<typeof fightSchema>): Promise<WatchRecord[]> {
  const watchSvc = ctx.use.watches[0];
  if (!watchSvc) return [];
  const extra = fight.foes.filter((f) => f.status === "up").map((f) => f.name.trim()).filter((n) => n.length > 0 && n.length <= 80).slice(0, 24);
  const rel = await watchSvc.list({ scope: "player", ...(extra.length ? { extra } : {}) });
  const has = (name: Condition) => fight.conditions.some((c) => c.name === name);
  const owned = (w: WatchRecord) =>
    (w.id === COMBAT_WATCH.poisoned && has("poisoned")) || (w.id === COMBAT_WATCH.frightened && has("frightened"));
  return rel.every(owned) ? [] : rel;
}

async function evaluateTactics(ctx: C, stats: Awaited<ReturnType<typeof playerStats>>, fight: z.infer<typeof fightSchema>): Promise<z.infer<typeof tacticsSchema> | undefined> {
  const evaluator = ctx.use.agents[0];
  if (!evaluator) return undefined;
  const rel = await relevantCombatWatches(ctx, fight);
  if (rel.length === 0) return undefined;
  const lines = rel.map(formatWatchLine);
  const standing = fight.foes.filter((f) => f.status === "up");
  const perFoe = standing.length > 1;
  const edgeChoices = ["normal", "adv", "dis", "blocked"];
  const questions = [
    ...(perFoe
      ? standing.map((f, idx) => ({ id: `f${idx}`, question: clipText(ctx.t("tactics_foe_edge_q", { enemy: clipText(f.name, 80) }), MAX_QUESTION), choices: edgeChoices }))
      : [{ id: "attack_edge", question: clipText(ctx.t("tactics_edge_q"), MAX_QUESTION), choices: edgeChoices }]),
    ...stats.weapons.map((w, idx) => ({
      id: `w${idx}`,
      question: clipText(ctx.t("tactics_weapon_q", { name: clipText(w.name, 80), about: clipText(w.about || w.slot || "-", 160) }), MAX_QUESTION),
      choices: ["usable", "blocked"],
    })),
  ];
  const state = { weapons: stats.weapons.map((w) => ({ id: w.id, name: clipText(w.name, 80), about: clipText(w.about, 160), damage: w.effects?.damage })), activeStates: lines };
  const verdicts: AgentVerdict[] = [];
  for (let i = 0; i < questions.length; i += MAX_QUESTIONS) {
    verdicts.push(...(await evaluator.judge({ role: ctx.t("tactics_role"), evidence: { state, context: clipText(lines.join("\n"), MAX_CONTEXT) }, questions: questions.slice(i, i + MAX_QUESTIONS), purpose: "judge" })));
  }
  const byId = new Map(verdicts.map((v) => [v.id, v]));
  const foeEdges = perFoe ? Object.fromEntries(standing.map((f, idx) => [f.id, parseEdge(byId.get(`f${idx}`)?.choice)])) : undefined;
  const edgeV = perFoe ? undefined : byId.get("attack_edge");
  const attackEdge = foeEdges ? (Object.values(foeEdges).every((e) => e === "blocked") ? "blocked" : "normal") : parseEdge(edgeV?.choice);
  const blockedWeapons = stats.weapons.flatMap((w, idx) => {
    const v = byId.get(`w${idx}`);
    return v?.choice === "blocked" ? [{ id: w.id, reason: v.reason || ctx.t("weapon_blocked_default") }] : [];
  });
  const edgeNotes = perFoe
    ? standing.flatMap((f, idx) => { const e = foeEdges![f.id]!, r = byId.get(`f${idx}`)?.reason; return e !== "normal" ? [`${f.name}: ${r || (e === "blocked" ? ctx.t("attack_blocked_default") : e)}`] : []; })
    : attackEdge !== "normal" ? [edgeV?.reason || (attackEdge === "blocked" ? ctx.t("attack_blocked_default") : "")] : [];
  const note = [...edgeNotes, ...blockedWeapons.map((b) => `${stats.weapons.find((w) => w.id === b.id)?.name ?? b.id}: ${b.reason}`)].filter(Boolean).join("; ") || undefined;
  return { blockedWeapons, attackEdge, ...(foeEdges ? { foeEdges } : {}), ...(note ? { note } : {}) };
}

async function liveFight(ctx: C) {
  const [fight, kept] = await Promise.all([ctx.state.get("fight"), ctx.use.health[0]?.get(null)]);
  if (!fight || !kept) return { fight, kept };
  return { fight: { ...fight, hp: Math.max(0, kept.now), maxHp: kept.max }, kept };
}

async function finish(ctx: C, fight: z.infer<typeof fightSchema>, isKept: boolean, outcome: "won" | "downed" | "fled" | "parleyed") {
  if (isKept) await ctx.use.health[0]!.set({ now: Math.max(0, fight.hp) });
  const keep = [...new Set(fight.conditions.map((c) => c.name).filter((n) => n === "poisoned" || (n === "frightened" && (outcome === "fled" || outcome === "downed"))))];
  await syncLingering(ctx, keep);
  await ctx.state.set("fight", null);
  await ctx.use.kernel.handoff({
    data: {
      reason: "combat", outcome,
      foes: fight.foes.map(({ name, status }) => ({ name, status })),
      playerHp: Math.max(0, fight.hp), playerMaxHp: fight.maxHp,
      ...(keep.length > 0 ? { conditions: keep } : {}),
      ...(outcome === "downed" && ctx.settings.downed ? { downed: ctx.settings.downed } : {}),
    },
  });
}

async function round(ctx: C, action: "attack" | "defend" | "flee" | "parley", targetId?: string, weaponId?: string): Promise<null> {
  const { fight, kept } = await liveFight(ctx);
  if (!fight) throw fail("not_allowed", "There is no fight");
  if (fight.hp <= 0) { await finish(ctx, fight, Boolean(kept), "downed"); return null; }
  const standing = () => fight.foes.filter((f) => f.status === "up");
  const target = targetId ? standing().find((f) => f.id === targetId) : standing()[0];
  if (action === "attack" && !target) throw fail("not_found", `No standing enemy ${targetId ?? ""}`);
  if (action === "parley" && !standing().some((f) => f.parley)) throw fail("not_allowed", "None of these enemies will parley");
  const stats = await playerStats(ctx);
  let attackDamage = stats.weapon;
  if (action === "attack") {
    const refreshed = fight.tactics === undefined;
    if (refreshed) fight.tactics = await evaluateTactics(ctx, stats, fight);
    if (foeEdgeOf(fight.tactics, target!.id) === "blocked") {
      const msg = fight.tactics?.note || ctx.t("attack_blocked_default");
      if (!refreshed) throw fail("not_allowed", msg);
      await ctx.state.set("fight", fight);
      await ctx.show({ type: "text", text: { key: "tactics_notice", values: { note: msg } } });
      return null;
    }
    const blockedSet = new Set(fight.tactics?.blockedWeapons.map((b) => b.id) ?? []);
    if (weaponId) {
      const chosen = stats.weapons.find((w) => same(w.id, weaponId) || same(w.name, weaponId));
      if (!chosen) throw fail("not_found", `Equipped weapon "${weaponId}" not found`);
      if (blockedSet.has(chosen.id)) throw fail("not_allowed", `Cannot use ${chosen.name} right now`);
      attackDamage = chosen.effects!.damage!;
    } else {
      attackDamage = stats.weapons.find((w) => !blockedSet.has(w.id))?.effects?.damage ?? "1d4";
    }
  }
  const hasCond = (name: z.infer<typeof conditionSchema>) => fight.conditions.some((c) => c.name === name);
  const setCond = (name: z.infer<typeof conditionSchema>, rounds: number) => {
    const persists = fight.conditions.some((c) => c.name === name && c.persists);
    fight.conditions = [...fight.conditions.filter((c) => c.name !== name), { name, rounds, ...(persists ? { persists: true } : {}) }];
  };

  const lines: Text[] = [];
  let outcome: "won" | "downed" | "fled" | "parleyed" | undefined;
  let stunnedTurn = false;
  const rollVals = (enemy: string, bonus: number, ac: number, r: ReturnType<typeof rollAttack>) =>
    ({ enemy, nat: r.nat, mod: fmtMod(bonus), total: r.total, ac });
  const foeStrike = (foe: z.infer<typeof activeFoeSchema>) => {
    const adv = hasCond("prone") || hasCond("stunned") || stunnedTurn;
    const dis = action === "defend" && !hasCond("stunned") && !stunnedTurn;
    const roll = rollAttack(ctx, foe.attack, stats.ac, adv === dis ? "normal" : adv ? "adv" : "dis");
    const vals = rollVals(foe.name, foe.attack, stats.ac, roll);
    if (!roll.hit) { lines.push({ key: "foe_miss", values: vals }); return; }
    const dmg = rollDiceExpr(ctx, foe.damage, roll.crit);
    fight.hp = Math.max(0, fight.hp - dmg);
    lines.push({ key: roll.crit ? "foe_crit" : "foe_hit", values: { ...vals, damage: dmg } });
    if (fight.hp === 0) { outcome = "downed"; return; }
    if (!foe.onHit) return;
    const bonus = modOf(stats.attrs, foe.onHit.save), nat = d(ctx, 20), total = nat + bonus;
    const saveVals = { save: attrName(stats.attrs, foe.onHit.save), nat, mod: fmtMod(bonus), total, dc: foe.onHit.dc, condition: ctx.t(`cond_${foe.onHit.condition}`) };
    if (total >= foe.onHit.dc) { lines.push({ key: "save_pass", values: saveVals }); return; }
    setCond(foe.onHit.condition, foe.onHit.condition === "prone" || foe.onHit.condition === "stunned" ? 1 : 2);
    lines.push({ key: "save_fail", values: saveVals });
  };

  for (const foe of standing().filter((f) => f.initiative > fight.playerInit)) if (!outcome) foeStrike(foe);
  if (!outcome) {
    if (hasCond("stunned")) {
      stunnedTurn = true;
      fight.conditions = fight.conditions.filter((c) => c.name !== "stunned");
      lines.push({ key: "stunned_skip" });
    } else {
      if (hasCond("prone")) { fight.conditions = fight.conditions.filter((c) => c.name !== "prone"); lines.push({ key: "stood_up" }); }
      if (action === "flee") {
        if (d(ctx, 2) === 2) { outcome = "fled"; lines.push({ key: "escaped" }); } else lines.push({ key: "stuck" });
      } else if (action === "defend") {
        lines.push({ key: "defended" });
      } else if (action === "parley") {
        const bonus = modOf(stats.attrs, ctx.settings.parleyAttr) + ctx.settings.proficiency;
        const dc = fight.foes.some((f) => f.status !== "up" || f.hp < f.maxHp) ? 10 : 12;
        const nat = d(ctx, 20), total = nat + bonus;
        const vals = { nat, mod: fmtMod(bonus), total, dc };
        if (total >= dc) { outcome = "parleyed"; lines.push({ key: "parley_ok", values: vals }); } else lines.push({ key: "parley_fail", values: vals });
      } else if (target) {
        const edge = foeEdgeOf(fight.tactics, target.id);
        const adv = edge === "adv";
        const dis = hasCond("poisoned") || hasCond("frightened") || edge === "dis";
        const roll = rollAttack(ctx, stats.atkBonus, target.ac, adv === dis ? "normal" : adv ? "adv" : "dis");
        const vals = rollVals(target.name, stats.atkBonus, target.ac, roll);
        if (!roll.hit) lines.push({ key: "player_miss", values: vals });
        else {
          const dmg = rollDiceExpr(ctx, attackDamage, roll.crit, stats.atkMod);
          target.hp = Math.max(0, target.hp - dmg);
          lines.push({ key: roll.crit ? "player_crit" : "player_hit", values: { ...vals, damage: dmg } });
          if (target.hp === 0 || (target.morale !== undefined && target.hp <= target.morale)) {
            target.status = target.hp === 0 ? "down" : "fled";
            lines.push({ key: target.status === "down" ? "foe_down" : "foe_fled", values: { enemy: target.name } });
            if (standing().length === 0) outcome = "won";
            else fight.tactics = undefined;
          }
        }
      }
    }
    if (!outcome) fight.conditions = fight.conditions.map((c) => (!c.persists && (c.name === "poisoned" || c.name === "frightened") ? { ...c, rounds: c.rounds - 1 } : c)).filter((c) => c.persists || c.rounds > 0);
  }
  for (const foe of standing().filter((f) => f.initiative <= fight.playerInit)) if (!outcome && foe.status === "up") foeStrike(foe);
  for (const text of lines) await ctx.show({ type: "text", text });
  if (outcome) { await finish(ctx, fight, Boolean(kept), outcome); return null; }
  fight.round += 1;
  if (kept) await ctx.use.health[0]!.set({ now: Math.max(0, fight.hp) });
  await ctx.state.set("fight", fight);
  return null;
}

async function canLongRestHere(ctx: C): Promise<boolean> {
  if (ctx.settings.restPlaces.length === 0) return true;
  const place = (await readValues(ctx.use.providers)).get("place");
  return typeof place === "string" && ctx.settings.restPlaces.some((p) => same(p, place));
}

async function advanceParts(ctx: C, count: number): Promise<void> {
  const clock = ctx.use.time[0];
  if (!clock || count <= 0) return;
  const now = await clock.now(null);
  if (now.parts.length === 0) return;
  const target = Math.max(0, now.parts.findIndex((p) => same(p, now.part))) + count;
  await clock.skip({ to: now.parts[target % now.parts.length]!, days: Math.floor(target / now.parts.length) });
}

async function takeRest(ctx: C, kind: "short" | "long"): Promise<null> {
  if (await ctx.state.get("fight")) throw fail("conflict", "Cannot rest during a fight");
  if (ctx.caller === "player") await requireUnlocked(ctx.use.activities);
  const maxDice = ctx.settings.hitDice, healthSvc = ctx.use.health[0];
  const [savedDice, kept, conds, scoped] = await Promise.all([ctx.state.get("hitDice"), healthSvc?.get(null), lingeringConds(ctx), ctx.caller === "player" ? restWatches(ctx) : Promise.resolve([] as WatchRecord[])]);
  const dice = savedDice ?? maxDice, watchRest = hasWatchRest(ctx, scoped), hpNow = kept ? Math.max(0, kept.now) : 0;
  let restContext: string;
  if (kind === "short") {
    if (dice <= 0) throw fail("not_allowed", "No hit dice left; take a long rest");
    const cleared = conds.filter((c) => c !== "poisoned");
    if ((!kept || hpNow >= kept.max) && cleared.length === 0 && !watchRest) throw fail("not_allowed", "Nothing to recover");
    const roll = rollDiceExpr(ctx, ctx.settings.hitDie, false, modOf(await loadAttrs(ctx), ctx.settings.restAttr));
    const healed = kept ? Math.min(kept.max, hpNow + roll) - hpNow : 0;
    if (kept) await healthSvc!.set({ now: hpNow + healed });
    await ctx.state.set("hitDice", dice - 1);
    if (cleared.length > 0) await syncLingering(ctx, conds.filter((c) => c === "poisoned"));
    await advanceParts(ctx, ctx.settings.shortRestParts);
    await ctx.show({ type: "text", text: { key: "short_rest", values: { healed, dice: dice - 1, maxDice } } });
    restContext = ctx.t("watch_short_rest", { healed });
  } else {
    if (ctx.caller === "player" && !(await canLongRestHere(ctx))) throw fail("not_allowed", "Cannot take a long rest here");
    if ((!kept || hpNow >= kept.max) && dice >= maxDice && conds.length === 0 && !watchRest) throw fail("not_allowed", "Nothing to recover");
    const nextDice = Math.min(maxDice, dice + Math.max(1, Math.floor(maxDice / 2)));
    if (kept) await healthSvc!.set({ now: kept.max });
    await ctx.state.set("hitDice", nextDice);
    if (conds.length > 0) await syncLingering(ctx, []);
    if (ctx.use.time[0]) await ctx.use.time[0].skip({ days: 1 });
    await ctx.show({ type: "text", text: { key: "long_rest", values: { dice: nextDice, maxDice } } });
    restContext = ctx.t(ctx.use.time[0] ? "watch_long_rest_day" : "watch_long_rest");
  }
  if (ctx.caller === "player" && ctx.use.watches[0] && scoped.length > 0) await ctx.use.watches[0].review({ context: clipText(restContext, MAX_CONTEXT), auto: true, scope: "player" });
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
      const [attrs, kept, lingering] = await Promise.all([loadAttrs(ctx), ctx.use.health[0]?.get(null), lingeringConds(ctx)]);
      const playerInit = d(ctx, 20) + modOf(attrs, ctx.settings.armorAttr);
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
      await ctx.state.set("fight", {
        round: 1, playerInit, hp: kept?.now ?? PLAYER_HP, maxHp: kept?.max ?? PLAYER_HP,
        foes, conditions: lingering.map((name) => ({ name, rounds: 2, persists: true })),
      });
      return ctx.use.kernel.handoff({ to: ID, data: null });
    },
    attack: (input, ctx) => round(ctx, "attack", input?.target, input?.weapon),
    defend: (_, ctx) => round(ctx, "defend"),
    flee: (_, ctx) => round(ctx, "flee"),
  })
  .provide(encounter, {
    parley: (_, ctx) => round(ctx, "parley"),
    rest: ({ kind }, ctx) => takeRest(ctx, kind),
  })
  .provide(signals, {
    async changed(ev, ctx) {
      const fight = await ctx.state.get("fight");
      if (!fight) return null;
      const clearedName = ev.kind !== "published" && ev.kind !== "updated"
        ? (ev.record.id === COMBAT_WATCH.poisoned ? "poisoned" : ev.record.id === COMBAT_WATCH.frightened ? "frightened" : undefined)
        : undefined;
      await ctx.state.set("fight", { ...fight, tactics: undefined, ...(clearedName ? { conditions: fight.conditions.filter((c) => c.name !== clearedName) } : {}) });
      return null;
    },
  })
  .provide(facts, {
    async tell(_, ctx) {
      const conds = await ctx.state.get("conditions");
      return conds.length > 0 ? { "combat.conditions": ctx.t("lingering_fact", { list: fmtConds(ctx, conds) }) } : ({} as Record<string, string>);
    },
    async check(_, ctx) {
      const list = ctx.settings.foes;
      return list.length === 0 ? "" : { rules: [ctx.t("foes_list"), ...list.map((f) => `- ${f.id}: ${f.name} (HP ${f.hp}, AC ${f.ac})${f.about ? ` - ${f.about}` : ""}`)].join("\n"), current: "" };
    },
  })
  .provide(main, {
    respond: async (_, ctx) => { await ctx.show({ type: "text", text: { key: "choose" } }); return null; },
    async takeOver(_, ctx) {
      const fight = await ctx.state.get("fight");
      if (!fight) return null;
      const tactics = await evaluateTactics(ctx, await playerStats(ctx), fight);
      if (tactics) await ctx.state.set("fight", { ...fight, tactics });
      const order = [{ name: ctx.t("you"), init: fight.playerInit }, ...fight.foes.map((f) => ({ name: f.name, init: f.initiative }))]
        .sort((a, b) => b.init - a.init).map((e) => `${e.name} (${e.init})`).join(", ");
      await ctx.show({ type: "text", text: { key: "begins", values: { foes: fight.foes.map((f) => f.name).join(", "), order } } });
      if (tactics?.note) await ctx.show({ type: "text", text: { key: "tactics_notice", values: { note: tactics.note } } });
      return null;
    },
  })
  .provide(activity, {
    locked: async (_, ctx) => ((await ctx.state.get("fight")) ? { locked: true, reason: "Finish the fight first" } : { locked: false }),
  })
  .provide(view, {
    async show(_, ctx) {
      const { fight, kept } = await liveFight(ctx);
      if (fight) {
        const [stats, relWatches] = await Promise.all([playerStats(ctx), relevantCombatWatches(ctx, fight)]);
        const standing = fight.foes.filter((f) => f.status === "up");
        const attackable = standing.filter((f) => foeEdgeOf(fight.tactics, f.id) !== "blocked");
        const blocked = new Set(fight.tactics?.blockedWeapons.map((b) => b.id) ?? []);
        const usable = stats.weapons.filter((w) => !blocked.has(w.id));
        const defaultAttacks = attackable.map((f) => ({
          label: standing.length > 1 ? ({ key: "attack_target", values: { enemy: f.name } } as Text) : ({ key: "attack" } as Text),
          call: "combat@1/attack", input: { target: f.id },
        }));
        // Hide unverified per-weapon choices while tactics are stale only when an agent evaluator is active to refresh them.
        const showWeapons = (fight.tactics !== undefined || ctx.use.agents.length === 0 || relWatches.length === 0) && (stats.weapons.length > 1 || blocked.size > 0) && usable.length > 0;
        const attacks: { label: Text; call: string; input: { target: string; weapon?: string } }[] = showWeapons
          ? attackable.flatMap((f) => usable.map((w) => ({
              label: standing.length > 1 ? ({ key: "attack_target_weapon", values: { enemy: f.name, weapon: w.name } } as Text) : ({ key: "attack_weapon", values: { weapon: w.name } } as Text),
              call: "combat@1/attack", input: { target: f.id, weapon: w.id },
            })))
          : defaultAttacks;
        const rows = [
          { name: { key: "you" }, value: `${fight.hp}/${fight.maxHp} (AC ${stats.ac})`, share: fight.maxHp > 0 ? fight.hp / fight.maxHp : 0 },
          ...(fight.conditions.length > 0 ? [{ name: { key: "conditions" }, value: fmtConds(ctx, fight.conditions.map((c) => c.name)) }] : []),
          ...(fight.tactics?.note ? [{ name: { key: "tactics_row" }, value: fight.tactics.note }] : []),
          ...fight.foes.map((f) => ({ name: f.name, value: f.status === "up" ? `${f.hp}/${f.maxHp} (AC ${f.ac})` : { key: `status_${f.status}` }, share: f.maxHp > 0 ? f.hp / f.maxHp : 0 })),
        ];
        const options = [
          ...attacks,
          { label: { key: "defend" }, call: "combat@1/defend", input: null },
          ...(standing.some((f) => f.parley) ? [{ label: { key: "parley" }, call: "encounter@1/parley", input: null }] : []),
          { label: { key: "flee" }, call: "combat@1/flee", input: null },
        ];
        const choiceBlocks = Array.from({ length: Math.ceil(options.length / 100) }, (_, i) => ({
          place: "focus" as const,
          block: { type: "choices" as const, options: options.slice(i * 100, (i + 1) * 100) },
        }));
        return [{ place: "focus" as const, block: { type: "card" as const, title: { key: "fight", values: { round: fight.round } }, rows } }, ...choiceBlocks];
      }
      const [savedDice, conds, scoped] = await Promise.all([ctx.state.get("hitDice"), lingeringConds(ctx), restWatches(ctx)]);
      const dice = savedDice ?? ctx.settings.hitDice, wounded = Boolean(kept && kept.now < kept.max), watchRest = hasWatchRest(ctx, scoped);
      if (!wounded && dice >= ctx.settings.hitDice && conds.length === 0 && !watchRest) return [];
      const rows: Extract<Block, { type: "card" }>["rows"] = [
        ...(kept ? [{ name: { key: "you" }, value: `${Math.max(0, kept.now)}/${kept.max}`, share: kept.max > 0 ? Math.max(0, kept.now) / kept.max : 0 }] : []),
        { name: { key: "hit_dice" }, value: `${dice}/${ctx.settings.hitDice} (${ctx.settings.hitDie})`, share: dice / ctx.settings.hitDice },
        ...(conds.length > 0 ? [{ name: { key: "conditions" }, value: fmtConds(ctx, conds) }] : []),
      ];
      const allowLong = await canLongRestHere(ctx);
      const options = [
        ...(dice > 0 && (wounded || conds.some((c) => c !== "poisoned") || watchRest) ? [{ label: { key: "short_rest_btn" }, call: "encounter@1/rest", input: { kind: "short" } }] : []),
        ...(allowLong ? [{ label: { key: "long_rest_btn" }, call: "encounter@1/rest", input: { kind: "long" } }] : []),
      ];
      return [
        { place: "panel" as const, block: { type: "card" as const, title: { key: "recovery" }, rows } },
        ...(options.length > 0 ? [{ place: "panel" as const, block: { type: "choices" as const, options } }] : []),
      ];
    },
  });
