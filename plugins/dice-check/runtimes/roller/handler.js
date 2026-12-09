import {
  actingCharacterOf,
  pickLocaleText,
} from "@covel/plugin-handlers-utils";
import {
  CHECK_OUTCOMES,
  formatDice,
  outcomeRuns,
  ratingBounds,
  rollCheck,
} from "@covel/plugin-handlers-utils/dice";
import {
  harderContext,
  loadCheckPlan,
  modifierLine,
  readBag,
} from "../../lib/check-plan.js";
import {
  DIFFICULTIES,
  loadSystem,
  ratingText,
  ratingWord,
  targetText,
} from "../../lib/check-rules.js";
import {
  costContext,
  loadCostPlan,
  PROGRESS_NAMESPACE,
  progressRecord,
} from "../../lib/consequences.js";
import { rememberPool } from "../../lib/turn-pool.js";

const CHECK_COUNT = 3;
const ROLLS_NAMESPACE = "rolls";

/**
 * Pre-roll this turn's dice pool. Runs every turn in the `pre-turn` stage so
 * the narrative engine receives the pool (via its `input.inject` of
 * `checkContext`) before it writes any outcome — success/failure becomes an
 * auditable roll + attribute modifier vs DC instead of LLM freestyle.
 *
 * @type {import("@covel/plugin-handlers-utils").PluginFunctionHandler}
 */
export default async function handler(ctx) {
  const system = await loadSystem(ctx);
  // Each check's dice, with a second set when the system allows an edge.
  const dice = Array.from({ length: CHECK_COUNT }, () =>
    rollCheck(system, ctx.random.int),
  );
  // A settled tabletop form owns the checks of its turn. The narrative then
  // gets no dice table, and the guard has nothing to compare a receipt with.
  const sourceTurnId = ctx.execution?.sourceTurnId ?? ctx.turnId;
  const owned =
    ctx.inputs?.tabletopCheck?.value?.resolvedTurnId === sourceTurnId;
  const player = actingCharacterOf(
    ctx.playerActions ?? [],
    ctx.world?.characters ?? [],
    ctx.world?.seats ?? [],
  );
  const bag = owned ? null : await readBag(ctx);
  const costPlan = owned ? null : await loadCostPlan(ctx, bag);
  const checkPlan = owned
    ? null
    : await loadCheckPlan(ctx, {
        player,
        bag,
        clocks: costPlan?.clocks,
        system,
      });
  // For the guard that checks the receipt while the narrative still runs.
  if (!owned)
    rememberPool(ctx.sessionId, ctx.turnId, dice, {
      costPlan,
      checkPlan,
      system,
    });

  return {
    outcome: "success",
    value: {
      // Same-execution source for recorder's declared `inputs.dicePool`. Not
      // part of `action-check@1`: other plugins read only `checkContext`.
      dice,
      system,
      // Private too: the modifiers and harder checks the narrative is told,
      // and what a failed check of this turn costs, for the recorder.
      ...(checkPlan ? { checkPlan } : {}),
      ...(costPlan ? { costPlan } : {}),
      checkContext: owned
        ? ownedContext(ctx.locale)
        : [
            buildCheckContext(dice, ctx.locale, checkPlan, system),
            harderContext(checkPlan, ctx.locale),
            costContext(costPlan, ctx.world, ctx.locale),
          ]
            .filter(Boolean)
            .join("\n\n"),
    },
    effects: {
      pluginData: [
        // Audit trail: the raw pool survives even when the narrative never uses it.
        { namespace: ROLLS_NAMESPACE, key: ctx.turnId, value: { dice } },
        ...(await clockDisplays(ctx, costPlan)),
      ],
    },
  };
}

/**
 * The clock records the panel draws, written only when the world changed
 * one (a new clock, another name or size). Their progress is changed by the
 * recorder alone.
 */
async function clockDisplays(ctx, plan) {
  if (!plan || !ctx.pluginData?.get) return [];
  const writes = [];
  for (const clock of Object.values(plan.clocks)) {
    const stored = await ctx.pluginData.get(PROGRESS_NAMESPACE, clock.id);
    const value = progressRecord(clock, clock.filled, stored?.fullTurn);
    if (JSON.stringify(stored) !== JSON.stringify(value))
      writes.push({ namespace: PROGRESS_NAMESPACE, key: clock.id, value });
  }
  return writes;
}

/** What the narrative reads in a turn whose check a tabletop form settled. */
function ownedContext(locale) {
  return pickLocaleText(
    locale,
    "## 本回合判定\n\n本回合的检定已由提交的 tabletopCheck 回执结算。不要再做骰子判定，也不要发射 `check.resolved`。",
    "## Dice checks for this turn\n\nThe submitted tabletopCheck receipt settled the check of this turn. Do not make a dice check and do not emit `check.resolved`.",
  );
}

