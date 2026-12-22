/**
 * Organizes an author's `idea.md` into a validated CreateRecord by running the
 * `draft` tool loop with shape validation, full package validation on `done`,
 * up to 3 `done` rejections, and fallback dropping of stubborn broken items.
 */
import { createCallBudget, runAgentLoop } from "../agents/index.js";
import {
  buildLibrary,
  findType,
  isValidLanguage,
  KERNEL_TYPES,
  loadPackage,
  normalizeSentence,
} from "../items/index.js";
import { fieldHint, hintOf, nearest } from "../items/near.js";
import { readItem } from "../items/read-item.js";
import { isItemId, isPackageId } from "../refs.js";
import { errorMessage } from "../state/index.js";
import {
  PLAYER,
  SESSION,
  type Json,
  type LoadedPackage,
  type ModelMessage,
  type Problem,
  type TypeItem,
} from "../types.js";
import {
  allMisfits,
  isRecord,
  parsePositiveInt,
  sameJson,
  toJson,
} from "../values.js";
import {
  cleanSingleLine,
  extractAnsweredQuestions,
  normalizeChoiceKey,
} from "./choices.js";
import { sha256Hex } from "./hash.js";
import {
  buildOrganizeSystemPrompt,
  buildOrganizeUserPrompt,
  DRAFT_TOOL,
} from "./prompt.js";
import {
  canonicalItemRecord,
  computeSuggests,
  derivePackageFiles,
  DISALLOWED_KERNEL_TYPES,
  KERNEL_DRAFT_TYPES,
} from "./record.js";
import { findSecretNameLeaks } from "./secret-leak.js";
import { splitIdea, type IdeaParagraph } from "./split.js";
import type {
  CreateRecord,
  DroppedItem,
  OpenQuestion,
  OpenSuggestion,
  OrganizeOptions,
  OrganizeResult,
  RecordedItem,
  RecordedStart,
  RejectedEntry,
  WorldMeta,
} from "./types.js";

/**
 * Step budget for `organize`:
 * - 16 batched `draft` submissions (~10-15 items each covers ~200-paragraph docs)
 * - 4 steps for up to 3 `done` validation rejections + final retry
 * - 1 step for a text-only reminder if the model skips calling `draft`
 * - 3 steps buffer for metadata, questions, suggestions, and incremental edits
 */
export const MAX_ORGANIZE_STEPS = 24;
const MAX_DONE_REJECTIONS = 3;
const MAX_OPEN_QUESTIONS = 8;
const MAX_OPEN_SUGGESTIONS = 8;
const MAX_RULE_SENTENCE = 300;
const HAS_WORD_CHAR = /[\p{L}\p{N}]/u;

const DRAFT_KEYS = [
  "world",
  "start",
  "items",
  "questions",
  "suggestions",
  "remove",
  "withdraw",
  "done",
] as const;

interface DraftIssue {
  readonly itemId?: string;
  readonly message: string;
}

