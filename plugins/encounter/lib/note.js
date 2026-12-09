import { pickLocaleText } from "@covel/plugin-handlers-utils";
import {
  EDGES,
  foeAttack,
  healOf,
  openingOf,
  playerAttack,
  restOf,
} from "./rules.js";

/**
 * The note the story reads this turn through `story-context@1`: with no
 * fight on, the foes it may start one with and what a rest or a healing item
 * gives; in a fight, this round, rolled already.
 */
export function storyNote(plan, locale) {
  const t = (zh, en) => pickLocaleText(locale, zh, en);
  return plan.active ? roundNote(plan, t) : idleNote(plan, t);
}

const CONDITION_NAMES = {
  poisoned: ["中毒", "poisoned"],
  frightened: ["恐惧", "frightened"],
  prone: ["倒地", "prone"],
};

function conditionName(name, t) {
  const [zh, en] = CONDITION_NAMES[name] ?? [name, name];
  return t(zh, en);
}

function healLines(plan, t) {
  return (plan.player.heals ?? []).map((item) => {
    const heal = healOf(plan, item.name);
    const after = Math.min(plan.player.maxHp, plan.player.hp + heal.amount);
    return t(
      `- \`use: "${item.name}"\`（剩 ${item.quantity}）：恢复 ${heal.amount} 点，生命 ${plan.player.hp} → ${after}`,
      `- \`use: "${item.name}"\` (${item.quantity} left): heals ${heal.amount}, hit points ${plan.player.hp} → ${after}`,
    );
  });
}

function idleNote(plan, t) {
  const { player } = plan;
  const dice = player.hitDice;
  const short = restOf(plan, "short");
  const lines = [
    t("## 战斗", "## Fights"),
    t(
      `你：生命 ${player.hp}/${player.maxHp}，生命骰剩 ${dice.left}/${dice.max}（${dice.die}）。`,
      `You: hit points ${player.hp}/${player.maxHp}, hit dice left ${dice.left}/${dice.max} (${dice.die}).`,
    ),
  ];
  if (player.hp === 0)
    lines.push(
      t(
        "你倒在 0 点生命，不能开始战斗；休息或用治疗物品后才会醒来。",
        "You are down at 0 hit points and cannot start a fight; you come to with a rest or a healing item.",
      ),
    );
  else
    lines.push(
      t(
        "只有当故事真的打起来、对手是下表中的敌人时，才发送一次 `combat.round`，只写 `start`：参战敌人的 id（同类多个就重复写 id）。开战时掷先攻，从下一回合起交手，由本插件掷骰决定，这一回合不要写谁受了伤。",
        "Only when the story turns into a fight against foes of this list, emit `combat.round` once with `start` alone: the ids of the foes that fight (repeat an id for several of one kind). Initiative is rolled then, and blows are exchanged from the next turn by dice this plugin rolls; this turn nobody is hurt.",
      ),
      ...Object.values(plan.available).map(
        (foe) =>
          `- \`${foe.id}\` ${foe.name}${foe.description ? `: ${foe.description}` : ""} (${t("生命", "hit points")} ${foe.hp}, AC ${foe.armorClass})`,
      ),
    );
  lines.push(
    t(
      "主角在安全处休息，或在战斗之外用治疗物品时，发送一次 `combat.round`，只写下面一项（不开战时 `start`、`rest`、`use` 三选一）：",
      "When the player rests somewhere safe, or uses a healing item outside a fight, emit `combat.round` once with one of these alone (with no fight on, report one of `start`, `rest` and `use`):",
    ),
    t(
      `- \`rest: "short"\`（短休，约一小时）：${short.spent.length ? `花 ${short.spent.length} 颗生命骰，` : ""}生命 ${player.hp} → ${short.hp}`,
      `- \`rest: "short"\` (a short rest, about an hour): ${short.spent.length ? `spends ${short.spent.length} hit dice, ` : ""}hit points ${player.hp} → ${short.hp}`,
    ),
    t(
      `- \`rest: "long"\`（长休，睡一整夜）：生命回满 ${player.maxHp}，生命骰回满 ${dice.max}`,
      `- \`rest: "long"\` (a long rest, a full night's sleep): hit points back to ${player.maxHp}, hit dice back to ${dice.max}`,
    ),
    ...healLines(plan, t),
  );
  return lines.join("\n");
}