/**
 * The player character's check attributes with the rating each converts to
 * (`loadCheckPlan` in `lib/check-plan.js`), and the item that adds to it.
 * The narrative reads the rating here instead of guessing one from a bare
 * value — on the default system a 2/5 is +4, not +2.
 *
 * @param {any} plan The check plan.
 * @param {string | undefined} locale
 * @param {import("@covel/plugin-handlers-utils/dice").CheckSystem} system
 */
function modifierBlock(plan, locale, system) {
  const entries = Object.values(plan?.modifiers ?? {});
  if (entries.length === 0) return "";
  const items = entries.map((entry) => modifierLine(entry, locale, system));
  const carried = entries.some((entry) => entry.item);
  const word = ratingWord(system, locale);
  const conversion = {
    range: pickLocaleText(
      locale,
      `已按量程换算：${word} = (数值 − 下限) ÷ 量程 × ${system.limit}`,
      `converted from their range: ${word} = (value - min) ÷ range × ${system.limit}`,
    ),
    score: pickLocaleText(
      locale,
      `按属性值换算：${word} = (属性值 − 10) ÷ 2，向下取整`,
      `converted from the ability score: ${word} = (score - 10) ÷ 2, rounded down`,
    ),
    value: pickLocaleText(
      locale,
      `${word}就是属性值`,
      `the ${word} is the value itself`,
    ),
  }[system.rating];
  return pickLocaleText(
    locale,
    [
      `玩家角色检定属性的${word}（${conversion}）：`,
      ...items,
      ...(carried
        ? [
            `括号里是属性本身的${word}和随身物品带来的加成，箭头后的总数已经算进去了。`,
          ]
        : []),
      `检定只用表中的属性，${word}按此表读取。生命、信任这类不在表中的数值不用来检定。`,
    ],
    [
      `The ${word} of the player character's check attributes (${conversion}):`,
      ...items,
      ...(carried
        ? [
            `In brackets: the attribute's own ${word} and the item the player carries that adds to it. The total after the arrow already includes the item.`,
          ]
        : []),
      `A check uses only an attribute in this list, with the ${word} given here. Values that are not listed, such as health or trust, are not used for checks.`,
    ],
  ).join("\n");
}

const OUTCOME_WORDS = {
  zh: {
    "critical-success": "大成功",
    success: "成功",
    "partial-success": "部分成功",
    failure: "失败",
    "critical-failure": "大失败",
  },
  en: {
    "critical-success": "critical success",
    success: "success",
    "partial-success": "partial success",
    failure: "failure",
    "critical-failure": "critical failure",
  },
};

/**
 * One table cell: what a check gives at one difficulty and edge, for every
 * rating. The narrative reads the outcome here; it does not add or compare
 * numbers itself.
 *
 * @param {import("@covel/plugin-handlers-utils/dice").CheckSystem} system
 * @param {import("@covel/plugin-handlers-utils/dice").CheckDice} dice
 * @param {import("@covel/plugin-handlers-utils/dice").Difficulty} difficulty
 * @param {import("@covel/plugin-handlers-utils/dice").CheckEdge | undefined} edge
 * @param {string | undefined} locale
 */
function cell(system, dice, difficulty, edge, locale) {
  const runs = outcomeRuns(system, dice, difficulty, edge);
  const zh = pickLocaleText(locale, true, false);
  const words = zh ? OUTCOME_WORDS.zh : OUTCOME_WORDS.en;
  const named = (outcome) =>
    zh ? `${words[outcome]} ${outcome}` : words[outcome];
  const [first, second] = runs;
  if (runs.length === 1 && first) return named(first.outcome);
  const word = ratingWord(system, locale);
  const rank = (outcome) => CHECK_OUTCOMES.indexOf(outcome);
  if (
    runs.length === 2 &&
    first &&
    second &&
    rank(second.outcome) > rank(first.outcome)
  ) {
    const from = ratingText(system, second.from);
    return zh
      ? `${word} ≥ ${from} 为${words[second.outcome]}，否则${words[first.outcome]}`
      : `${words[second.outcome]} if ${word} is ${from} or more, else ${words[first.outcome]}`;
  }
  const { min, max } = ratingBounds(system);
  const span = ({ from, to }) =>
    from === to
      ? ratingText(system, from)
      : from === min
        ? `≤ ${ratingText(system, to)}`
        : to === max
          ? `≥ ${ratingText(system, from)}`
          : `${ratingText(system, from)}…${ratingText(system, to)}`;
  return `${word} ${runs.map((run) => `${span(run)}: ${words[run.outcome]}`).join("; ")}`;
}