export async function organize(
  options: OrganizeOptions,
): Promise<OrganizeResult> {
  const signal = options.signal ?? new AbortController().signal;
  const paragraphs = splitIdea(options.idea);
  if (paragraphs.length === 0) {
    return { ok: false, error: "idea.md is empty." };
  }

  const plugins = options.plugins ?? [];
  const pluginCheck = inspectPlugins(plugins);
  if (!pluginCheck.ok) return { ok: false, error: pluginCheck.error };
  const { pluginTypes, pluginIds } = pluginCheck;

  const prev = options.record;
  const currentParagraphTexts = new Set(paragraphs.map((p) => p.text));
  const currentParagraphHashes = paragraphs.map((p) => sha256Hex(p.text));
  const ideaHash = sha256Hex(options.idea);
  const defaultLanguage = /\p{Script=Han}/u.test(options.idea) ? "zh-CN" : "en";
  const fallbackId = fallbackWorldId(options.idea);

  // Start from surviving items whose original quotes are still intact in idea.md.
  const draftItems = new Map<string, RecordedItem>();
  const survivingById = new Map<string, RecordedItem>();
  const droppedStaleIds: string[] = [];
  if (prev) {
    for (const entry of prev.items) {
      const id = String(entry.item.id);
      if (entry.from.every((q) => currentParagraphTexts.has(q))) {
        draftItems.set(id, entry);
        survivingById.set(id, entry);
      } else {
        droppedStaleIds.push(id);
      }
    }
  }

  let draftStart: RecordedStart | undefined =
    prev?.start && prev.start.from.every((q) => currentParagraphTexts.has(q))
      ? prev.start
      : undefined;
  const draftWorld: { id?: string; name?: string; language?: string } = prev
    ? { ...prev.world }
    : {};

  const prevHashSet = new Set(prev?.paragraphHashes ?? []);
  const newParagraphs: IdeaParagraph[] = prev
    ? paragraphs.filter((_, i) => !prevHashSet.has(currentParagraphHashes[i]!))
    : [];
  const newNonHeadingParagraphs = newParagraphs.filter((p) => !p.heading);
  const newParagraphTexts = new Set(newParagraphs.map((p) => p.text));
  const pluginsChanged =
    prev !== undefined &&
    (prev.plugins.length !== pluginIds.length ||
      prev.plugins.some((id, i) => id !== pluginIds[i]));

  const openQuestions: OpenQuestion[] = prev ? [...prev.questions] : [];
  const openSuggestions: OpenSuggestion[] = prev ? [...prev.suggestions] : [];
  const rejected: readonly RejectedEntry[] = prev ? [...prev.rejected] : [];
  const rejectedQuestionKeys = new Set(
    rejected
      .filter((r) => r.kind === "question")
      .map((r) => normalizeChoiceKey(r.text)),
  );
  const rejectedSuggestionKeys = new Set(
    rejected
      .filter((r) => r.kind === "suggestion")
      .map((r) => normalizeChoiceKey(r.text)),
  );
  const answeredQuestionKeys = extractAnsweredQuestions(paragraphs);
  let nextNumber = prev?.nextNumber ?? 1;

  const followUp = options.followUp === true;
  const initialMessages: readonly ModelMessage[] = [
    {
      role: "system",
      text: buildOrganizeSystemPrompt({
        pluginTypes,
        followUp,
        hasPrevious: prev !== undefined,
      }),
    },
    {
      role: "user",
      text: buildOrganizeUserPrompt({
        paragraphs,
        previous: prev,
        survivingItems: [...draftItems.values()],
        survivingStart: draftStart,
        newParagraphIndices: newParagraphs.map((p) => p.index),
        droppedStaleIds,
        followUp,
      }),
    },
  ];

  let finished = false;
  let resultRecord: CreateRecord | undefined;
  let resultDropped: readonly DroppedItem[] = [];
  let failedReason: string | undefined;
  let doneRejections = 0;
  let warnedUnusedNew = false;
  let stepCount = 0;
  let lastStepSeen = -1;
  let textOnlySkips = 0;
  // Surviving items flagged by validation may be edited without citing new paragraphs.
  const flaggedIds = new Set<string>();

  const effectiveWorldId = (): string =>
    prev ? prev.world.id : (draftWorld.id ?? fallbackId);

  const buildRecordSnapshot = (
    itemsMap: ReadonlyMap<string, RecordedItem>,
    start: RecordedStart | undefined,
  ): CreateRecord => {
    const worldId = effectiveWorldId();
    const world: WorldMeta = {
      id: worldId,
      name: draftWorld.name?.trim() || worldId,
      language: draftWorld.language ?? defaultLanguage,
    };
    const items = [...itemsMap.values()];
    return {
      ideaHash,
      paragraphHashes: currentParagraphHashes,
      plugins: pluginIds,
      world,
      ...(start !== undefined ? { start } : {}),
      suggests: computeSuggests(items, pluginTypes, worldId),
      items,
      nextNumber,
      questions: [...openQuestions],
      suggestions: [...openSuggestions],
      rejected: [...rejected],
      ...(prev?.files !== undefined ? { files: prev.files } : {}),
    };
  };

  const validateCurrentDraft = (
    itemsMap: ReadonlyMap<string, RecordedItem>,
    start: RecordedStart | undefined,
    includeUnusedNew: boolean,
  ): {
    readonly issues: DraftIssue[];
    readonly triggeredUnusedNew: boolean;
  } => {
    const issues: DraftIssue[] = [];
    const hasBlocking = openQuestions.some((q) => q.blocking === true);

    if (!draftWorld.name?.trim()) {
      issues.push({
        message:
          "world.name is required; provide world: { id, name, language }",
      });
    }
    if (start === undefined && !hasBlocking) {
      issues.push({
        message:
          'missing "start": specify start: { item, from } pointing to the opening item, or add a blocking: true question if the document leaves the starting point undecided',
      });
    }

    const ruleIdByNorm = new Map<string, string>();
    for (const [id, entry] of itemsMap) {
      if (entry.item.type !== "rule") continue;
      const norm = normalizeSentence(String(entry.item.text ?? ""));
      const firstId = ruleIdByNorm.get(norm);
      if (firstId) {
        issues.push({
          itemId: id,
          message: `rule "${id}" duplicates rule "${firstId}" ("${norm}"); keep only one`,
        });
      } else {
        ruleIdByNorm.set(norm, id);
      }
    }

    const snap = buildRecordSnapshot(itemsMap, start);
    const derived = derivePackageFiles(snap);
    const loaded = loadPackage(derived.files);
    const libWith = buildLibrary([loaded, ...plugins], { code: "unchecked" });
    const libAlone = buildLibrary([loaded], { code: "unchecked" });

    const seenErr = new Set<string>();
    const pushIssue = (issue: DraftIssue) => {
      const k = `${issue.itemId ?? ""}\0${issue.message}`;
      if (seenErr.has(k)) return;
      seenErr.add(k);
      issues.push(issue);
    };

    const ignoreMissingStart = (p: Problem): boolean =>
      start === undefined &&
      hasBlocking &&
      p.file === "package.yaml" &&
      p.field === "start" &&
      p.message === 'world package needs "start"';

    const pushProblem = (p: Problem, fallbackItemId?: string) => {
      const target = [p.item, p.field].filter(Boolean).join(".");
      const hint = p.hint ? ` (${p.hint})` : "";
      pushIssue({
        itemId:
          fallbackItemId ??
          (p.item && itemsMap.has(p.item) ? p.item : undefined),
        message: `${target ? `${target}: ` : ""}${p.message}${hint}`,
      });
    };

    for (const lib of [libWith, libAlone]) {
      for (const p of lib.problems) {
        const isDanglingRef = p.field === "at" || p.field === "about";
        if (p.level !== "error" && !isDanglingRef) continue;
        if (p.package && p.package !== snap.world.id) continue;
        if (ignoreMissingStart(p)) continue;
        pushProblem(p);
      }
    }

    // Items filling a plugin table must match an active type cleanly.
    for (const item of libWith.items.values()) {
      if (item.package !== snap.world.id || item.type !== "other") continue;
      if (item.definedBy !== undefined) continue;
      const related = libWith.problems.filter(
        (p) => p.package === snap.world.id && p.item === item.id,
      );
      if (related.length > 0) {
        for (const p of related) pushProblem(p, item.id);
      } else {
        pushIssue({
          itemId: item.id,
          message: `item "${item.id}" has type "${item.typeName}" which does not match any active plugin type`,
        });
      }
    }

    // Check secret things held by the player using parsed/trimmed stock from `loadPackage`.
    for (const item of loaded.items) {
      if (item.type !== "thing" || !item.secret) continue;
      if (Object.hasOwn(item.stock, PLAYER)) {
        pushIssue({
          itemId: item.id,
          message: `thing "${item.id}": a secret thing cannot start in "player" stock (items held by the player are immediately public); give it to a character/place or remove secret: true`,
        });
      }
    }

    // Public text must not reveal any secret item's name.
    for (const leak of findSecretNameLeaks(loaded)) {
      const alt = `or give "${leak.secretName}" a longer name`;
      if (leak.itemId) {
        pushIssue({
          itemId: leak.itemId,
          message: `item "${leak.itemId}" field "${leak.field}" mentions secret item "${leak.secretName}"; remove it from public text, mark "${leak.itemId}" secret: true, ${alt}`,
        });
      } else if (leak.sentence) {
        const ruleId = ruleIdByNorm.get(normalizeSentence(leak.sentence));
        pushIssue({
          itemId: ruleId,
          message: `public rule${ruleId ? ` "${ruleId}"` : ""} mentions secret item "${leak.secretName}"; mark the rule secret: true, remove "${leak.secretName}" from public text, ${alt}`,
        });
      }
    }

    let triggeredUnusedNew = false;
    if (includeUnusedNew && newNonHeadingParagraphs.length > 0) {
      const usedTexts = new Set<string>();
      for (const entry of itemsMap.values()) {
        for (const q of entry.from) usedTexts.add(q);
      }
      if (start) {
        for (const q of start.from) usedTexts.add(q);
      }
      const unusedNew = newNonHeadingParagraphs.filter(
        (p) => !usedTexts.has(p.text),
      );
      if (unusedNew.length > 0) {
        triggeredUnusedNew = true;
        const nums = unusedNew.map((p) => `[${p.index}]`).join(", ");
        pushIssue({
          message: `new or changed paragraph(s) ${nums} were not cited by any item or start; incorporate them (re-submitting affected items with combined "from" or updating "start"), or call done again if they intentionally produce no item`,
        });
      }
    }

    return { issues, triggeredUnusedNew };
  };

  // Seed `flaggedIds` with any surviving items already broken (e.g. after stale drops).
  if (prev && draftItems.size > 0) {
    for (const iss of validateCurrentDraft(draftItems, draftStart, false)
      .issues) {
      if (iss.itemId) flaggedIds.add(iss.itemId);
    }
  }

  try {
    await runAgentLoop({
      model: options.model,
      initialMessages,
      getTools: () => [DRAFT_TOOL],
      getToolChoice: () => ({ tool: "draft" }),
      // +1 so step MAX_ORGANIZE_STEPS-1 still gets forced toolChoice before shouldStop halts.
      maxSteps: MAX_ORGANIZE_STEPS + 1,
      budget: createCallBudget(MAX_ORGANIZE_STEPS * 4),
      signal,
      dedupeCalls: false,
      stopAfterCall: () => finished,
      shouldStop: () => finished || stepCount >= MAX_ORGANIZE_STEPS,
      onSkippedTool: () => {
        stepCount++;
        textOnlySkips++;
        if (textOnlySkips >= 2 || stepCount >= MAX_ORGANIZE_STEPS) {
          failedReason = "Model replied with text instead of calling draft.";
          return undefined;
        }
        return "Call the draft tool to submit items, questions, or suggestions, and set done: true when finished.";
      },
      report: () => {},
      runTool: (call, _sig, step) => {
        if (finished) return "Draft is already finished; ignoring extra call.";
        if (step !== lastStepSeen) {
          lastStepSeen = step;
          stepCount++;
        }

        const clean = toJson(call.input);
        if (!clean.ok || !isRecord(clean.value)) {
          return `Error: draft input must be a JSON object (${clean.ok ? "got non-object" : clean.reason}).`;
        }
        const raw = clean.value;
        const callUnattributed: string[] = [];
        const callRejected: DroppedItem[] = [];
        const notes: string[] = [];

        checkKeys(raw, DRAFT_KEYS, "draft", callUnattributed);

        if (raw.world !== undefined) {
          applyWorld(
            raw.world,
            draftWorld,
            prev !== undefined,
            callUnattributed,
            notes,
          );
        }

        // Collect remove/items conflicts.
        const removeSet = new Set<string>();
        const removeDupes = new Set<string>();
        if (raw.remove !== undefined) {
          if (!Array.isArray(raw.remove)) {
            callUnattributed.push('"remove" must be a list of item id strings');
          } else {
            raw.remove.forEach((id, i) => {
              if (typeof id !== "string" || !id.trim()) {
                callUnattributed.push(
                  `remove[${i}] must be a non-empty item id`,
                );
                return;
              }
              const trimmed = id.trim();
              if (removeSet.has(trimmed)) removeDupes.add(trimmed);
              else removeSet.add(trimmed);
            });
          }
        }
        for (const dup of removeDupes) {
          callUnattributed.push(
            `remove: duplicate item id "${dup}" in the same call`,
          );
        }

        const rawItems = raw.items;
        const itemIdCounts = new Map<string, number>();
        if (rawItems !== undefined && !Array.isArray(rawItems)) {
          callUnattributed.push(
            '"items" must be a list of { from, item } objects',
          );
        } else if (Array.isArray(rawItems)) {
          for (const entry of rawItems) {
            const id =
              isRecord(entry) &&
              isRecord(entry.item) &&
              typeof entry.item.id === "string"
                ? entry.item.id.trim()
                : "";
            if (id) itemIdCounts.set(id, (itemIdCounts.get(id) ?? 0) + 1);
          }
        }

        const conflictedIds = new Set<string>();
        for (const [id, count] of itemIdCounts) {
          if (count > 1) {
            conflictedIds.add(id);
            callUnattributed.push(
              `items: duplicate item id "${id}" in the same call; submit each id once per call`,
            );
          }
          if (removeSet.has(id)) {
            conflictedIds.add(id);
            callUnattributed.push(
              `item id "${id}" appears in both "items" and "remove" in the same call`,
            );
          }
        }

        let removedCount = 0;
        for (const id of removeSet) {
          if (conflictedIds.has(id) || removeDupes.has(id)) continue;
          if (!draftItems.has(id)) {
            const hint = hintOf(nearest(id, draftItems.keys(), 1));
            callUnattributed.push(
              `remove: item "${id}" does not exist in draft${hint ? ` (${hint})` : ""}`,
            );
            continue;
          }
          draftItems.delete(id);
          removedCount++;
        }

        // Validate and upsert items.
        let acceptedItems = 0;
        const worldId = effectiveWorldId();
        if (Array.isArray(rawItems)) {
          rawItems.forEach((entry, i) => {
            const label = `items[${i}]`;
            if (!isRecord(entry)) {
              callRejected.push({
                id: label,
                type: "item",
                reason: `${label}: must be an object with "from" and "item"`,
              });
              return;
            }
            const rawItemObj = isRecord(entry.item) ? entry.item : undefined;
            const entryId =
              rawItemObj && typeof rawItemObj.id === "string"
                ? rawItemObj.id.trim()
                : undefined;
            if (entryId && conflictedIds.has(entryId)) return;

            const validated = validateItemEntry(
              entry,
              label,
              paragraphs,
              pluginTypes,
              worldId,
            );
            if (!validated.ok) {
              callRejected.push({
                id: entryId || label,
                type:
                  rawItemObj && typeof rawItemObj.type === "string"
                    ? rawItemObj.type.trim()
                    : "unknown",
                ...(rawItemObj && typeof rawItemObj.name === "string"
                  ? { name: rawItemObj.name.trim() }
                  : {}),
                reason: validated.errors.join("; "),
              });
              return;
            }

            const existing = survivingById.get(validated.id);
            if (
              existing &&
              !sameRecordedItem(existing, validated.recorded) &&
              !pluginsChanged &&
              !flaggedIds.has(validated.id) &&
              !validated.recorded.from.some((q) => newParagraphTexts.has(q))
            ) {
              notes.push(
                `Kept existing item "${validated.id}" unchanged because its source paragraphs did not change (cite a new or changed paragraph in "from" to update it).`,
              );
              return;
            }

            draftItems.set(validated.id, validated.recorded);
            acceptedItems++;
          });
        }

        if (raw.start !== undefined) {
          const parsedStart = parseDraftStart(raw.start, paragraphs);
          if (!parsedStart.ok) callUnattributed.push(...parsedStart.errors);
          else draftStart = parsedStart.start;
        }

        if (raw.withdraw !== undefined) {
          if (!Array.isArray(raw.withdraw)) {
            callUnattributed.push(
              '"withdraw" must be a list of positive integer numbers',
            );
          } else {
            raw.withdraw.forEach((entry, i) => {
              const num = parsePositiveInt(entry);
              if (num === undefined) {
                callUnattributed.push(
                  `withdraw[${i}]: must be a positive integer`,
                );
                return;
              }
              const qIdx = openQuestions.findIndex((q) => q.number === num);
              if (qIdx >= 0) {
                openQuestions.splice(qIdx, 1);
                return;
              }
              const sIdx = openSuggestions.findIndex((s) => s.number === num);
              if (sIdx >= 0) {
                openSuggestions.splice(sIdx, 1);
                return;
              }
              callUnattributed.push(
                `withdraw: #${num} is not an open question or suggestion`,
              );
            });
          }
        }

        const addPrompts = (
          kind: "question" | "suggestion",
          rawList: Json,
          seenKeys: Set<string>,
          max: number,
        ) => {
          const plural = `${kind}s`;
          if (!Array.isArray(rawList)) {
            callUnattributed.push(
              `"${plural}" must be a list of ${kind} objects`,
            );
            return;
          }
          const target = kind === "question" ? openQuestions : openSuggestions;
          rawList.forEach((entry, i) => {
            const label = `${plural}[${i}]`;
            const parsed = parseDraftPromptEntry(entry, label, kind);
            if (!parsed.ok) {
              callRejected.push({
                id: label,
                type: kind,
                reason: parsed.errors.join("; "),
              });
              return;
            }
            if (seenKeys.has(parsed.key)) return;
            if (target.length >= max) {
              callRejected.push({
                id: label,
                type: kind,
                name: parsed.name,
                reason: `${label}: at most ${max} open ${plural} are allowed`,
              });
              return;
            }
            seenKeys.add(parsed.key);
            if (parsed.kind === "question") {
              openQuestions.push({ number: nextNumber++, ...parsed.question });
            } else {
              openSuggestions.push({
                number: nextNumber++,
                ...parsed.suggestion,
              });
            }
          });
        };

        if (raw.questions !== undefined) {
          addPrompts(
            "question",
            raw.questions,
            new Set([
              ...rejectedQuestionKeys,
              ...answeredQuestionKeys,
              ...openQuestions.map((q) => normalizeChoiceKey(q.question)),
            ]),
            MAX_OPEN_QUESTIONS,
          );
        }

        if (raw.suggestions !== undefined) {
          if (followUp) {
            if (Array.isArray(raw.suggestions) && raw.suggestions.length > 0) {
              notes.push(
                "Ignored new suggestions: follow-up rounds after author choices do not accept new suggestions.",
              );
            }
          } else {
            addPrompts(
              "suggestion",
              raw.suggestions,
              new Set([
                ...rejectedSuggestionKeys,
                ...openSuggestions.map((s) => normalizeChoiceKey(s.text)),
              ]),
              MAX_OPEN_SUGGESTIONS,
            );
          }
        }

        if (raw.done !== undefined && typeof raw.done !== "boolean") {
          callUnattributed.push('"done" must be true or false');
        }

        const allCallErrors = [
          ...callUnattributed,
          ...callRejected.map((r) => r.reason),
        ];

        if (raw.done === true) {
          const check = validateCurrentDraft(
            draftItems,
            draftStart,
            !warnedUnusedNew,
          );
          if (check.triggeredUnusedNew) warnedUnusedNew = true;
          for (const iss of check.issues) {
            if (iss.itemId) flaggedIds.add(iss.itemId);
          }

          const allDoneErrors = [
            ...allCallErrors,
            ...check.issues.map((iss) => iss.message),
          ];
          if (allDoneErrors.length === 0) {
            resultRecord = buildRecordSnapshot(draftItems, draftStart);
            finished = true;
            return "Accepted. Draft validated cleanly.";
          }

          doneRejections++;
          if (doneRejections <= MAX_DONE_REJECTIONS) {
            const left = MAX_DONE_REJECTIONS - doneRejections;
            return [
              `Done rejected (${doneRejections}/${MAX_DONE_REJECTIONS}; ${left} retry left before broken items are dropped):`,
              ...allDoneErrors.map((e) => `- ${e}`),
              "Fix these issues and call draft again with done: true.",
            ].join("\n");
          }

          // 4th done: fail on unattributed call errors; otherwise drop broken items and list all rejections.
          if (callUnattributed.length > 0) {
            failedReason = `Could not finish after ${MAX_DONE_REJECTIONS} retries: ${callUnattributed.join("; ")}`;
            finished = true;
            return `Failed: ${failedReason}`;
          }

          const dropped: DroppedItem[] = [...callRejected];
          const trimmedItems = new Map(draftItems);
          for (let round = 0; round <= 4; round++) {
            const recheck = validateCurrentDraft(
              trimmedItems,
              draftStart,
              false,
            );
            if (recheck.issues.length === 0) {
              resultRecord = buildRecordSnapshot(trimmedItems, draftStart);
              resultDropped = dropped;
              finished = true;
              return `Accepted after dropping ${dropped.length} broken entry(s).`;
            }
            const badIds = new Map<string, string[]>();
            for (const iss of recheck.issues) {
              if (!iss.itemId || !trimmedItems.has(iss.itemId)) continue;
              const list = badIds.get(iss.itemId);
              if (list) list.push(iss.message);
              else badIds.set(iss.itemId, [iss.message]);
            }
            if (round === 4 || badIds.size === 0) {
              failedReason = `Could not produce a valid world package after ${MAX_DONE_REJECTIONS} retries: ${recheck.issues.map((i) => i.message).join("; ")}`;
              finished = true;
              return `Failed: ${failedReason}`;
            }
            for (const [badId, reasons] of badIds) {
              const entry = trimmedItems.get(badId)!;
              trimmedItems.delete(badId);
              dropped.push({
                id: badId,
                type:
                  typeof entry.item.type === "string"
                    ? entry.item.type
                    : "unknown",
                ...(typeof entry.item.name === "string"
                  ? { name: entry.item.name }
                  : {}),
                reason: reasons.join("; "),
              });
            }
          }
        }

        const summary = [
          acceptedItems > 0 ? `accepted ${acceptedItems} item(s)` : "",
          removedCount > 0 ? `removed ${removedCount} item(s)` : "",
          `total items in draft: ${draftItems.size}`,
        ]
          .filter(Boolean)
          .join(", ");

        const lines =
          allCallErrors.length > 0
            ? [
                `Draft updated (${summary}), with errors:`,
                ...allCallErrors.map((e) => `- ${e}`),
              ]
            : [`Recorded (${summary}).`];
        for (const n of notes) lines.push(`Note: ${n}`);
        return lines.join("\n");
      },
    });
  } catch (err) {
    if (signal.aborted) throw err;
    return {
      ok: false,
      error: errorMessage(err) || "Model request failed during organize.",
    };
  }

  if (resultRecord) {
    return { ok: true, record: resultRecord, dropped: resultDropped };
  }
  return {
    ok: false,
    error:
      failedReason ??
      (stepCount >= MAX_ORGANIZE_STEPS
        ? `Organize stopped after reaching the ${MAX_ORGANIZE_STEPS}-step limit without completing done.`
        : "Model did not finish organizing (never called draft with done: true)."),
  };
}

