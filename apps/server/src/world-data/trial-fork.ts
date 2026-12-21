import {
  DIMENSION_SETTLEMENT_NAMESPACE,
  type WorldDimensions,
} from "@covel/shared";
import {
  conditionFingerprint,
  isShorthandJudgeTextMap,
  outcomeConditionFingerprint,
} from "@covel/context";
import type { TrialForkCheckResult } from "@covel/shared/world-content";
import type {
  DataStore,
  SessionRecord,
  SnapshotPayload,
  WorldRevisionRecord,
  SessionReceiverBinding,
} from "@covel/store";
import { isRecord } from "../lib/is-record.js";
import { canonicalJson } from "./digest.js";
import { planBinding, type BindingPlan } from "./v2-binder.js";
import {
  contentRecords,
  resolveRevision,
  type ResolvedRecord,
} from "./v2-resolver.js";
import type { PluginCatalogue } from "./validate-world-package.js";

export async function planFork(
  store: DataStore,
  parent: SessionRecord,
  snapshot: SnapshotPayload,
  registry: PluginCatalogue,
  active: readonly string[],
  target?: string,
) {
  const binding =
    snapshot.worldBinding === undefined
      ? await store.getSessionWorldBinding(parent.id)
      : snapshot.worldBinding;
  const targetWorldRevisionId = target ?? binding?.worldRevisionId ?? "unbound";
  const issues: TrialForkCheckResult["issues"] = [];
  const issue = (code: string, message: string) =>
    issues.push({ code, message });
  let plan: BindingPlan | undefined;
  let pluginData = snapshot.pluginData;
  if (target) {
    if (!parent.worldId || !binding || binding.worldId !== parent.worldId)
      issue("missing_binding", "Parent has no world binding.");
    if (snapshot.suspensions.length)
      issue("unresolved_suspension", "Resume the suspended execution first.");
    if (
      pluginData.some(
        (row) =>
          row.namespace === DIMENSION_SETTLEMENT_NAMESPACE &&
          isRecord(row.value) &&
          row.value.status === "pending-settlement",
      )
    )
      issue("pending_settlement", "Settle pending dimensions first.");
  }
  function result() {
    const check: TrialForkCheckResult = {
      eligible: !issues.length,
      targetWorldRevisionId,
      issues,
    };
    return { binding, check, plan, pluginData };
  }
  if (!binding) return result();
  const revision = await store.getWorldRevision(targetWorldRevisionId);
  if (!revision || revision.worldId !== parent.worldId) {
    issue(
      "invalid_revision",
      "The target revision is unavailable for this world.",
    );
    return result();
  }
  if (
    !revision.availableLocales.includes(
      snapshot.session.locale ?? binding.locale,
    )
  ) {
    issue("locale_unavailable", "The session locale is unavailable.");
    return result();
  }
  try {
    plan = await planBinding(
      revision,
      binding.locale,
      registry,
      active,
      binding,
    );
    if (!target) return result();
    const old = await store.getWorldRevision(binding.worldRevisionId);
    if (!old) throw new Error("Missing parent revision");
    const prior = await resolveRevision(old, binding.locale, registry);
    const records = contentRecords(revision);
    const before = contentRecords(old);
    if (
      before.some((a) =>
        records.some(
          (b) =>
            a.contract === b.contract &&
            a.key === b.key &&
            a.visibility !== b.visibility,
        ),
      )
    )
      issue("visibility_changed", "Record visibility changed.");
    for (const b of binding.receiverBindings) {
      const matched = plan.receivers.find(
        (r) =>
          r.contract === b.contract &&
          r.pluginId === b.pluginId &&
          r.namespace === b.namespace &&
          r.visibility === b.visibility &&
          r.readMode === b.readMode,
      );
      if (
        !matched ||
        !records.some(
          (r) => r.contract === b.contract && r.visibility === b.visibility,
        )
      )
        issue(
          "receiver_mismatch",
          "A bound contract is missing or changed receiver bounds.",
        );
      if (b.contract === "world.flow@1") {
        const definitions = plan.records;
        pluginData = pluginData.map((row) => {
          if (
            row.pluginId !== b.pluginId ||
            !isRecord(row.value) ||
            typeof row.value.stageId !== "string"
          )
            return row;
          const saved = row.value;
          const flow = definitions.find(
            (x) =>
              x.contract === b.contract &&
              x.visibility === b.visibility &&
              x.key === (saved.flowId ?? row.key),
          )?.value;
          const stageIndex =
            isRecord(flow) && Array.isArray(flow.stages)
              ? flow.stages.findIndex(
                  (stage) => isRecord(stage) && stage.id === saved.stageId,
                )
              : -1;
          if (stageIndex < 0)
            issue("flow_stage_removed", "A saved flow stage no longer exists.");
          return { ...row, value: { ...saved, stageIndex } };
        });
      }
    }
    if (
      schemaShape(prior.dimensions, old.manifest.characterSchema) !==
      schemaShape(plan.dimensions, revision.manifest.characterSchema)
    )
      issue("schema_changed", "Mutable state requires matching schemas.");
    pluginData = pluginData.filter(
      keepSemanticState(binding.receiverBindings, plan.records, binding.locale),
    );
  } catch {
    issue("invalid_content", "The target content failed validation.");
  }
  return result();
}

