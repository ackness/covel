/**
 * Quest log ledger: batch create or advance quests for the current turn. The
 * log runtime builds the updates from WorldIR quest events
 * (`lib/world-ir.js`) and calls it once.
 *
 * Updates are keyed by canonical quest **name** (not ID). The ledger:
 *
 *  1. Loads existing quests from `plugin_data[namespace="quests"]` —
 *     including world-pack preseeded records imported via `dataSchemas`.
 *  2. De-duplicates by normalized name and assigns stable short IDs to
 *     new quests via `shortIdBatch` (e.g. `quest-3fa9c1d2` for a Chinese name,
 *     `quest-lost-hook-3fa9c1d2` for an English one).
 *  3. Merges updates into existing quests: provided fields override;
 *     objectives match by stable ID, normalized text, then a conservative
 *     semantic fallback. Omitted `status`/`done` keep their current state so
 *     a partial update can never regress a completed quest or uncheck a
 *     finished objective.
 *  4. Derives `chips` (a checklist/giver/reward string array) on every
 *     write so the right-panel EntryCard can render objectives without a
 *     framework-side lookup.
 *  5. Writes this turn's change summary (new / progress / completed /
 *     failed) into the `message` namespace for the chat-feed block.
 */

import {
  labelText,
  makeProposal,
  normalizeObjectiveText,
  objectiveTextSimilarity,
  shortIdBatch,
  withPendingProposals,
} from "@covel/plugin-handlers-utils";

const MAX_QUESTS_PER_CALL = 5;

// Badge color for the message block, keyed by change kind. `missed` is an
// objective whose deadline passed (`runtimes/deadline`).
export const CHANGE_COLOR = {
  new: "blue",
  progress: "cyan",
  completed: "green",
  failed: "red",
  missed: "amber",
};

/**
 * The badge text in every language the plugin ships. Only the message block
 * draws it; it picks the player's UI language.
 */
function changeBadge(context, change) {
  // Each text is a literal: the validator reads them from the source.
  const badges = {
    new: labelText(context, "New"),
    progress: labelText(context, "Updated"),
    completed: labelText(context, "Completed"),
    failed: labelText(context, "Failed"),
  };
  return badges[change];
}

