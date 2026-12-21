import {
  flowState,
  normalizeFlow,
  outputFor,
  sortFlows,
  stageState,
  stageView,
} from "../../lib/flow.js";

export default async function handler(ctx) {
  const rows = await ctx.store.listPluginData("flows");
  const progress = new Map(
    (await ctx.store.listPluginData("progress")).map((row) => [row.key, row]),
  );
  const state = flowState(ctx);
  const flows = sortFlows(
    rows.map((row) => normalizeFlow(row, ctx.locale)).filter(Boolean),
  ).flatMap((flow) => {
    const current = stageState(flow, progress.get(flow.id), state);
    if (!current) return [];
    return [stageView(flow, current.stage, current.status)];
  });
  return { outcome: "success", value: outputFor(flows, [], ctx) };
}
