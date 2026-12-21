import {
  compareCondition3,
  conditionOperatorOf,
  evaluateConditionTree3,
  readConditionPathStrict,
} from "@covel/plugin-handlers-utils/conditions";
import {
  compareText,
  resolveI18nText,
  translate,
} from "@covel/plugin-handlers-utils";

export const MAX_FLOW_ITEMS = 32;

const sourceKeys = ["dimension", "time", "turn"];

function resolveLeaf3(leaf, state, issues) {
  const presentSources = sourceKeys.filter((key) => Object.hasOwn(leaf, key));
  if (presentSources.length !== 1) {
    issues.push("condition leaf must name exactly one source");
    return "undecided";
  }
  const operator = conditionOperatorOf(leaf);
  if (!operator) {
    issues.push("condition leaf must name exactly one operator");
    return "undecided";
  }
  const source = presentSources[0];
  if (source === "dimension") {
    if (typeof leaf.dimension !== "string" || !leaf.dimension) {
      issues.push("dimension name must be a non-empty string");
      return "undecided";
    }
    if (
      !state?.dimensions ||
      typeof state.dimensions !== "object" ||
      !Object.hasOwn(state.dimensions, leaf.dimension)
    ) {
      issues.push(`unknown dimension: ${leaf.dimension}`);
      return "undecided";
    }
    const entry = state.dimensions[leaf.dimension];
    if (!entry || typeof entry !== "object" || !Object.hasOwn(entry, "value")) {
      issues.push(`unavailable dimension value: ${leaf.dimension}`);
      return "undecided";
    }
    const lookup = readConditionPathStrict(entry.value, leaf.path);
    if (!lookup.containerAvailable && lookup.reason) issues.push(lookup.reason);
    return compareCondition3(operator, lookup, leaf[operator]);
  }
  if (source === "time") {
    if (typeof leaf.time !== "string" || !leaf.time) {
      issues.push("time field must be a non-empty string");
      return "undecided";
    }
    if (!state?.time || typeof state.time !== "object") {
      issues.push("world time is unavailable");
      return "undecided";
    }
    const lookup = readConditionPathStrict(state.time, leaf.time);
    if (!lookup.containerAvailable && lookup.reason) issues.push(lookup.reason);
    return compareCondition3(operator, lookup, leaf[operator]);
  }
  if (source === "turn") {
    if (leaf.turn !== true) {
      issues.push("turn source must be true");
      return "undecided";
    }
    if (Object.hasOwn(leaf, "path") && leaf.path !== undefined) {
      issues.push("turn condition cannot specify path");
      return "undecided";
    }
    if (!Number.isInteger(state?.turn)) {
      issues.push("session turn is unavailable");
      return "undecided";
    }
    return compareCondition3(
      operator,
      { containerAvailable: true, found: true, value: state.turn },
      leaf[operator],
    );
  }
  return "undecided";
}

/**
 * Three-valued condition evaluation for flow stage gates (`"true"`, `"false"`,
 * `"undecided"`). Missing dimensions, missing fields, invalid paths, and
 * missing time yield `"undecided"` and never flip under `not`.
 */
export function evaluateCondition3(condition, state) {
  if (condition === undefined || condition === null) return "true";
  const { status } = evaluateConditionTree3(condition, (leaf, issues) =>
    resolveLeaf3(leaf, state, issues),
  );
  return status;
}

/** Boolean gate check: only `"true"` satisfies a stage `when` / `completeWhen`. */
export function evaluateCondition(condition, state) {
  return evaluateCondition3(condition, state) === "true";
}

export function text(value, locale) {
  return resolveI18nText(value, locale)?.trim() ?? "";
}

export function normalizeFlow(row, locale) {
  const value = row?.value;
  if (!value || typeof value !== "object") return null;
  const flow = { ...value, id: value.id ?? row.key };
  if (
    typeof flow.id !== "string" ||
    !flow.id.trim() ||
    !Array.isArray(flow.stages) ||
    flow.stages.length === 0
  )
    return null;

  const seenStageIds = new Set();
  const stages = [];
  for (const stage of flow.stages) {
    if (!stage || typeof stage.id !== "string" || !stage.id.trim()) return null;
    if (seenStageIds.has(stage.id)) return null;
    seenStageIds.add(stage.id);
    stages.push({
      ...stage,
      title: text(stage.title, locale) || stage.id,
      brief: text(stage.brief, locale),
      goals: Array.isArray(stage.goals)
        ? stage.goals.map((goal) => text(goal, locale)).filter(Boolean)
        : [],
      tags: Array.isArray(stage.tags)
        ? stage.tags.filter((tag) => typeof tag === "string")
        : [],
    });
  }

  return {
    id: flow.id,
    title: text(flow.title, locale) || flow.id,
    description: text(flow.description, locale),
    stages,
  };
}

export function sortFlows(flows) {
  return [...flows].sort((a, b) => compareText(a.id, b.id));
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

/**
 * Restore progress strictly by `saved.stageId` (never by raw `stageIndex`).
 * If saved progress names a stage ID no longer present in `flow.stages`,
 * returns `null` rather than silently shifting onto a different stage.
 */
export function stageState(flow, progress, state) {
  const saved = progress?.value;
  if (saved && typeof saved === "object") {
    if (typeof saved.stageId !== "string" || !saved.stageId) return null;
    const index = flow.stages.findIndex((item) => item.id === saved.stageId);
    if (index < 0) return null;
    const stage = flow.stages[index];
    const complete =
      saved.status === "complete" ||
      Boolean(
        stage.completeWhen &&
          evaluateCondition3(stage.completeWhen, state) === "true",
      );
    return {
      index,
      stage,
      status: complete ? "complete" : "active",
    };
  }
  const stage = flow.stages[0];
  if (!stage || evaluateCondition3(stage.when, state) !== "true") return null;
  return { index: 0, stage, status: "active" };
}

export function nextStage(flow, current, state) {
  if (current?.status !== "complete") return null;
  const index = current.index + 1;
  const stage = flow.stages[index];
  if (!stage || evaluateCondition3(stage.when, state) !== "true") return null;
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
  const boundedFlows = flows.slice(0, MAX_FLOW_ITEMS);
  const boundedChanged = changed.slice(0, MAX_FLOW_ITEMS);
  return {
    schemaVersion: 1,
    flows: boundedFlows,
    changed: boundedChanged,
    storyContext: storyContext(boundedFlows, ctx),
  };
}

export function flowState(ctx) {
  const rawTime = ctx.inputs?.worldTime?.value;
  const time =
    rawTime && typeof rawTime === "object"
      ? {
          ...rawTime,
          ...(rawTime.elapsedSinceStart === undefined &&
          rawTime.summary?.elapsedSinceStart !== undefined
            ? { elapsedSinceStart: rawTime.summary.elapsedSinceStart }
            : {}),
        }
      : undefined;
  return {
    dimensions: ctx.world?.dimensions ?? {},
    time,
    turn: Number.isInteger(ctx.logicalTurn) ? ctx.logicalTurn : 1,
  };
}
