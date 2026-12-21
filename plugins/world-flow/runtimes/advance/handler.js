import {
  MAX_FLOW_ITEMS,
  flowState,
  nextStage,
  normalizeFlow,
  outputFor,
  sortFlows,
  stageState,
  stageView,
} from "../../lib/flow.js";

export default async function handler(ctx) {
  const rows = await ctx.store.listPluginData("flows");
  const progressRows = await ctx.store.listPluginData("progress");
  const progress = new Map(progressRows.map((row) => [row.key, row]));
  const state = flowState(ctx);
  const flows = sortFlows(
    rows.map((row) => normalizeFlow(row, ctx.locale)).filter(Boolean),
  );
  const changed = [];
  const views = [];

  for (const flow of flows) {
    const saved = progress.get(flow.id);
    const current = stageState(flow, saved, state);
    if (!current) continue;

    let selected = current;
    let enteredTurn = Number.isInteger(saved?.value?.enteredTurn)
      ? saved.value.enteredTurn
      : state.turn;
    let status = current.status;
    const next = saved ? nextStage(flow, current, state) : null;
    if (!saved) {
      changed.push({
        flowId: flow.id,
        stageId: current.stage.id,
        turn: state.turn,
      });
    } else if (next) {
      selected = next;
      enteredTurn = state.turn;
      status = "active";
      changed.push({
        flowId: flow.id,
        stageId: next.stage.id,
        turn: state.turn,
      });
    } else if (current.status === "complete") {
      status = "complete";
    }

    const value = {
      ...stageView(flow, selected.stage, status),
      stageIndex: selected.index,
      enteredTurn,
      ...(status === "complete"
        ? { completedTurn: saved?.value?.completedTurn ?? state.turn }
        : {}),
    };
    if (JSON.stringify(value) !== JSON.stringify(saved?.value))
      await ctx.pluginData.set("progress", flow.id, value);
    views.push(stageView(flow, selected.stage, status));
  }

  const boundedChanged = changed.slice(0, MAX_FLOW_ITEMS);
  const events = boundedChanged.map((entry) => {
    const flow = flows.find((item) => item.id === entry.flowId);
    const stage = flow?.stages.find((item) => item.id === entry.stageId);
    return {
      topic: "world-flow.stage-entered",
      data: {
        flowId: entry.flowId,
        stageId: entry.stageId,
        stageIndex:
          flow?.stages.findIndex((item) => item.id === entry.stageId) ?? 0,
        turn: entry.turn,
        tags: stage?.tags ?? [],
      },
    };
  });

  return {
    outcome: "success",
    value: outputFor(views, boundedChanged, ctx),
    ...(events.length ? { effects: { events } } : {}),
  };
}