/**
 * The dice of one row: the plain set, or both sets of an edge row.
 *
 * @param {import("@covel/plugin-handlers-utils/dice").CheckDice} dice
 * @param {boolean} both
 */
function diceText(dice, both) {
  const set = (values) => values.join(" ");
  return both && dice.second
    ? `${set(dice.rolls)} / ${set(dice.second)}`
    : set(dice.rolls);
}

/**
 * The table of the turn's checks: one row for each check, and when the
 * system allows an edge, a row for advantage and one for disadvantage.
 *
 * @param {ReadonlyArray<import("@covel/plugin-handlers-utils/dice").CheckDice>} dice
 * @param {import("@covel/plugin-handlers-utils/dice").CheckSystem} system
 * @param {string | undefined} locale
 */
function table(dice, system, locale) {
  const header = [
    pickLocaleText(locale, "判定", "check"),
    pickLocaleText(locale, "骰子", "dice"),
    ...DIFFICULTIES,
  ];
  const edges = system.edge
    ? [
        [undefined, ""],
        ["advantage", pickLocaleText(locale, " 优势", " advantage")],
        ["disadvantage", pickLocaleText(locale, " 劣势", " disadvantage")],
      ]
    : [[undefined, ""]];
  const rows = dice.flatMap((checkDice, index) =>
    edges.map(
      ([edge, label]) =>
        `| ${index + 1}${label} | ${diceText(checkDice, Boolean(edge))} | ${DIFFICULTIES.map(
          (difficulty) => cell(system, checkDice, difficulty, edge, locale),
        ).join(" | ")} |`,
    ),
  );
  return [
    `| ${header.join(" | ")} |`,
    `| ${header.map(() => "---").join(" | ")} |`,
    ...rows,
  ].join("\n");
}

/** What a check rolls, for the story: "1d20", "up to 10d10". */
function rollName(system, locale) {
  if (system.resolution !== "pool") {
    const notation = formatDice(system.dice);
    return system.resolution === "under"
      ? pickLocaleText(
          locale,
          `${notation}，掷出值不超过目标值为成功`,
          `${notation}, at or under the target`,
        )
      : pickLocaleText(
          locale,
          `${notation} 加${ratingWord(system, locale)}`,
          `${notation} plus the ${ratingWord(system, locale)}`,
        );
  }
  return pickLocaleText(
    locale,
    `每点骰数一颗 d${system.sides}，每颗 ≥ ${system.success} 算一个成功`,
    `one d${system.sides} for each die of the rating; each die of ${system.success} or more is a success`,
  );
}

/**
 * Render the turn's checks and the check rules as a markdown block for the
 * narrative engine's prompt. The rules mirror the `check.resolved` event
 * contract declared by `dice-check/recorder`. Consumers of `action-check@1`
 * carry no dice rules of their own, so this block must stay self-contained:
 * everything the narrative needs to resolve and report a check is stated here.
 *
 * The narrative decides the attribute, the difficulty and the edge. It does
 * not choose a die and it does not calculate: each check has one row for
 * each edge, the row gives the outcome for every difficulty, and the rating
 * of each check attribute is pre-computed in the list.
 *
 * @param {ReadonlyArray<import("@covel/plugin-handlers-utils/dice").CheckDice>} dice
 * @param {string | undefined} locale
 * @param {any} plan The check plan of the turn.
 * @param {import("@covel/plugin-handlers-utils/dice").CheckSystem} system
 * @returns {string}
 */