function cell(plan, foe, attack, edge, t) {
  const result = playerAttack(plan, {
    target: foe.key,
    attribute: attack.id,
    ...(edge ? { edge } : {}),
  });
  if (!result.hit) return t("未命中 (hit: false)", "miss (hit: false)");
  const after = Math.max(0, foe.hp - result.damage);
  const fate =
    after === 0
      ? t("倒下", "defeated")
      : foe.morale && after <= foe.morale
        ? t(`生命 ${after}，逃跑`, `hit points ${after}, flees`)
        : t(`生命 ${after}`, `hit points ${after}`);
  return result.critical
    ? t(
        `暴击，${result.damage} 点伤害 → ${fate} (hit: true)`,
        `critical hit, ${result.damage} damage → ${fate} (hit: true)`,
      )
    : t(
        `命中，${result.damage} 点伤害 → ${fate} (hit: true)`,
        `hit, ${result.damage} damage → ${fate} (hit: true)`,
      );
}

function blowLine(blow, t) {
  const edge = blow.edge
    ? t("（你倒地，它有优势）", " (you are prone: advantage)")
    : "";
  const save = blow.save
    ? blow.save.saved
      ? t(
          `；豁免成功 (${blow.save.text})`,
          `; you make the saving throw (${blow.save.text})`,
        )
      : t(
          `；豁免失败 (${blow.save.text})，你${conditionName(blow.save.condition, t)}`,
          `; you fail the saving throw (${blow.save.text}) and are ${conditionName(blow.save.condition, t)}`,
        )
    : "";
  return blow.hit
    ? t(
        `- ${blow.name}：${blow.critical ? "暴击" : "命中"}${edge}，${blow.damage} 点伤害 (${blow.text}) → 你的生命 ${blow.before} → ${blow.after}${save}`,
        `- ${blow.name}: ${blow.critical ? "critical hit" : "hits"}${edge} for ${blow.damage} (${blow.text}) → your hit points ${blow.before} → ${blow.after}${save}`,
      )
    : t(
        `- ${blow.name}：未命中${edge} (${blow.text})`,
        `- ${blow.name}: misses${edge} (${blow.text})`,
      );
}

