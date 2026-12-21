import {
  makeProposal,
  withPendingProposals,
} from "@covel/plugin-handlers-utils";
import {
  DIMENSION_DATA_NAMESPACE,
  applyDimensionTransitions,
  dimensionRecordSchema,
  dimensionUpdatePayloadSchema,
} from "@covel/plugin-handlers-utils/dimensions";

/**
 * Evaluates clock-derived (`x-derive`) fields and embedded deterministic
 * `transitions` in topological order across dimensions.
 *
 * Runs after `dimension-tracker` so the overlaid values in
 * `ctx.world.dimensions` already include this turn's tracker updates while
 * `ctx.store.listPluginData("_dimensions")` supplies each dimension's full
 * definition (`transitions`), persisted `transitionState`, and pre-tracker
 * committed value (`prevValues`).
 */
export default async function handler(ctx) {
  const rawElapsed = ctx.inputs?.worldTime?.value?.elapsedSinceStart;
  const hasClock = typeof rawElapsed === "number" && Number.isFinite(rawElapsed);
  const snapshot = ctx.world?.dimensions ?? {};

  const storedById = new Map();
  if (typeof ctx.store?.listPluginData === "function") {
    const rows = await ctx.store.listPluginData(DIMENSION_DATA_NAMESPACE);
    for (const row of rows) {
      storedById.set(row.key, dimensionRecordSchema.parse(row.value));
    }
  }

  const records = {};
  const prevValues = {};
  let hasTransitions = false;
  for (const [id, entry] of Object.entries(snapshot)) {
    const stored = storedById.get(id);
    if (stored) {
      if (stored.definition.transitions?.length) hasTransitions = true;
      prevValues[id] = stored.value;
      records[id] = {
        ...stored,
        value: entry.value,
        version: entry.version,
      };
    } else {
      prevValues[id] = entry.value;
      records[id] = {
        definition: {
          name: entry.name,
          ...(entry.description !== undefined
            ? { description: entry.description }
            : {}),
          schema: entry.schema,
          initialValue: entry.value,
        },
        value: entry.value,
        version: entry.version,
      };
    }
  }

  if (!hasClock && !hasTransitions) {
    return { outcome: "success", value: { updated: [] } };
  }

  const updates = applyDimensionTransitions(records, {
    ...(hasClock ? { clock: { elapsedSinceStart: rawElapsed } } : {}),
    prevValues,
  });

  const result = {
    outcome: "success",
    value: {
      updated: updates.map((update) => update.id),
      ...(hasClock ? { elapsedSinceStart: rawElapsed } : {}),
    },
  };
  if (!updates.length) return result;
  return withPendingProposals(result, [
    makeProposal(
      ctx,
      new Date().toISOString(),
      "dimension.update",
      dimensionUpdatePayloadSchema.parse({ updates }),
    ),
  ]);
}