function buildCheckContext(dice, locale, plan, system) {
  const modifiers = modifierBlock(plan, locale, system);
  const word = ratingWord(system, locale);
  const zhNames = {
    easy: "轻松",
    normal: "普通",
    hard: "困难",
    extreme: "极难",
  };
  const step2 = modifiers
    ? pickLocaleText(
        locale,
        `2. 从下方列表选出这个行动用到的属性，把它填入回执的 attribute，${word}从该表读取，填入回执的 modifier。`,
        `2. Choose the attribute in the list below that the action uses, put it in the receipt's \`attribute\`, and read its ${word} in that list; it goes in the receipt's \`modifier\`.`,
      )
    : pickLocaleText(
        locale,
        `2. 没有可用的检定属性，${word}取 0，回执中 modifier 填 0 并省略 attribute。生命、信任等数值不用来检定，不要编造属性或${word}。`,
        `2. No check attribute is available. Use ${word} 0: put 0 in modifier and omit attribute from the receipt. Values such as health or trust are not used for checks. Do not invent an attribute or ${word}.`,
      );
  const edgeStep = system.edge
    ? pickLocaleText(
        locale,
        "3. 情境明显有利（居高临下、出其不意、有人协助）时是优势，回执写 `edge: advantage`，读这次判定的「优势」行；明显不利（看不清、被缠住、仓促）时是劣势，写 `edge: disadvantage`，读「劣势」行。两者都有或都没有时省略 edge，读普通行。",
        "3. When the fiction clearly favours the action (high ground, surprise, help), it has advantage: put `edge: advantage` in the receipt and read the check's advantage row. When it clearly hinders it (unseen, restrained, rushed), it has disadvantage: put `edge: disadvantage` and read the disadvantage row. With both or neither, omit edge and read the plain row.",
      )
    : "";
  const readStep = pickLocaleText(
    locale,
    `${system.edge ? 4 : 3}. 在这次判定所在的行、所选难度所在的列读出结果。不要用别的方法计算结果。`,
    `${system.edge ? 4 : 3}. Read the outcome in the row of the check, in the column of the difficulty. Do not calculate the outcome in another way.`,
  );
  const critical = system.critical
    ? [
        pickLocaleText(
          locale,
          "- 大成功给出超出预期的收获；大失败引入复杂后果，而不是简单的「没成功」。",
          '- A critical success gives more than the player hoped for. A critical failure adds a complication; it is more than "it did not work".',
        ),
      ]
    : [];
  const partial =
    system.resolution !== "under" && system.partial
      ? [
          pickLocaleText(
            locale,
            "- 部分成功（partial-success）：行动做成了，但要付出代价、带来麻烦，或让玩家做出艰难的取舍。",
            "- A partial success (partial-success): the action works, but at a cost, with a complication, or with a hard choice for the player.",
          ),
        ]
      : [];
  const english = [
    "## Dice checks for this turn",
    "",
    `${dice.length} checks are rolled for this turn (${rollName(system, locale)}). The first risky action uses check 1, the second uses check 2, the third uses check 3. You must use them in this order. You must not skip a check.`,
    "",
    "For each action with a real risk of failure (picking a lock, sneaking, persuading, climbing, a move in combat):",
    "",
    `1. Choose the difficulty from the fiction, before you look at the row: ${DIFFICULTIES.map((name) => `${name} (${targetText(system, name)})`).join(", ")}.`,
    step2,
    ...(edgeStep ? [edgeStep] : []),
    readStep,
    "",
    ...(modifiers.length > 0 ? [modifiers, ""] : []),
    table(dice, system, locale),
    "",
    "## Check rules",
    "",
    ...critical,
    ...partial,
    `- When all checks of this turn are resolved and before you write the prose, call emit-event one time with the topic \`check.resolved\`. \`checks\` holds every check in order. Each item has \`action\`, \`modifier\`, \`difficulty\` and \`outcome\`. Include \`attribute\` only when an attribute is used${system.edge ? ", and `edge` only when you read an advantage or disadvantage row" : ""}. The system adds the dice, the target and the total.`,
    "- If an outcome is not the one in the table, the event is rejected and the message gives the correct outcomes. Send the event again with those outcomes, then write the prose to match them.",
    "- An everyday action without a risk of failure gets no check.",
  ].join("\n");
  const simplifiedChinese = [
    "## 本回合判定",
    "",
    `本回合已掷好 ${dice.length} 次判定（${rollName(system, locale)}）。第一个有风险的行动用判定 1，第二个用判定 2，第三个用判定 3。必须按这个顺序使用，不能跳过。`,
    "",
    "对每个**有失败风险**的行动（撬锁、潜行、说服、攀爬、战斗动作等）：",
    "",
    `1. 先根据情境定难度，定好之前不要看那一行：${DIFFICULTIES.map((name) => `${zhNames[name]} ${name}（${targetText(system, name)}）`).join("、")}。`,
    step2,
    ...(edgeStep ? [edgeStep] : []),
    readStep,
    "",
    ...(modifiers.length > 0 ? [modifiers, ""] : []),
    table(dice, system, locale),
    "",
    "## 判定规则",
    "",
    ...critical,
    ...partial,
    `- 在本回合全部判定完成后、写正文之前，用 emit-event 发射**一次** \`check.resolved\` 事件。\`checks\` 按顺序放入每一次判定，每项包含 \`action\`、\`modifier\`、\`difficulty\` 和 \`outcome\`。仅在使用属性时填写 \`attribute\`${system.edge ? "，仅在读了优势或劣势行时填写 `edge`" : ""}。骰子、目标值和合计由系统补上。`,
    "- 如果某项 outcome 与表中结果不一致，事件会被退回，退回消息给出正确结果。按那些结果重新发射事件，再据此写正文。",
    "- 无失败风险的日常行动不判定。",
  ].join("\n");
  return pickLocaleText(locale, simplifiedChinese, english);
}