// ---------------------------------------------------------------- helpers

function checkKeys(
  obj: Readonly<Record<string, Json>>,
  allowed: readonly string[],
  where: string,
  errors: string[],
  extraMsg?: string,
): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (allowedSet.has(key)) continue;
    const hint = hintOf(nearest(key, allowed, 1));
    errors.push(
      `${where}.${key}: unknown field "${key}"${hint ? ` (${hint})` : ""}; ${extraMsg ?? `allowed: ${allowed.join(", ")}`}`,
    );
  }
}

function reqText(
  obj: Readonly<Record<string, Json>>,
  key: string,
  label: string,
  errors: string[],
): string | undefined {
  const clean = typeof obj[key] === "string" ? cleanSingleLine(obj[key]) : "";
  if (!clean) errors.push(`${label}.${key}: must be non-empty text`);
  return clean || undefined;
}

function sameRecordedItem(a: RecordedItem, b: RecordedItem): boolean {
  return (
    a.from.length === b.from.length &&
    a.from.every((q, i) => q === b.from[i]) &&
    sameJson(a.item, b.item)
  );
}

function inspectPlugins(plugins: readonly LoadedPackage[]):
  | {
      readonly ok: true;
      readonly pluginTypes: readonly TypeItem[];
      readonly pluginIds: readonly string[];
    }
  | { readonly ok: false; readonly error: string } {
  if (plugins.length === 0) return { ok: true, pluginTypes: [], pluginIds: [] };
  for (const pkg of plugins) {
    const err = pkg.problems.find((p) => p.level === "error");
    if (!pkg.info) {
      return {
        ok: false,
        error: `Plugin package failed to load: ${err?.message ?? "invalid package.yaml"}`,
      };
    }
    if (pkg.info.kind !== "plugin") {
      return {
        ok: false,
        error: `--with package "${pkg.info.id}" is a world, not a plugin`,
      };
    }
    if (err) {
      return {
        ok: false,
        error: `Plugin "${pkg.info.id}" has load error: ${err.message}`,
      };
    }
  }
  const lib = buildLibrary(plugins, { code: "unchecked" });
  const libErr = lib.problems.find((p) => p.level === "error");
  if (libErr)
    return { ok: false, error: `Plugin library error: ${libErr.message}` };
  return {
    ok: true,
    pluginTypes: [...lib.items.values()]
      .filter((i): i is TypeItem => i.type === "type")
      .sort((a, b) => (a.ref < b.ref ? -1 : 1)),
    pluginIds: [...new Set(plugins.map((p) => p.info!.id))].sort(),
  };
}

