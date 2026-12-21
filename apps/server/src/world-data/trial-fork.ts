import type { WorldDimensions } from "@covel/shared";
import type { WorldRevisionRecord, SessionReceiverBinding } from "@covel/store";
import { sha256 } from "./v2-assets.js";
import {
  DIMENSION_SETTLEMENT_NAMESPACE,
  isHiddenPluginDataNamespace,
} from "@covel/shared";
import type { TrialForkCompatibilityResult } from "@covel/shared/world-content";
import type { DataStore, SessionRecord, SnapshotPayload } from "@covel/store";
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
  const binding = await store.getSessionWorldBinding(parent.id);
  const targetWorldRevisionId = target ?? binding?.worldRevisionId ?? "unbound";
  const issues: TrialForkCompatibilityResult["issues"] = [];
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
    const compatibility: TrialForkCompatibilityResult = {
      compatible: !issues.length,
      targetWorldRevisionId,
      issues,
    };
    return { binding, compatibility, plan, pluginData };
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
      const compatible = plan.receivers.find(
        (r) =>
          r.contract === b.contract &&
          r.pluginId === b.pluginId &&
          r.namespace === b.namespace &&
          r.visibility === b.visibility &&
          r.readMode === b.readMode,
      );
      if (
        !compatible ||
        !records.some(
          (r) => r.contract === b.contract && r.visibility === b.visibility,
        )
      )
        issue(
          "receiver_incompatible",
          "A bound contract is missing or incompatible.",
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
      issue("schema_changed", "Mutable state requires compatible schemas.");
    const next = plan.records;
    pluginData = pluginData.filter((row) =>
      keepSemanticState(row, binding.receiverBindings, prior.records, next),
    );
  } catch {
    issue("incompatible_content", "The target content failed validation.");
  }
  return result();
}

function keepSemanticState(
  row: SnapshotPayload["pluginData"][number],
  bindings: readonly SessionReceiverBinding[],
  prior: ResolvedRecord[],
  next: ResolvedRecord[],
) {
  if (!isHiddenPluginDataNamespace(row.namespace) || !isRecord(row.value))
    return true;
  const state = row.value;
  const receivers = bindings.filter(
    (b) => b.pluginId === row.pluginId && b.visibility === "hidden",
  );
  if (!receivers.length) return true;
  const definitions = (items: ResolvedRecord[]) =>
    items.filter(
      (item) =>
        item.visibility === "hidden" &&
        receivers.some((b) => b.contract === item.contract),
    );
  const key = state.eventId ?? row.key.split("#")[0];
  const previous = definitions(prior).find((item) => item.key === key);
  const updated = definitions(next);
  if (previous && state.rewardKey && state.eventId) {
    const when = (value: unknown) => {
      if (!isRecord(value)) return null;
      const option =
        Array.isArray(value.options) &&
        value.options.find(
          (item) => isRecord(item) && item.id === state.optionId,
        );
      return {
        when: value.when,
        ...(state.optionId
          ? { option: isRecord(option) ? option.when : null }
          : {}),
      };
    };
    const replacement = updated.find((item) => item.key === key);
    if (
      !replacement ||
      canonicalJson(when(previous.value)) !==
        canonicalJson(when(replacement.value))
    )
      return false;
  }
  const fp =
    state.questionFingerprint ??
    state.conditionFingerprint ??
    state.fingerprint;
  if (typeof fp !== "string") return true;
  function matches(value: unknown): boolean {
    // Revision resolution has already applied the session's text overlays.
    if (sha256(canonicalJson(value)) === fp) return true;
    return Array.isArray(value)
      ? value.some(matches)
      : isRecord(value) && Object.values(value).some(matches);
  }
  return updated.some(
    (item) => (!previous || item.key === key) && matches(item.value),
  );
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
