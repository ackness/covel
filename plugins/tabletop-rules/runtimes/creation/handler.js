import {
  actingCharacterOf,
  resolveI18nText,
  translate,
} from "@covel/plugin-handlers-utils";
import { creationRules, validateAllocation } from "../../lib/rules.js";

export default async function (ctx) {
  const session = await ctx.store.getSession();
  const inSetup = session?.phase === "setup";
  const storedRules = await ctx.pluginData.get("setup", "rules");
  const allocated = await ctx.pluginData.get("setup", "allocated");
  const offered = await ctx.pluginData.get("setup", "offered");
  const player = actingCharacterOf(
    ctx.playerActions ?? [],
    ctx.world?.characters ?? [],
    ctx.world?.seats ?? [],
  );
  const playerId = player?.id;

  // Derive and freeze the rules from ctx.world.characterSchema: the
  // execution view includes committed schema and successful upstream schema
  // proposals. Rules serve later checks independently of the player; the player
  // only gates the form and its application.
  const rules =
    storedRules ??
    creationRules(
      await resolveSchema(ctx),
      await ctx.pluginData.get("rules", "creation"),
      ctx.locale,
    );
  if (!storedRules && rules) await ctx.pluginData.set("setup", "rules", rules);

  const formId = `${ctx.pluginId}-allocation`;
  const voided = await ctx.pluginData.get("setup", "voided");
  const submissions = await ctx.store.listPlayerInputs();
  const submitted = submissions.findLast(
    (input) => input.formId === formId && input.id !== voided?.submissionId,
  );

  if (submitted && allocated?.submissionId !== submitted.id) {
    if (!player) {
      // The submission's player is still riding an uncommitted proposal from
      // an earlier execution; it becomes visible once that turn commits.
      return { outcome: "success", completion: "pending", value: {} };
    }
    if (!rules) throw new Error("Point-buy rules vanished after submission");
    const error = validateAllocation(submitted.values, rules, ctx);
    if (error) {
      // The form validator refuses such values before they are stored, so
      // this submission got past it. Failing here would fail on every later
      // run with the same stored values: set it aside and ask again.
      await ctx.pluginData.set("setup", "voided", {
        submissionId: submitted.id,
      });
      const form = await allocationForm(ctx, formId, rules, submitted.values);
      return {
        outcome: "success",
        completion: "pending",
        value: { playerId, rules },
        effects: {
          interactions: [
            {
              ...form,
              notice: typeof error === "string" ? error : error.message,
            },
          ],
        },
      };
    }
    const fields = {};
    for (const attribute of rules.attributes) {
      fields[attribute.id] = submitted.values[attribute.id];
    }
    await ctx.tools.call("sync-characters", {
      updates: [{ id: player.id, fields }],
    });
    await ctx.pluginData.set("setup", "allocated", {
      submissionId: submitted.id,
    });
    return {
      outcome: "success",
      completion: "done",
      value: {
        playerId,
        rules,
        narrativeOutput: translate(ctx, "Starting ability points applied."),
      },
    };
  }

  if (submitted || allocated) {
    // A retry or restart after the allocation already committed: stay settled
    // without re-applying the patch.
    return {
      outcome: "success",
      completion: "done",
      value: { playerId, ...(rules ? { rules } : {}) },
    };
  }

  if (!playerId) {
    // The character-creation provider has not produced a player yet. While
    // the session is still opening, wait for it instead of competing with its
    // form; once the game is running there is nothing left to allocate onto.
    return inSetup
      ? { outcome: "success", completion: "pending", value: {} }
      : { outcome: "success", completion: "done", value: {} };
  }

  if (!rules) {
    // The world configured no rules and exposes no allocatable attributes:
    // allocation is unavailable, so settle silently without blocking setup or
    // the check runtime.
    return {
      outcome: "success",
      completion: "done",
      value: { playerId },
    };
  }

  if (!inSetup) {
    // Late enable (or re-enable after an earlier allocation): initialize the
    // rules for checks without re-asking the player.
    return {
      outcome: "success",
      completion: "done",
      value: { playerId, rules },
    };
  }

  if (offered) {
    // The allocation form is already pending; keep waiting for the player
    // instead of emitting a duplicate form every turn.
    return { outcome: "success", completion: "pending", value: {} };
  }

  // Opening flow: the identity/personality form already created the player;
  // offer the allocation form on top of those fields. Rules freeze at first
  // display so later configuration changes cannot alter a shown form.
  const form = await allocationForm(ctx, formId, rules);
  await ctx.pluginData.set("setup", "offered", { formId });
  return {
    outcome: "success",
    completion: "pending",
    value: { playerId, rules },
    effects: { interactions: [form] },
  };
}

/**
 * The allocation form. `earlier` holds the values of a submission that was
 * set aside: each one still inside its range stays filled in.
 */
async function allocationForm(ctx, formId, rules, earlier) {
  const schemaAttributes = new Map(
    (ctx.world?.characterSchema?.attributes ?? []).map((attribute) => [
      attribute.id,
      attribute,
    ]),
  );
  const firstBase = rules.attributes[0]?.base;
  const uniformBase =
    Number.isSafeInteger(firstBase) &&
    rules.attributes.every((attribute) => attribute.base === firstBase);
  const description = uniformBase
    ? translate(
        ctx,
        "Each attribute starts at {base} (minimum) with {budget} extra points to spend. Raising an attribute uses remaining points; lowering it refunds them. Spend all {budget} points to continue.",
        { base: firstBase, budget: rules.budget },
      )
    : translate(
        ctx,
        "Each attribute starts at its base value (minimum) with {budget} extra points to spend. Raising an attribute uses remaining points; lowering it refunds them. Spend all {budget} points to continue.",
        { budget: rules.budget },
      );
  // A cost table needs listing: the stepper alone hides why a point costs two.
  const costs = rules.costs
    ? translate(
        ctx,
        "Higher values cost more. Total cost of each value: {table}.",
        {
          table: rules.costs
            .map(
              (cost, steps) =>
                `${uniformBase ? firstBase + steps : `+${steps}`} = ${cost}`,
            )
            .join(", "),
        },
      )
    : "";
  const result = await ctx.tools.call("create-form", {
    formId,
    title: translate(ctx, "Starting ability points: spread {budget} points", {
      budget: rules.budget,
    }),
    description: costs ? `${description} ${costs}` : description,
    budget: {
      total: rules.budget,
      mode: "exact",
      fields: rules.attributes.map((attribute) => ({
        name: attribute.id,
        base: attribute.base,
        ...(rules.costs ? { costs: rules.costs } : {}),
      })),
    },
    fields: rules.attributes.map((attribute) => {
      const value = earlier?.[attribute.id];
      const fieldDescription = resolveI18nText(
        schemaAttributes.get(attribute.id)?.description,
        ctx.locale,
      )?.trim();
      return {
        type: "number",
        name: attribute.id,
        label: attribute.label,
        ...(fieldDescription ? { description: fieldDescription } : {}),
        min: attribute.base,
        max: attribute.max,
        step: 1,
        control: "stepper",
        defaultValue:
          Number.isSafeInteger(value) &&
          value >= attribute.base &&
          value <= attribute.max
            ? value
            : attribute.base,
        required: true,
      };
    }),
    validation: { name: "point-buy", data: rules },
    submitLabel: translate(ctx, "Confirm points"),
    narrativeTemplate: translate(ctx, "Starting ability points chosen."),
  });
  return result.interaction;
}

/** Read the execution view, including the schema generated upstream. */
async function resolveSchema(ctx) {
  return ctx.world.characterSchema;
}