function fallbackWorldId(idea: string): string {
  const hash = sha256Hex(idea);
  let suffix = "";
  for (let i = 0; i < 6; i++) {
    suffix += String.fromCharCode(
      97 + (parseInt(hash.slice(i * 2, i * 2 + 2), 16) % 26),
    );
  }
  return `world-${suffix}`;
}

function applyWorld(
  raw: Json,
  target: { id?: string; name?: string; language?: string },
  idLocked: boolean,
  errors: string[],
  notes: string[],
): void {
  if (!isRecord(raw)) {
    errors.push('"world" must be an object with id, name, and language');
    return;
  }
  checkKeys(raw, ["id", "name", "language"], "world", errors);
  if (raw.id !== undefined && !idLocked) {
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    if (
      /^[a-z][a-z0-9-]{0,60}$/.test(id) &&
      isPackageId(id) &&
      id !== SESSION &&
      !id.includes("/")
    ) {
      target.id = id;
    } else {
      notes.push(
        'world.id was not valid English lowercase kebab-case; a generated "world-..." id will be used.',
      );
    }
  }
  if (raw.name !== undefined) {
    const name = reqText(raw, "name", "world", errors);
    if (name) target.name = name;
  }
  if (raw.language !== undefined) {
    if (typeof raw.language !== "string" || !isValidLanguage(raw.language)) {
      errors.push(
        'world.language must be a valid language tag such as "zh-CN" or "en"',
      );
    } else {
      target.language = raw.language.trim();
    }
  }
}