function roundNote(plan, t) {
  const { player } = plan;
  const standing = plan.foes.filter((foe) => foe.status === "active");
  const sign = (value) => (value < 0 ? `${value}` : `+${value}`);
  const weapon = player.weapon
    ? `${player.weapon} (${player.damage})`
    : t(`徒手 (${player.damage})`, `unarmed (${player.damage})`);
  const conditions = (player.conditions ?? []).map((name) =>
    conditionName(name, t),
  );
  const order = [
    ...standing.map((foe) => ({
      name: foe.name,
      initiative: foe.initiative ?? 0,
    })),
    { name: t("你", "you"), initiative: player.initiative ?? 0, player: true },
  ]
    // The player wins ties.
    .sort(
      (a, b) =>
        b.initiative - a.initiative ||
        Number(b.player ?? 0) - Number(a.player ?? 0),
    )
    .map((entry) => `${entry.name} ${entry.initiative}`);
  const lines = [
    t(`## 战斗：第 ${plan.round} 轮`, `## Fight: round ${plan.round}`),
    t(
      "正在战斗。本回合在写正文之前发送且只发送一次 `combat.round`，即使主角不行动也要发。骰子已经掷好：按下面的结果写正文，不要自己编造命中、伤害、状态或死亡。",
      "A fight is on. This turn, before the prose, emit `combat.round` exactly once, even when the player does not act. The dice are rolled: write the prose to the results below and never invent hits, damage, conditions or deaths.",
    ),
    t(
      `你：生命 ${player.hp}/${player.maxHp}，AC ${player.armorClass}，武器 ${weapon}${conditions.length ? `，状态：${conditions.join("、")}` : ""}。`,
      `You: hit points ${player.hp}/${player.maxHp}, AC ${player.armorClass}, weapon ${weapon}${conditions.length ? `, conditions: ${conditions.join(", ")}` : ""}.`,
    ),
    t(
      `先攻顺序：${order.join(" → ")}。`,
      `Initiative order: ${order.join(" → ")}.`,
    ),
    t("站着的敌人：", "Foes standing:"),
    ...standing.map(
      (foe) =>
        `- \`${foe.key}\` ${foe.name}: ${t("生命", "hit points")} ${foe.hp}/${foe.maxHp}, AC ${foe.armorClass}`,
    ),
  ];
  const opening = openingOf(plan);
  if (opening.blows.length)
    lines.push(
      t(
        "先于你行动的敌人攻击你：",
        "The foes faster than you attack you first:",
      ),
      ...opening.blows.map((blow) => blowLine(blow, t)),
    );
  if (opening.downed) {
    lines.push(
      t(
        "你在行动之前就倒下了：回执不写 `attack` 或 `use`。",
        "You go down before you act: the receipt has no `attack` or `use`.",
      ),
    );
  } else {
    if (opening.stood)
      lines.push(t("你先从地上爬起来。", "You first get up from prone."));
    if (opening.state.conditions.some((name) => name !== "prone"))
      lines.push(
        t(
          "你的状态让你的攻击带劣势，下表已算入（情节再给优势就互相抵消）。",
          "Your condition gives your attacks disadvantage, counted in the table (an advantage from the fiction cancels it).",
        ),
      );
    lines.push(
      t(
        "你的行动（本轮一次：攻击，或用一件治疗物品）。攻击由故事按情节选目标、属性，以及是否有优势或劣势：",
        "Your action (one this round: an attack, or a healing item). For an attack the story chooses the target, the attribute and any advantage or disadvantage from the fiction:",
      ),
    );
    for (const foe of standing)
      for (const attack of player.attacks) {
        const cells = [
          cell(plan, foe, attack, undefined, t),
          ...EDGES.map(
            (edge) =>
              `${edge === "advantage" ? t("优势", "advantage") : t("劣势", "disadvantage")}: ${cell(plan, foe, attack, edge, t)}`,
          ),
        ];
        lines.push(
          `- \`${foe.key}\` + \`${attack.id}\` (${attack.label} ${sign(attack.bonus)}): ${cells.join(" | ")}`,
        );
      }
    const later = standing.filter(
      (foe) => !opening.blows.some((blow) => blow.key === foe.key),
    );
    // The other foes' attacks from the hit points the player's action leaves.
    const laterBlows = (hp) => {
      const state = { ...opening.state, hp };
      const blows = [];
      for (const foe of later) {
        if (state.hp === 0) break;
        blows.push(blowLine(foeAttack(plan, foe, state), t));
      }
      return blows;
    };
    if (later.length)
      lines.push(
        t(
          "然后其余还站着的敌人按顺序攻击你（被你击倒或吓跑的敌人不攻击；以停战结束时都不攻击）：",
          "Then the other foes still standing attack you in this order (one you defeat or rout does not; none does when the fight ends by parley):",
        ),
        ...laterBlows(opening.state.hp),
      );
    for (const item of player.heals ?? []) {
      const heal = healOf(plan, item.name);
      const hp = Math.min(player.maxHp, opening.state.hp + heal.amount);
      lines.push(
        t(
          `改用 \`use: "${item.name}"\`（剩 ${item.quantity}）代替攻击：恢复 ${heal.amount} 点，生命 ${opening.state.hp} → ${hp}${later.length ? "，之后：" : "。"}`,
          `Instead of attacking, \`use: "${item.name}"\` (${item.quantity} left): heals ${heal.amount}, hit points ${opening.state.hp} → ${hp}${later.length ? ", then:" : "."}`,
        ),
        ...laterBlows(hp).map((line) => `  ${line}`),
      );
    }
  }
  lines.push(
    t(
      `生命降到 0 时你倒下，战斗结束${plan.downed ? `：${plan.downed}` : "。"}`,
      `At 0 hit points you are downed and the fight ends${plan.downed ? `: ${plan.downed}` : "."}`,
    ),
    t(
      '回执：`{ "attack": { "target": "<敌人 id>", "attribute": "<属性 id>", "edge": "advantage" 或 "disadvantage"（只在情节给出时写）, "hit": 上表的 hit }, "use": "<治疗物品名>"（代替攻击）, "end": "fled" 或 "parley"（只在主角逃走或谈和停战时写） }`。`attack` 与 `use` 最多写一个；主角这一轮不行动时都省略。',
      'Receipt: `{ "attack": { "target": "<foe id>", "attribute": "<attribute id>", "edge": "advantage" or "disadvantage" (only when the fiction gives one), "hit": the hit of the row above }, "use": "<healing item name>" (instead of an attack), "end": "fled" or "parley" (only when the player gets away or talk stops the fight) }`. Report at most one of `attack` and `use`; omit both when the player does not act.',
    ),
  );
  return lines.join("\n");
}