// The same question can appear under multiple events or leaves. A digest
// authorizes only the exact state key produced by that condition.
function keepSemanticState(
  bindings: readonly SessionReceiverBinding[],
  records: readonly ResolvedRecord[],
  locale: string,
) {
  const contract = "story.events@1";
  const owners = new Set(
    bindings
      .filter((b) => b.contract === contract && b.visibility === "hidden")
      .map((b) => b.pluginId),
  );
  if (!owners.size) return () => true;
  const judgments = new Map<string, string>();
  const armed = new Map<string, string>();
  const pending = new Map<string, string>();

  function visit(scope: string, value: unknown, path = "0") {
    const node =
      typeof value === "string" || isShorthandJudgeTextMap(value)
        ? { judge: value }
        : value;
    if (!isRecord(node)) return;
    const children = node.all ?? node.any;
    if (Array.isArray(children)) {
      children.forEach((child, i) => visit(scope, child, path + "." + i));
    } else if (Object.hasOwn(node, "not")) {
      visit(scope, node.not, path + ".not");
    } else if (Object.hasOwn(node, "judge")) {
      const id = (typeof node.id === "string" && node.id.trim()) || path;
      judgments.set(scope + "#" + id, conditionFingerprint(node, locale));
    }
  }

  for (const { key, contract: id, visibility, value } of records) {
    if (id !== contract || visibility !== "hidden" || !isRecord(value))
      continue;
    const collect = (option?: Record<string, unknown>) => {
      const scope = option ? key + ":" + option.id : key;
      const { when, rewards } = option ?? value;
      armed.set(scope, conditionFingerprint(when, locale));
      visit(scope, when);
      if (!Array.isArray(rewards)) return;
      for (const reward of rewards) {
        if (
          !isRecord(reward) ||
          !reward.requireOutcome ||
          typeof reward.id !== "string"
        )
          continue;
        pending.set(
          key + ":" + (option?.id ?? "") + ":" + reward.id,
          outcomeConditionFingerprint(value.when, option, reward, locale),
        );
      }
    };
    collect();
    if (Array.isArray(value.options))
      for (const option of value.options)
        if (isRecord(option) && typeof option.id === "string") collect(option);
  }

  return (row: SnapshotPayload["pluginData"][number]) => {
    if (!owners.has(row.pluginId) || !isRecord(row.value)) return true;
    const { eventId, optionId, rewardId, fingerprint, questionFingerprint } =
      row.value;
    switch (row.namespace) {
      case "_hidden.judgments":
        return (
          typeof questionFingerprint === "string" &&
          judgments.get(row.key) === questionFingerprint
        );
      case "_hidden.armed":
        return (
          row.key === (optionId ? eventId + ":" + optionId : eventId) &&
          typeof fingerprint === "string" &&
          armed.get(row.key) === fingerprint
        );
      case "_hidden.pending_options":
        return (
          row.key === eventId + ":" + (optionId ?? "") + ":" + rewardId &&
          typeof fingerprint === "string" &&
          pending.get(row.key) === fingerprint
        );
      default:
        return true;
    }
  };
}

function schemaShape(
  dimensions: WorldDimensions,
  characters: WorldRevisionRecord["manifest"]["characterSchema"],
) {
  function structure(schema: unknown): unknown {
    if (!isRecord(schema)) return schema;
    const {
      title: _title,
      description: _description,
      "x-enumLabels": _labels,
      properties,
      items,
      additionalProperties,
      ...rest
    } = schema;
    return {
      ...rest,
      items: structure(items),
      additionalProperties: structure(additionalProperties),
      properties: isRecord(properties)
        ? Object.fromEntries(
            Object.entries(properties).map(([id, node]) => [
              id,
              structure(node),
            ]),
          )
        : undefined,
    };
  }
  return canonicalJson({
    dimensions: Object.fromEntries(
      Object.entries(dimensions).map(([id, d]) => [id, structure(d.schema)]),
    ),
    characters: characters && {
      ...characters,
      attributes: characters.attributes?.map(
        ({ name: _name, description: _description, ...rest }) => rest,
      ),
    },
  });
}