function parseFromList(
  raw: Json | undefined,
  paragraphs: readonly IdeaParagraph[],
  fieldLabel: string,
  allowSingleInt = false,
):
  | { readonly ok: true; readonly quotes: readonly string[] }
  | { readonly ok: false; readonly error: string } {
  const list =
    allowSingleInt && parsePositiveInt(raw) !== undefined ? [raw] : raw;
  if (!Array.isArray(list) || list.length === 0) {
    return {
      ok: false,
      error: `${fieldLabel}: must be a non-empty list of 1-based paragraph numbers (1..${paragraphs.length})`,
    };
  }
  const quotes: string[] = [];
  const seen = new Set<string>();
  for (const entry of list) {
    const n = parsePositiveInt(entry);
    if (n === undefined || n > paragraphs.length) {
      return {
        ok: false,
        error: `${fieldLabel}: paragraph number ${JSON.stringify(entry)} does not exist (valid range: 1..${paragraphs.length})`,
      };
    }
    const text = paragraphs[n - 1]!.text;
    if (!seen.has(text)) {
      seen.add(text);
      quotes.push(text);
    }
  }
  return { ok: true, quotes };
}

function parseDraftStart(
  raw: Json,
  paragraphs: readonly IdeaParagraph[],
):
  | { readonly ok: true; readonly start: RecordedStart }
  | { readonly ok: false; readonly errors: readonly string[] } {
  if (!isRecord(raw)) {
    return {
      ok: false,
      errors: ['"start" must be an object with "item" and "from"'],
    };
  }
  const errors: string[] = [];
  checkKeys(raw, ["item", "from"], "start", errors);
  const item =
    typeof raw.item === "string" && isItemId(raw.item.trim())
      ? raw.item.trim()
      : (errors.push(
          'start.item must be a valid bare item id (e.g. "courtyard")',
        ),
        undefined);
  const from = parseFromList(raw.from, paragraphs, "start.from", true);
  if (!from.ok) errors.push(from.error);
  if (errors.length > 0 || !from.ok || !item) return { ok: false, errors };
  return { ok: true, start: { item, from: from.quotes } };
}

