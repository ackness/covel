import {
  compareCondition,
  conditionOperatorOf,
  readConditionPath,
} from "@covel/plugin-handlers-utils/conditions";
import { resolveI18nText, translate } from "@covel/plugin-handlers-utils";

const sourceKeys = ["dimension", "time", "turn"];

function valueForCondition(condition, state) {
  if (typeof condition.dimension === "string") {
    const dimension = state.dimensions?.[condition.dimension];
    return readConditionPath(dimension?.value, condition.path);
  }
  if (typeof condition.time === "string")
    return readConditionPath(state.time, condition.time);
  if (condition.turn === true) return state.turn;
  return undefined;
}

export function evaluateCondition(condition, state) {
  if (!condition) return true;
  if (Array.isArray(condition.all))
    return condition.all.every((item) => evaluateCondition(item, state));
  if (Array.isArray(condition.any))
    return condition.any.some((item) => evaluateCondition(item, state));
  if (condition.not) return !evaluateCondition(condition.not, state);
  if (typeof condition !== "object" || condition === null) return false;
  if (!sourceKeys.some((key) => Object.hasOwn(condition, key))) return false;
  const operator = conditionOperatorOf(condition);
  if (!operator) return false;
  return compareCondition(
    operator,
    valueForCondition(condition, state),
    condition[operator],
  );
}

export function text(value, locale) {
  return resolveI18nText(value, locale)?.trim() ?? "";
}

export function normalizeFlow(row, locale) {
  const value = row?.value;
  if (!value || typeof value !== "object") return null;
  const flow = { ...value, id: value.id ?? row.key };
  if (typeof flow.id !== "string" || !Array.isArray(flow.stages)) return null;
  return {
    id: flow.id,
    title: text(flow.title, locale) || flow.id,
    description: text(flow.description, locale),
    stages: flow.stages
      .filter((stage) => stage && typeof stage.id === "string")
      .map((stage) => ({
        ...stage,
        title: text(stage.title, locale) || stage.id,
        brief: text(stage.brief, locale),
        goals: Array.isArray(stage.goals)
          ? stage.goals.map((goal) => text(goal, locale)).filter(Boolean)
          : [],
        tags: Array.isArray(stage.tags)
          ? stage.tags.filter((tag) => typeof tag === "string")
          : [],
      })),
  };
}

export function stageView(flow, stage, status) {
  return {
    flowId: flow.id,
    title: flow.title,
    stageId: stage.id,
    stageTitle: stage.title,
    brief: stage.brief,
    goals: stage.goals,
    tags: stage.tags,
    status,
  };
}

export function stageState(flow, progress, state) {
  const saved = progress?.value;
  const savedIndex = Number.isInteger(saved?.stageIndex)
    ? saved.stageIndex
    : -1;
  if (savedIndex >= 0 && savedIndex < flow.stages.length) {
    const stage = flow.stages[savedIndex];
    const complete =
      saved.status === "complete" ||
      Boolean(
        stage.completeWhen && evaluateCondition(stage.completeWhen, state),
      );
    return {
      index: savedIndex,
      stage,
      status: complete ? "complete" : "active",
    };
  }
  const stage = flow.stages[0];
  if (!stage || !evaluateCondition(stage.when, state)) return null;
  return { index: 0, stage, status: "active" };
}

export function nextStage(flow, current, state) {
  if (current?.status !== "complete") return null;
  const index = current.index + 1;
  const stage = flow.stages[index];
  if (!stage || !evaluateCondition(stage.when, state)) return null;
  return { index, stage, status: "active" };
}

export function storyContext(flows, ctx) {
  if (!flows.length) return null;
  const sections = flows.map((flow) => {
    const lines = [`${flow.title} — ${flow.stageTitle}`, flow.brief];
    if (flow.status === "complete")
      lines.push(
        translate(
          ctx,
          "The current stage is complete. Keep the next step gated by the world state.",
        ),
      );
    if (flow.goals.length)
      lines.push(flow.goals.map((goal) => `- ${goal}`).join("\n"));
    return lines.filter(Boolean).join("\n");
  });
  return {
    title: translate(ctx, "World Flow"),
    content: sections.join("\n\n"),
  };
}

export function outputFor(flows, changed = [], ctx) {
  return {
    schemaVersion: 1,
    flows,
    changed,
    storyContext: storyContext(flows, ctx),
  };
}

export function flowState(ctx) {
  const time = ctx.inputs?.worldTime?.value ?? {};
  return {
    dimensions: ctx.world?.dimensions ?? {},
    time: {
      ...time,
      ...(time.elapsedSinceStart === undefined &&
      time.summary?.elapsedSinceStart !== undefined
        ? { elapsedSinceStart: time.summary.elapsedSinceStart }
        : {}),
    },
    turn: Number.isInteger(ctx.logicalTurn) ? ctx.logicalTurn : 1,
  };
}