export default async function upsertQuests(params, context) {
  const now = new Date().toISOString();
  // Authoritative logical turn; `-1` marks "unknown" for callers outside
  // a turn rather than silently pretending turn 0 (npc-graph convention).
  const currentTurn = context.logicalTurn ?? -1;
  // The log runtime passes at most this many; the slice holds any other
  // caller to the same limit.
  const incoming = (params.quests ?? []).slice(0, MAX_QUESTS_PER_CALL);

  // ── 1. Load existing quests and index them by normalized name ──
  const existingRows = (await context.store.listPluginData("quests")) ?? [];
  /** @type {Map<string, { key: string, value: any }>} */
  const rowByName = new Map();
  for (const row of existingRows) {
    const value = row?.value ?? {};
    if (typeof value.name !== "string" || !value.name.trim()) continue;
    // Imported world-pack rows may be keyed differently from value.id —
    // always write back through the actual row key.
    rowByName.set(normalizeName(value.name), {
      key: row.key ?? value.id,
      value,
    });
  }

  // ── 2. Assign stable short IDs to quests that don't exist yet ──
  const newNames = incoming
    .map((quest) => quest.name)
    .filter((name) => name.trim() && !rowByName.has(normalizeName(name)));
  const assignedIds =
    newNames.length > 0
      ? shortIdBatch("quest", newNames, context.sessionId, context.random)
      : [];
  /** @type {Map<string, string>} */
  const newNameToId = new Map();
  for (let i = 0; i < newNames.length; i += 1) {
    newNameToId.set(normalizeName(newNames[i]), assignedIds[i]);
  }

  // ── 3. Merge or create, collecting writes and change summaries ──
  /** @type {Array<{ namespace: string; key: string; value: any }>} */
  const writes = [];
  /** @type {Array<{ id: string; name: string; change: string; badge: any; color: string; detail: string }>} */
  const changes = [];
  /** @type {Array<{ id: string; name: string; change: string; status: string }>} */
  const results = [];

  for (const quest of incoming) {
    const lookupKey = normalizeName(quest.name);
    if (!lookupKey) continue;
    const match = rowByName.get(lookupKey);

    let stored;
    let change;
    if (match) {
      const previous = match.value;
      const objectives = mergeObjectives(
        previous.objectives,
        quest.objectives,
        previous.id ?? match.key,
      );
      const previousStatus = previous.status ?? "active";
      // A quest whose deadline passed stays failed: it is too late.
      const status = previous.missed
        ? previousStatus
        : (quest.status ?? previousStatus);
      stored = {
        ...previous,
        id: previous.id ?? match.key,
        name: previous.name,
        description: quest.description ?? previous.description ?? "",
        status,
        objectives,
        giver: quest.giver ?? previous.giver,
        reward: quest.reward ?? previous.reward,
        isNew: false,
        updatedTurn: currentTurn,
        updatedAt: now,
      };
      change =
        status !== previousStatus &&
        (status === "completed" || status === "failed")
          ? status
          : "progress";
      writes.push({
        namespace: "quests",
        key: match.key,
        value: { ...stored, chips: toChips(stored) },
      });
      // Later entries in the same call merge against the staged value
      // instead of the pre-turn store (writes don't commit mid-call).
      rowByName.set(lookupKey, { key: match.key, value: stored });
    } else {
      const id = newNameToId.get(lookupKey);
      if (!id) continue;
      stored = {
        id,
        name: quest.name,
        description: quest.description ?? "",
        status: quest.status ?? "active",
        objectives: mergeObjectives([], quest.objectives, id),
        giver: quest.giver,
        reward: quest.reward,
        isNew: true,
        createdTurn: currentTurn,
        updatedTurn: currentTurn,
        createdAt: now,
        updatedAt: now,
      };
      change = "new";
      writes.push({
        namespace: "quests",
        key: id,
        value: { ...stored, chips: toChips(stored) },
      });
      rowByName.set(lookupKey, { key: id, value: stored });
    }

    changes.push({
      id: stored.id,
      name: stored.name,
      change,
      badge: changeBadge(context, change),
      color: CHANGE_COLOR[change],
      detail: objectiveProgress(stored.objectives),
    });
    results.push({
      id: stored.id,
      name: stored.name,
      change,
      status: stored.status,
    });
  }

  // ── 4. Stage this turn's change summary for the message block ──
  // One row per turn, so earlier turns keep their block when the player
  // scrolls back; a second call in the same turn replaces its quests' entries.
  if (changes.length > 0) {
    const previous = await context.store.getPluginData(
      "message",
      context.turnId,
    );
    const earlier = Array.isArray(previous?.value?.changes)
      ? previous.value.changes.filter(
          (entry) => !changes.some((change) => change.id === entry.id),
        )
      : [];
    writes.push({
      namespace: "message",
      key: context.turnId,
      value: { turnId: context.turnId, changes: [...earlier, ...changes] },
    });
  }

  return withPendingProposals(
    {
      upserted: results.length,
      created: results.filter((r) => r.change === "new").length,
      advanced: results.filter((r) => r.change !== "new").length,
      quests: results,
    },
    writes.length > 0
      ? [makeProposal(context, now, "plugin.data.batch", { items: writes })]
      : [],
  );
}

function normalizeName(name) {
  return (name ?? "").trim().toLowerCase();
}

/**
 * Merge incoming objectives into the existing list. Stable ID is the primary
 * identity, normalized text handles punctuation/spacing drift, and a
 * conservative similarity check catches compact paraphrases without merging
 * ambiguous candidates. Existing canonical text is preserved on every match.
 * Returns a fresh array — the previous list is never mutated.
 */