function validateItemEntry(
  entry: Readonly<Record<string, Json>>,
  label: string,
  paragraphs: readonly IdeaParagraph[],
  pluginTypes: readonly TypeItem[],
  worldId: string,
):
  | { readonly ok: true; readonly id: string; readonly recorded: RecordedItem }
  | { readonly ok: false; readonly errors: readonly string[] } {
  const errors: string[] = [];
  checkKeys(
    entry,
    ["from", "item"],
    label,
    errors,
    "wrap item fields inside { from: [...], item: { ... } }",
  );
  const from = parseFromList(entry.from, paragraphs, `${label}.from`);
  if (!from.ok) errors.push(from.error);
  if (!isRecord(entry.item)) {
    errors.push(`${label}.item must be an object with "type" and "id"`);
    return { ok: false, errors };
  }

  const rawItem = entry.item;
  const rawType =
    typeof rawItem.type === "string" ? rawItem.type.trim() : undefined;
  const rawId = typeof rawItem.id === "string" ? rawItem.id.trim() : undefined;
  const who = rawId ? `item "${rawId}"` : label;

  if (!rawId || !isItemId(rawId)) {
    errors.push(
      `${who}: requires a valid "id" (letters, digits, "-" or "_", max 128 chars)`,
    );
  }
  if (!rawType) {
    errors.push(
      `${who}: requires "type" (allowed: ${allowedTypeSummary(pluginTypes)})`,
    );
    return { ok: false, errors };
  }

  if (rawType === "rule") {
    checkKeys(rawItem, ["type", "id", "text", "secret"], who, errors);
    const text =
      typeof rawItem.text === "string" ? normalizeSentence(rawItem.text) : "";
    if (!text) {
      errors.push(
        `${who}.text: rule requires a non-empty plain-language sentence`,
      );
    } else if (!HAS_WORD_CHAR.test(text)) {
      errors.push(`${who}.text: rule sentence must contain letters or digits`);
    } else if (text.length > MAX_RULE_SENTENCE) {
      errors.push(
        `${who}.text: rule sentence must be at most ${MAX_RULE_SENTENCE} characters`,
      );
    }
    if (rawItem.secret !== undefined && typeof rawItem.secret !== "boolean") {
      errors.push(`${who}.secret: must be true or false`);
    }
    if (errors.length > 0 || !from.ok || !rawId) return { ok: false, errors };
    return {
      ok: true,
      id: rawId,
      recorded: {
        from: from.quotes,
        item: {
          type: "rule",
          id: rawId,
          text,
          ...(rawItem.secret === true ? { secret: true } : {}),
        },
      },
    };
  }

  // Disallowed bare kernel types are always rejected even if a plugin defines the same bare name.
  if (DISALLOWED_KERNEL_TYPES.has(rawType)) {
    const matches = pluginTypes.filter((t) => t.id === rawType);
    errors.push(
      matches.length > 0
        ? `${who}: bare type "${rawType}" is a disallowed kernel type; use the plugin's full type name: ${matches.map((t) => t.ref).join(", ")}`
        : rawType === "trigger"
          ? `${who}: type "trigger" is not allowed; write a plain sentence using type "rule" instead`
          : `${who}: type "${rawType}" is not allowed; allowed types: ${allowedTypeSummary(pluginTypes)}`,
    );
    return { ok: false, errors };
  }

  let matchedPluginType: TypeItem | undefined;
  if (!KERNEL_DRAFT_TYPES.has(rawType)) {
    const found = findType(pluginTypes, rawType, worldId, {
      extraKnown: [...KERNEL_DRAFT_TYPES],
    });
    if (!found.ok) {
      const hint =
        found.kind === "ambiguous"
          ? undefined
          : found.kind === "unknown"
            ? hintOf(found.near)
            : found.hint;
      errors.push(
        found.kind === "ambiguous"
          ? `${who}: type "${rawType}" is defined by several plugins; use a full name: ${found.candidates.map((t) => t.ref).join(", ")}`
          : `${who}: type "${rawType}" is not allowed${hint ? ` (${hint})` : ""}; allowed types: ${allowedTypeSummary(pluginTypes)}`,
      );
      return { ok: false, errors };
    }
    matchedPluginType = found.type;
  }

  if (errors.length > 0 || !from.ok || !rawId) return { ok: false, errors };

  const itemProblems: Problem[] = [];
  const normalizedRaw: Record<string, Json> = {
    ...rawItem,
    type: rawType,
    id: rawId,
  };
  const parsed = readItem(normalizedRaw, itemProblems, {
    pkg: worldId,
    pkgKind: "world",
  });
  for (const p of itemProblems) {
    if (p.level === "error" || p.hint || p.message.includes("unknown field")) {
      const fieldPart = p.field ? `.${p.field}` : "";
      const hint = p.hint ? ` (${p.hint})` : "";
      errors.push(`${who}${fieldPart}: ${p.message}${hint}`);
    }
  }
  if (!parsed) {
    if (errors.length === 0) errors.push(`${who}: invalid item shape`);
    return { ok: false, errors };
  }

  if (matchedPluginType) {
    if (parsed.type !== "other") {
      errors.push(
        `${who}: type "${rawType}" collided with a kernel type; use full name "${matchedPluginType.ref}"`,
      );
      return { ok: false, errors };
    }
    for (const m of allMisfits(matchedPluginType.fields, parsed.data)) {
      const hint = m.hint ?? fieldHint(m.field, matchedPluginType.fields);
      errors.push(
        `${who}.${m.field}: does not fit type "${matchedPluginType.ref}": ${m.reason}${hint ? ` (${hint})` : ""}`,
      );
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    id: rawId,
    recorded: { from: from.quotes, item: canonicalItemRecord(normalizedRaw) },
  };
}

function allowedTypeSummary(pluginTypes: readonly TypeItem[]): string {
  const kernelSet = new Set(KERNEL_TYPES);
  const byId = new Map<string, number>();
  for (const t of pluginTypes) byId.set(t.id, (byId.get(t.id) ?? 0) + 1);
  const extra = pluginTypes.map((t) =>
    (byId.get(t.id) ?? 0) > 1 || kernelSet.has(t.id) ? t.ref : t.id,
  );
  return [...KERNEL_DRAFT_TYPES, ...extra].join(", ");
}

type ParsedPromptEntry =
  | {
      readonly ok: true;
      readonly kind: "question";
      readonly key: string;
      readonly name: string;
      readonly question: Omit<OpenQuestion, "number">;
    }
  | {
      readonly ok: true;
      readonly kind: "suggestion";
      readonly key: string;
      readonly name: string;
      readonly suggestion: Omit<OpenSuggestion, "number">;
    }
  | { readonly ok: false; readonly errors: readonly string[] };

function parseDraftPromptEntry(
  raw: Json | undefined,
  label: string,
  kind: "question" | "suggestion",
): ParsedPromptEntry {
  const reqFields =
    kind === "question"
      ? (["question", "why", "suggest"] as const)
      : (["title", "text", "why"] as const);
  const allowed =
    kind === "question" ? [...reqFields, "blocking"] : [...reqFields];

  if (!isRecord(raw)) {
    return {
      ok: false,
      errors: [`${label}: must be an object with ${reqFields.join(", ")}`],
    };
  }
  const errors: string[] = [];
  checkKeys(raw, allowed, label, errors);
  const values: Record<string, string> = {};
  for (const field of reqFields) {
    const val = reqText(raw, field, label, errors);
    if (val) values[field] = val;
  }
  if (
    kind === "question" &&
    raw.blocking !== undefined &&
    typeof raw.blocking !== "boolean"
  ) {
    errors.push(`${label}.blocking: must be true or false`);
  }
  if (errors.length > 0) return { ok: false, errors };

  if (kind === "question") {
    return {
      ok: true,
      kind: "question",
      key: normalizeChoiceKey(values.question!),
      name: values.question!,
      question: {
        question: values.question!,
        why: values.why!,
        suggest: values.suggest!,
        ...(raw.blocking === true ? { blocking: true } : {}),
      },
    };
  }
  return {
    ok: true,
    kind: "suggestion",
    key: normalizeChoiceKey(values.text!),
    name: values.title!,
    suggestion: { title: values.title!, text: values.text!, why: values.why! },
  };
}
