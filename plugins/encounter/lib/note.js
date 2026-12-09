import { pickLocaleText } from "@covel/plugin-handlers-utils";
import { EDGES, foeAttack, playerAttack } from "./rules.js";

/**
 * The note the story reads this turn through `story-context@1`: the foes it
 * may start a fight with, or this round of the fight, rolled already.
 */
export function storyNote(plan, locale) {
  const t = (zh, en) => pickLocaleText(locale, zh, en);
  return plan.active ? roundNote(plan, t) : idleNote(plan, t);
}

function idleNote(plan, t) {
  const foes = Object.values(plan.available).map(
    (foe) =>
      `- \`${foe.id}\` ${foe.name}${foe.description ? `: ${foe.description}` : ""} (${t("生命", "hit points")} ${foe.hp}, AC ${foe.armorClass})`,
  );
  return [
    t("## 战斗", "## Fights"),
    t(
      "只有当故事真的打起来、对手是下表中的敌人时，才发送一次 `combat.round`，只写 `start`：参战敌人的 id（同类多个就重复写 id）。从下一回合起交手，由本插件掷骰决定，这一回合不要写谁受了伤。",
      "Only when the story turns into a fight against foes of this list, emit `combat.round` once with `start` alone: the ids of the foes that fight (repeat an id for several of one kind). Blows are exchanged from the next turn by dice this plugin rolls; this turn nobody is hurt.",
    ),
    ...foes,
  ].join("\n");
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

function roundNote(plan, t) {
  const { player } = plan;
  const standing = plan.foes.filter((foe) => foe.status === "active");
  const sign = (value) => (value < 0 ? `${value}` : `+${value}`);
  const weapon = player.weapon
    ? `${player.weapon} (${player.damage})`
    : t(`徒手 (${player.damage})`, `unarmed (${player.damage})`);
  const lines = [
    t(`## 战斗：第 ${plan.round} 轮`, `## Fight: round ${plan.round}`),
    t(
      "正在战斗。本回合在写正文之前发送且只发送一次 `combat.round`，即使主角不攻击也要发。骰子已经掷好：按下面的结果写正文，不要自己编造命中、伤害或死亡。",
      "A fight is on. This turn, before the prose, emit `combat.round` exactly once, even when the player does not attack. The dice are rolled: write the prose to the results below and never invent hits, damage or deaths.",
    ),
    t(
      `你：生命 ${player.hp}/${player.maxHp}，AC ${player.armorClass}，武器 ${weapon}。`,
      `You: hit points ${player.hp}/${player.maxHp}, AC ${player.armorClass}, weapon ${weapon}.`,
    ),
    t("站着的敌人：", "Foes standing:"),
    ...standing.map(
      (foe) =>
        `- \`${foe.key}\` ${foe.name}: ${t("生命", "hit points")} ${foe.hp}/${foe.maxHp}, AC ${foe.armorClass}`,
    ),
    t(
      "你的攻击（本轮一次；由故事按情节选目标、属性，以及是否有优势或劣势）：",
      "Your attack (one this round; the story chooses the target, the attribute and any advantage or disadvantage from the fiction):",
    ),
  ];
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
  lines.push(
    t(
      "然后每个还站着的敌人按顺序攻击你（被你击倒或吓跑的敌人不攻击；以停战结束时都不攻击）：",
      "Then each foe still standing attacks you in this order (one you defeat or rout does not; none does when the fight ends by parley):",
    ),
  );
  let hp = player.hp;
  for (const foe of standing) {
    if (hp === 0) break;
    const result = foeAttack(plan, foe);
    const before = hp;
    hp = Math.max(0, hp - result.damage);
    lines.push(
      result.hit
        ? t(
            `- ${foe.name}：${result.critical ? "暴击" : "命中"}，${result.damage} 点伤害 (${result.text}) → 你的生命 ${before} → ${hp}`,
            `- ${foe.name}: ${result.critical ? "critical hit" : "hits"} for ${result.damage} (${result.text}) → your hit points ${before} → ${hp}`,
          )
        : t(
            `- ${foe.name}：未命中 (${result.text})`,
            `- ${foe.name}: misses (${result.text})`,
          ),
    );
  }
  lines.push(
    t(
      `生命降到 0 时你倒下，战斗结束${plan.downed ? `：${plan.downed}` : "。"}`,
      `At 0 hit points you are downed and the fight ends${plan.downed ? `: ${plan.downed}` : "."}`,
    ),
    t(
      '回执：`{ "attack": { "target": "<敌人 id>", "attribute": "<属性 id>", "edge": "advantage" 或 "disadvantage"（只在情节给出时写）, "hit": 上表的 hit }, "end": "fled" 或 "parley"（只在主角逃走或谈和停战时写） }`。主角这一轮不攻击时省略 `attack`。',
      'Receipt: `{ "attack": { "target": "<foe id>", "attribute": "<attribute id>", "edge": "advantage" or "disadvantage" (only when the fiction gives one), "hit": the hit of the row above }, "end": "fled" or "parley" (only when the player gets away or talk stops the fight) }`. Omit `attack` when the player does not attack.',
    ),
  );
  return lines.join("\n");
}