function mergeObjectives(previous, incoming, questId) {
  const merged = [];
  for (const objective of previous ?? []) {
    const text = (objective?.text ?? "").trim();
    if (!text) continue;
    const candidate = {
      ...objective,
      id:
        normalizeObjectiveId(objective.id) ?? stableObjectiveId(questId, text),
      text,
      done: objective.done ?? false,
    };
    const duplicateIndex = findObjectiveIndex(
      merged,
      candidate.id,
      candidate.text,
    );
    if (duplicateIndex >= 0) {
      merged[duplicateIndex] = {
        ...merged[duplicateIndex],
        done: merged[duplicateIndex].done || candidate.done,
      };
    } else {
      merged.push(candidate);
    }
  }

  for (const objective of incoming ?? []) {
    const text = (objective.text ?? "").trim();
    if (!text) continue;
    const incomingId = normalizeObjectiveId(objective.id);
    const index = findObjectiveIndex(merged, incomingId, text);

    if (index >= 0) {
      merged[index] = {
        ...merged[index],
        // A missed objective cannot be done any more.
        done: merged[index].missed
          ? false
          : (objective.done ?? merged[index].done),
      };
    } else {
      merged.push({
        id: incomingId ?? stableObjectiveId(questId, text),
        text,
        done: objective.done ?? false,
      });
    }
  }
  return merged;
}

function findObjectiveIndex(existing, objectiveId, text) {
  let index = objectiveId
    ? existing.findIndex((candidate) => candidate.id === objectiveId)
    : -1;
  if (index < 0) {
    const normalizedText = normalizeObjectiveText(text);
    index = existing.findIndex(
      (candidate) => normalizeObjectiveText(candidate.text) === normalizedText,
    );
  }
  return index >= 0 ? index : findEquivalentObjectiveIndex(existing, text);
}

function normalizeObjectiveId(id) {
  return typeof id === "string" && id.trim() ? id.trim() : undefined;
}

function stableObjectiveId(questId, text) {
  const input = `${questId}:${normalizeObjectiveText(text)}`;
  let hash = 0x811c9dc5;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `objective-${(hash >>> 0).toString(36)}`;
}

function findEquivalentObjectiveIndex(existing, incomingText) {
  const candidates = existing
    .map((objective, index) => ({
      index,
      score: objectiveTextSimilarity(objective.text, incomingText),
    }))
    .filter((candidate) => candidate.score > 0)
    .sort((left, right) => right.score - left.score);

  if (candidates.length === 0) return -1;
  if (
    candidates.length > 1 &&
    candidates[0].score - candidates[1].score < 0.15
  ) {
    return -1;
  }
  return candidates[0].index;
}

/**
 * Derive the language-neutral chip strings the right panel renders:
 * one ✓/☐/✗ chip per objective (✗ when its deadline passed), the open
 * deadlines (⌛), plus ⚑ giver and ✦ reward when present.
 */
export function toChips(quest) {
  const open = (deadline) =>
    typeof deadline?.label === "string" ? ` ⌛ ${deadline.label}` : "";
  const chips = (quest.objectives ?? []).map((objective) =>
    objective.missed
      ? `✗ ${objective.text}`
      : objective.done
        ? `✓ ${objective.text}`
        : `☐ ${objective.text}${open(objective.deadline)}`,
  );
  if (quest.missed) chips.push(`✗ ${quest.missed.label}`);
  else if ((quest.status ?? "active") === "active" && open(quest.deadline))
    chips.push(open(quest.deadline).trim());
  if (quest.giver) chips.push(`⚑ ${quest.giver}`);
  if (quest.reward) chips.push(`✦ ${quest.reward}`);
  return chips;
}

function objectiveProgress(objectives) {
  if (!objectives || objectives.length === 0) return "";
  const done = objectives.filter((objective) => objective.done).length;
  return `${done}/${objectives.length}`;
}
