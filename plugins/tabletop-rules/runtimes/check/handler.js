import {
  actingCharacterOf,
  pickLocaleText,
  translate,
} from "@covel/plugin-handlers-utils";
import {
  attributeRating,
  DEFAULT_CHECK_SYSTEM,
  DIFFICULTIES,
  readCheckSystem,
  resolveSystemCheck,
  rollCheck,
} from "@covel/plugin-handlers-utils/dice";

/**
 * The world's check system (`check.system@1`), the one `dice-check` reads
 * too, or the default d20 system. Unreadable data falls back to the default.
 */
async function loadSystem(ctx) {
  const rows = ctx.pluginData?.list ? await ctx.pluginData.list("system") : [];
  const read = readCheckSystem(rows[0]?.value);
  return read.ok ? read.system : DEFAULT_CHECK_SYSTEM;
}

export default async function (ctx) {
  const rules =
    ctx.inputs?.rules?.value ?? (await ctx.pluginData.get("setup", "rules"));
  if (!rules?.attributes?.length) {
    // The world has no point-buy rules (allocation was skipped): stay inert
    // instead of failing every turn.
    if (ctx.manualPayload?.openForm === true) {
      throw new Error(
        translate(
          ctx,
          "This world has no abilities to check, so ability checks are unavailable.",
        ),
      );
    }
    return {
      outcome: "success",
      value: { receipt: null },
    };
  }
  const player = actingCharacterOf(
    ctx.playerActions ?? [],
    ctx.world?.characters ?? [],
    ctx.world?.seats ?? [],
  );
  if (!player) throw new Error("Create a player character before rolling");
  const system = await loadSystem(ctx);
  if (ctx.manualPayload?.openForm === true) return openForm(ctx, rules, system);
  const sourceTurn = ctx.execution?.sourceTurnId ?? ctx.turnId;
  const previous = await ctx.pluginData.get("turn-checks", sourceTurn);
  if (previous) return settled(previous, ctx.locale);
  const submissions = await ctx.store.listPlayerInputs();
  const submitted = submissions.findLast((input) =>
    input.formId.startsWith(`${ctx.pluginId}-check-`),
  );
  let receipt;
  if (submitted) {
    const saved = await ctx.pluginData.get("checks", submitted.id);
    if (saved?.resolvedTurnId === sourceTurn) receipt = saved;
    if (!saved) {
      const { attribute, difficulty, action, edge } = submitted.values;
      if (typeof action !== "string" || !action.trim())
        throw new Error("Describe the attempted action");
      const rule = rules.attributes.find((item) => item.id === attribute);
      const edged = edge === "advantage" || edge === "disadvantage";
      if (
        !rule ||
        !DIFFICULTIES.includes(difficulty) ||
        (edged && !system.edge)
      )
        throw new Error("Invalid check request");
      const score = player.fields?.[attribute];
      if (!Number.isSafeInteger(score))
        throw new Error("The selected attribute is not numeric");
      // The same SDK rules and system as `dice-check`.
      const modifier = attributeRating(
        system,
        score,
        ctx.world?.characterSchema?.attributes?.find(
          (declared) => declared.id === attribute,
        ),
      );
      const result = resolveSystemCheck(
        system,
        rollCheck(system, ctx.random.int),
        modifier,
        difficulty,
        edged ? edge : undefined,
      );
      receipt = {
        submissionId: submitted.id,
        action: action.trim(),
        resolvedTurnId: sourceTurn,
        characterId: player.id,
        attribute,
        score,
        modifier,
        difficulty,
        ...(result.edge ? { edge: result.edge } : {}),
        dice: result.dice,
        target: result.target,
        total: result.score,
        roll: result.text,
        outcome: result.outcome,
      };
      await ctx.pluginData.set("checks", submitted.id, receipt);
      await ctx.pluginData.set("turn-checks", sourceTurn, receipt);
    }
  }
  return settled(receipt, ctx.locale);
}

/**
 * What the narrative reads. Both check markers stay English because the
 * narrative prompts name them in both languages; the rest is an instruction.
 */
function settled(receipt, locale) {
  // The model reads the check, not the rows it is stored under or whose
  // character it is.
  const {
    submissionId: _submission,
    resolvedTurnId: _turn,
    characterId: _character,
    ...check
  } = receipt ?? {};
  return {
    outcome: "success",
    value: {
      receipt: receipt ?? null,
      checkContext: receipt
        ? pickLocaleText(
            locale,
            `Settled tabletop check（不要重掷，也不要改动结果）：${JSON.stringify(check)}`,
            `Settled tabletop check (do not reroll or change the result): ${JSON.stringify(check)}`,
          )
        : pickLocaleText(
            locale,
            "No tabletop check submitted（本回合没有提交跑团检定，不要编造掷骰）",
            "No tabletop check submitted. Do not invent a roll.",
          ),
    },
  };
}

async function openForm(ctx, rules, system) {
  const form = await ctx.tools.call("create-form", {
    formId: `${ctx.pluginId}-check-${ctx.turnId}`,
    title: translate(ctx, "Ability check"),
    fields: [
      {
        type: "text",
        name: "action",
        label: translate(ctx, "Attempted action"),
        required: true,
      },
      {
        type: "select",
        name: "attribute",
        label: translate(ctx, "Ability"),
        required: true,
        options: rules.attributes.map((attribute) => ({
          value: attribute.id,
          label: attribute.label,
        })),
      },
      {
        type: "select",
        name: "difficulty",
        label: translate(ctx, "Difficulty"),
        required: true,
        defaultValue: "normal",
        options: [
          { value: "easy", label: translate(ctx, "Easy") },
          { value: "normal", label: translate(ctx, "Normal") },
          { value: "hard", label: translate(ctx, "Hard") },
          { value: "extreme", label: translate(ctx, "Very hard") },
        ],
      },
      ...(system.edge
        ? [
            {
              type: "select",
              name: "edge",
              label: translate(ctx, "Advantage"),
              required: true,
              defaultValue: "none",
              options: [
                { value: "none", label: translate(ctx, "Neither") },
                {
                  value: "advantage",
                  label: translate(
                    ctx,
                    "Advantage: roll twice, keep the better",
                  ),
                },
                {
                  value: "disadvantage",
                  label: translate(
                    ctx,
                    "Disadvantage: roll twice, keep the worse",
                  ),
                },
              ],
            },
          ]
        : []),
    ],
    submitLabel: translate(ctx, "Roll the check"),
    narrativeTemplate: "{{action}}",
  });
  return {
    outcome: "success",
    value: {},
    effects: { interactions: [form.interaction] },
  };
}
