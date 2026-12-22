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
import { allMisfits, isRecord, parsePositiveInt, toJson } from "../values.js";
import { normalizeChoiceKey } from "./choices.js";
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

const KERNEL_ALLOWED_TYPES = new Set([
  "note",
  "character",
  "place",
  "thing",
  "state",
  "rule",
]);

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
const DRAFT_KEY_SET = new Set<string>(DRAFT_KEYS);

const WORLD_KEYS = ["id", "name", "language"] as const;
const START_KEYS = ["item", "from"] as const;
const ITEM_WRAPPER_KEYS = ["from", "item"] as const;
const RULE_KEYS = ["type", "id", "text", "secret"] as const;
const QUESTION_KEYS = ["question", "why", "suggest", "blocking"] as const;
const SUGGESTION_KEYS = ["title", "text", "why"] as const;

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
  const defaultLanguage = detectDefaultLanguage(options.idea);
  const fallbackId = fallbackWorldId(options.idea);

  // Start from surviving items whose original quotes are still intact in idea.md.
  const draftItems = new Map<string, RecordedItem>();
  const droppedStaleIds: string[] = [];
  if (prev) {
    for (const entry of prev.items) {
      const id = String(entry.item.id);
      if (entry.from.every((q) => currentParagraphTexts.has(q))) {
        draftItems.set(id, entry);
      } else {
        droppedStaleIds.push(id);
      }
    }
  }

  let draftStart: RecordedStart | undefined =
    prev?.start && prev.start.from.every((q) => currentParagraphTexts.has(q))
      ? prev.start
      : undefined;

  let draftWorld: { id?: string; name?: string; language?: string } = prev
    ? { ...prev.world }
    : {};

  const prevHashSet = new Set(prev?.paragraphHashes ?? []);
  const newParagraphs: IdeaParagraph[] = prev
    ? paragraphs.filter((_, i) => !prevHashSet.has(currentParagraphHashes[i]!))
    : [];
  const newNonHeadingParagraphs = newParagraphs.filter((p) => !p.heading);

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
  let nextNumber = prev?.nextNumber ?? 1;

  const followUp = options.followUp === true;
  const systemPrompt = buildOrganizeSystemPrompt({
    pluginTypes,
    followUp,
    hasPrevious: prev !== undefined,
  });
  const userPrompt = buildOrganizeUserPrompt({
    paragraphs,
    previous: prev,
    survivingItems: [...draftItems.values()],
    survivingStart: draftStart,
    newParagraphIndices: newParagraphs.map((p) => p.index),
    droppedStaleIds,
    followUp,
  });

  const initialMessages: readonly ModelMessage[] = [
    { role: "system", text: systemPrompt },
    { role: "user", text: userPrompt },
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

  const effectiveWorldId = (): string => {
    if (prev) return prev.world.id;
    return draftWorld.id ?? fallbackId;
  };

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
    const suggests = computeSuggests(items, pluginTypes, worldId);
    return {
      ideaHash,
      paragraphHashes: currentParagraphHashes,
      plugins: pluginIds,
      world,
      ...(start !== undefined ? { start } : {}),
      suggests,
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

    // Duplicate rule sentence check (different draft rule IDs with same normalized text).
    const ruleIdByNorm = new Map<string, string>();
    const ruleIdsBySentence = new Map<string, string[]>();
    for (const [id, entry] of itemsMap) {
      if (entry.item.type !== "rule") continue;
      const text = typeof entry.item.text === "string" ? entry.item.text : "";
      const norm = normalizeSentence(text);
      const list = ruleIdsBySentence.get(norm);
      if (list) list.push(id);
      else ruleIdsBySentence.set(norm, [id]);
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

    for (const lib of [libWith, libAlone]) {
      for (const p of lib.problems) {
        if (p.level !== "error") continue;
        if (p.package && p.package !== snap.world.id) continue;
        if (ignoreMissingStart(p)) continue;
        const target = [p.item, p.field].filter(Boolean).join(".");
        const hint = p.hint ? ` (${p.hint})` : "";
        pushIssue({
          itemId: p.item && itemsMap.has(p.item) ? p.item : undefined,
          message: `${target ? `${target}: ` : ""}${p.message}${hint}`,
        });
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
        for (const p of related) {
          const target = [p.item, p.field].filter(Boolean).join(".");
          const hint = p.hint ? ` (${p.hint})` : "";
          pushIssue({
            itemId: item.id,
            message: `${target ? `${target}: ` : ""}${p.message}${hint}`,
          });
        }
      } else {
        pushIssue({
          itemId: item.id,
          message: `item "${item.id}" has type "${item.typeName}" which does not match any active plugin type`,
        });
      }
    }

    // Secret things cannot start in the player's stock.
    for (const [id, entry] of itemsMap) {
      if (entry.item.type !== "thing" || entry.item.secret !== true) continue;
      const stock = entry.item.stock;
      if (isRecord(stock) && Object.hasOwn(stock, PLAYER)) {
        pushIssue({
          itemId: id,
          message: `thing "${id}": a secret thing cannot start in "player" stock (items held by the player are immediately public); give it to a character/place or remove secret: true`,
        });
      }
    }

    // Public text must not reveal any secret item's name.
    for (const leak of findSecretNameLeaks(loaded)) {
      if (leak.itemId) {
        pushIssue({
          itemId: leak.itemId,
          message: `item "${leak.itemId}" field "${leak.field}" mentions secret item "${leak.secretName}"; remove it from public text or mark "${leak.itemId}" secret: true`,
        });
      } else if (leak.sentence) {
        const matchedRuleIds =
          ruleIdsBySentence.get(normalizeSentence(leak.sentence)) ?? [];
        const ruleId = matchedRuleIds[0];
        pushIssue({
          itemId: ruleId,
          message: `public rule${ruleId ? ` "${ruleId}"` : ""} mentions secret item "${leak.secretName}"; mark the rule secret: true or remove "${leak.secretName}" from public text`,
        });
      }
    }

    // Reject once on re-organize if any new/changed non-heading paragraph went unused.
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
        const callErrors: string[] = [];
        const notes: string[] = [];

        for (const key of Object.keys(raw)) {
          if (!DRAFT_KEY_SET.has(key)) {
            const hint = hintOf(nearest(key, DRAFT_KEYS, 1));
            callErrors.push(
              `unknown field "${key}" in draft${hint ? ` (${hint})` : ""}; allowed fields: ${DRAFT_KEYS.join(", ")}`,
            );
          }
        }

        // 1. world
        if (raw.world !== undefined) {
          const wErrs = applyWorld(
            raw.world,
            draftWorld,
            prev !== undefined,
            notes,
          );
          callErrors.push(...wErrs);
        }

        // 2. remove & items conflict detection
        const removeIds: string[] = [];
        const removeSet = new Set<string>();
        const removeDupes = new Set<string>();
        if (raw.remove !== undefined) {
          if (!Array.isArray(raw.remove)) {
            callErrors.push('"remove" must be a list of item id strings');
          } else {
            for (let i = 0; i < raw.remove.length; i++) {
              const id = raw.remove[i];
              if (typeof id !== "string" || !id.trim()) {
                callErrors.push(`remove[${i}] must be a non-empty item id`);
                continue;
              }
              const trimmed = id.trim();
              if (removeSet.has(trimmed)) removeDupes.add(trimmed);
              else {
                removeSet.add(trimmed);
                removeIds.push(trimmed);
              }
            }
          }
        }
        for (const dup of removeDupes) {
          callErrors.push(
            `remove: duplicate item id "${dup}" in the same call`,
          );
        }

        const rawItems = raw.items;
        const itemIdCounts = new Map<string, number>();
        if (rawItems !== undefined) {
          if (!Array.isArray(rawItems)) {
            callErrors.push('"items" must be a list of { from, item } objects');
          } else {
            for (const entry of rawItems) {
              if (!isRecord(entry) || !isRecord(entry.item)) continue;
              if (typeof entry.item.id === "string" && entry.item.id.trim()) {
                const id = entry.item.id.trim();
                itemIdCounts.set(id, (itemIdCounts.get(id) ?? 0) + 1);
              }
            }
          }
        }

        const conflictedIds = new Set<string>();
        for (const [id, count] of itemIdCounts) {
          if (count > 1) {
            conflictedIds.add(id);
            callErrors.push(
              `items: duplicate item id "${id}" in the same call; submit each id once per call`,
            );
          }
          if (removeSet.has(id)) {
            conflictedIds.add(id);
            callErrors.push(
              `item id "${id}" appears in both "items" and "remove" in the same call`,
            );
          }
        }

        // 3. Apply non-conflicted removals.
        let removedCount = 0;
        for (const id of removeIds) {
          if (conflictedIds.has(id) || removeDupes.has(id)) continue;
          if (!draftItems.has(id)) {
            const hint = hintOf(nearest(id, draftItems.keys(), 1));
            callErrors.push(
              `remove: item "${id}" does not exist in draft${hint ? ` (${hint})` : ""}`,
            );
            continue;
          }
          draftItems.delete(id);
          removedCount++;
        }

        // 4. Validate and upsert non-conflicted items.
        let acceptedItems = 0;
        const worldId = effectiveWorldId();
        if (Array.isArray(rawItems)) {
          for (let i = 0; i < rawItems.length; i++) {
            const entry = rawItems[i];
            const label = `items[${i}]`;
            if (!isRecord(entry)) {
              callErrors.push(
                `${label}: must be an object with "from" and "item"`,
              );
              continue;
            }
            const entryId =
              isRecord(entry.item) && typeof entry.item.id === "string"
                ? entry.item.id.trim()
                : undefined;
            if (entryId && conflictedIds.has(entryId)) continue;

            const validated = validateItemEntry(
              entry,
              label,
              paragraphs,
              pluginTypes,
              worldId,
            );
            if (!validated.ok) {
              callErrors.push(...validated.errors);
              continue;
            }
            draftItems.set(validated.id, validated.recorded);
            acceptedItems++;
          }
        }

        // 5. start
        if (raw.start !== undefined) {
          const parsedStart = parseDraftStart(raw.start, paragraphs);
          if (!parsedStart.ok) {
            callErrors.push(...parsedStart.errors);
          } else {
            draftStart = parsedStart.start;
          }
        }

        // 6. withdraw
        if (raw.withdraw !== undefined) {
          if (!Array.isArray(raw.withdraw)) {
            callErrors.push(
              '"withdraw" must be a list of positive integer numbers',
            );
          } else {
            for (let i = 0; i < raw.withdraw.length; i++) {
              const num = parsePositiveInt(raw.withdraw[i]);
              if (num === undefined) {
                callErrors.push(`withdraw[${i}]: must be a positive integer`);
                continue;
              }
              const qIdx = openQuestions.findIndex((q) => q.number === num);
              if (qIdx >= 0) {
                openQuestions.splice(qIdx, 1);
                continue;
              }
              const sIdx = openSuggestions.findIndex((s) => s.number === num);
              if (sIdx >= 0) {
                openSuggestions.splice(sIdx, 1);
                continue;
              }
              callErrors.push(
                `withdraw: #${num} is not an open question or suggestion`,
              );
            }
          }
        }

        // 7. questions
        if (raw.questions !== undefined) {
          if (!Array.isArray(raw.questions)) {
            callErrors.push('"questions" must be a list of question objects');
          } else {
            const openQKeys = new Set(
              openQuestions.map((q) => normalizeChoiceKey(q.question)),
            );
            for (let i = 0; i < raw.questions.length; i++) {
              const parsed = parseQuestion(raw.questions[i], `questions[${i}]`);
              if (!parsed.ok) {
                callErrors.push(...parsed.errors);
                continue;
              }
              const key = normalizeChoiceKey(parsed.question.question);
              if (rejectedQuestionKeys.has(key) || openQKeys.has(key)) {
                continue;
              }
              if (openQuestions.length >= MAX_OPEN_QUESTIONS) {
                callErrors.push(
                  `questions[${i}]: at most ${MAX_OPEN_QUESTIONS} open questions are allowed; withdraw resolved ones or omit less important questions`,
                );
                continue;
              }
              openQKeys.add(key);
              openQuestions.push({
                number: nextNumber++,
                ...parsed.question,
              });
            }
          }
        }

        // 8. suggestions
        if (raw.suggestions !== undefined) {
          if (followUp) {
            if (Array.isArray(raw.suggestions) && raw.suggestions.length > 0) {
              notes.push(
                "Ignored new suggestions: follow-up rounds after author choices do not accept new suggestions.",
              );
            }
          } else if (!Array.isArray(raw.suggestions)) {
            callErrors.push(
              '"suggestions" must be a list of suggestion objects',
            );
          } else {
            const openSKeys = new Set(
              openSuggestions.map((s) => normalizeChoiceKey(s.text)),
            );
            for (let i = 0; i < raw.suggestions.length; i++) {
              const parsed = parseSuggestion(
                raw.suggestions[i],
                `suggestions[${i}]`,
              );
              if (!parsed.ok) {
                callErrors.push(...parsed.errors);
                continue;
              }
              const key = normalizeChoiceKey(parsed.suggestion.text);
              if (rejectedSuggestionKeys.has(key) || openSKeys.has(key)) {
                continue;
              }
              if (openSuggestions.length >= MAX_OPEN_SUGGESTIONS) {
                callErrors.push(
                  `suggestions[${i}]: at most ${MAX_OPEN_SUGGESTIONS} open suggestions are allowed; keep only the strongest ones`,
                );
                continue;
              }
              openSKeys.add(key);
              openSuggestions.push({
                number: nextNumber++,
                ...parsed.suggestion,
              });
            }
          }
        }

        // 9. done validation
        if (raw.done !== undefined && typeof raw.done !== "boolean") {
          callErrors.push('"done" must be true or false');
        }

        if (raw.done === true) {
          const check = validateCurrentDraft(
            draftItems,
            draftStart,
            !warnedUnusedNew,
          );
          if (check.triggeredUnusedNew) warnedUnusedNew = true;

          const allDoneErrors = [
            ...callErrors,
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

          // Exceeded 3 done rejections: try dropping broken items and re-checking.
          const dropped: DroppedItem[] = [];
          const trimmedItems = new Map(draftItems);
          for (let round = 0; round < 4; round++) {
            const recheck = validateCurrentDraft(
              trimmedItems,
              draftStart,
              false,
            );
            if (recheck.issues.length === 0) {
              resultRecord = buildRecordSnapshot(trimmedItems, draftStart);
              resultDropped = dropped;
              finished = true;
              return `Accepted after dropping ${dropped.length} broken item(s).`;
            }
            const badIds = new Map<string, string[]>();
            for (const iss of recheck.issues) {
              if (!iss.itemId || !trimmedItems.has(iss.itemId)) continue;
              const list = badIds.get(iss.itemId);
              if (list) list.push(iss.message);
              else badIds.set(iss.itemId, [iss.message]);
            }
            if (badIds.size === 0) {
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

          const finalCheck = validateCurrentDraft(
            trimmedItems,
            draftStart,
            false,
          );
          if (finalCheck.issues.length === 0) {
            resultRecord = buildRecordSnapshot(trimmedItems, draftStart);
            resultDropped = dropped;
            finished = true;
            return `Accepted after dropping ${dropped.length} broken item(s).`;
          }
          failedReason = `Could not produce a valid world package after dropping broken items: ${finalCheck.issues.map((i) => i.message).join("; ")}`;
          finished = true;
          return `Failed: ${failedReason}`;
        }

        const summaryParts: string[] = [];
        if (acceptedItems > 0)
          summaryParts.push(`accepted ${acceptedItems} item(s)`);
        if (removedCount > 0)
          summaryParts.push(`removed ${removedCount} item(s)`);
        summaryParts.push(`total items in draft: ${draftItems.size}`);

        const lines: string[] = [];
        if (callErrors.length > 0) {
          lines.push(
            `Draft updated (${summaryParts.join(", ")}), with errors:`,
          );
          for (const e of callErrors) lines.push(`- ${e}`);
        } else {
          lines.push(`Recorded (${summaryParts.join(", ")}).`);
        }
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

function inspectPlugins(plugins: readonly LoadedPackage[]):
  | {
      readonly ok: true;
      readonly pluginTypes: readonly TypeItem[];
      readonly pluginIds: readonly string[];
    }
  | { readonly ok: false; readonly error: string } {
  if (plugins.length === 0) {
    return { ok: true, pluginTypes: [], pluginIds: [] };
  }
  for (const pkg of plugins) {
    if (!pkg.info) {
      const first = pkg.problems.find((p) => p.level === "error");
      return {
        ok: false,
        error: `Plugin package failed to load: ${first?.message ?? "invalid package.yaml"}`,
      };
    }
    if (pkg.info.kind !== "plugin") {
      return {
        ok: false,
        error: `--with package "${pkg.info.id}" is a world, not a plugin`,
      };
    }
    const err = pkg.problems.find((p) => p.level === "error");
    if (err) {
      return {
        ok: false,
        error: `Plugin "${pkg.info.id}" has load error: ${err.message}`,
      };
    }
  }
  const lib = buildLibrary(plugins, { code: "unchecked" });
  const libErr = lib.problems.find((p) => p.level === "error");
  if (libErr) {
    return {
      ok: false,
      error: `Plugin library error: ${libErr.message}`,
    };
  }
  const pluginTypes = [...lib.items.values()]
    .filter((i): i is TypeItem => i.type === "type")
    .sort((a, b) => (a.ref < b.ref ? -1 : 1));
  const pluginIds = [...new Set(plugins.map((p) => p.info!.id))].sort();
  return { ok: true, pluginTypes, pluginIds };
}

function detectDefaultLanguage(idea: string): string {
  return /\p{Script=Han}/u.test(idea) ? "zh-CN" : "en";
}

function fallbackWorldId(idea: string): string {
  const hash = sha256Hex(idea);
  let suffix = "";
  for (let i = 0; i < 6; i++) {
    const byte = parseInt(hash.slice(i * 2, i * 2 + 2), 16);
    suffix += String.fromCharCode(97 + (byte % 26));
  }
  return `world-${suffix}`;
}

function isValidWorldId(raw: string): boolean {
  return (
    /^[a-z][a-z0-9-]{0,60}$/.test(raw) &&
    isPackageId(raw) &&
    raw !== SESSION &&
    !raw.includes("/")
  );
}

function applyWorld(
  raw: Json,
  target: { id?: string; name?: string; language?: string },
  idLocked: boolean,
  notes: string[],
): string[] {
  const errors: string[] = [];
  if (!isRecord(raw)) {
    return ['"world" must be an object with id, name, and language'];
  }
  for (const key of Object.keys(raw)) {
    if (!WORLD_KEYS.includes(key as (typeof WORLD_KEYS)[number])) {
      const hint = hintOf(nearest(key, WORLD_KEYS, 1));
      errors.push(
        `world: unknown field "${key}"${hint ? ` (${hint})` : ""}; allowed: ${WORLD_KEYS.join(", ")}`,
      );
    }
  }
  if (raw.id !== undefined && !idLocked) {
    if (typeof raw.id === "string" && isValidWorldId(raw.id.trim())) {
      target.id = raw.id.trim();
    } else {
      notes.push(
        'world.id was not valid English lowercase kebab-case; a generated "world-..." id will be used.',
      );
    }
  }
  if (raw.name !== undefined) {
    if (typeof raw.name !== "string" || !raw.name.trim()) {
      errors.push("world.name must be non-empty text");
    } else {
      target.name = raw.name.trim();
    }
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
  return errors;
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
  for (const key of Object.keys(raw)) {
    if (!START_KEYS.includes(key as (typeof START_KEYS)[number])) {
      const hint = hintOf(nearest(key, START_KEYS, 1));
      errors.push(
        `start: unknown field "${key}"${hint ? ` (${hint})` : ""}; allowed: item, from`,
      );
    }
  }
  let item: string | undefined;
  if (typeof raw.item !== "string" || !isItemId(raw.item.trim())) {
    errors.push('start.item must be a valid bare item id (e.g. "courtyard")');
  } else {
    item = raw.item.trim();
  }
  const from = parseFromList(raw.from, paragraphs, "start.from", true);
  if (!from.ok) errors.push(from.error);
  if (errors.length > 0 || !from.ok) return { ok: false, errors };
  return { ok: true, start: { item: item!, from: from.quotes } };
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
  for (const key of Object.keys(entry)) {
    if (
      !ITEM_WRAPPER_KEYS.includes(key as (typeof ITEM_WRAPPER_KEYS)[number])
    ) {
      const hint = hintOf(nearest(key, ITEM_WRAPPER_KEYS, 1));
      errors.push(
        `${label}: unknown wrapper field "${key}"${hint ? ` (${hint})` : ""}; wrap item fields inside { from: [...], item: { ... } }`,
      );
    }
  }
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
    const ruleErrs = validateRuleItem(rawItem, who);
    errors.push(...ruleErrs);
    if (errors.length > 0) return { ok: false, errors };
    const cleanRule: Record<string, Json> = {
      type: "rule",
      id: rawId!,
      text: normalizeSentence(String(rawItem.text)),
      ...(rawItem.secret === true ? { secret: true } : {}),
    };
    return {
      ok: true,
      id: rawId!,
      recorded: { from: from.ok ? from.quotes : [], item: cleanRule },
    };
  }

  let matchedPluginType: TypeItem | undefined;
  if (!KERNEL_ALLOWED_TYPES.has(rawType)) {
    if (rawType === "trigger") {
      errors.push(
        `${who}: type "trigger" is not allowed; write a plain sentence using type "rule" instead`,
      );
      return { ok: false, errors };
    }
    const found = findType(pluginTypes, rawType, worldId, {
      extraKnown: [...KERNEL_ALLOWED_TYPES],
    });
    if (!found.ok) {
      if (found.kind === "ambiguous") {
        errors.push(
          `${who}: type "${rawType}" is defined by several plugins; use a full name: ${found.candidates.map((t) => t.ref).join(", ")}`,
        );
      } else {
        const hint = found.kind === "unknown" ? hintOf(found.near) : found.hint;
        errors.push(
          `${who}: type "${rawType}" is not allowed${hint ? ` (${hint})` : ""}; allowed types: ${allowedTypeSummary(pluginTypes)}`,
        );
      }
      return { ok: false, errors };
    }
    matchedPluginType = found.type;
  }

  if (errors.length > 0) return { ok: false, errors };

  // Validate item shape using the kernel's own `readItem`.
  const itemProblems: Problem[] = [];
  const normalizedRaw: Record<string, Json> = {
    ...rawItem,
    type: rawType,
    id: rawId!,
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
    const misfits = allMisfits(matchedPluginType.fields, parsed.data);
    for (const m of misfits) {
      const hint = m.hint ?? fieldHint(m.field, matchedPluginType.fields);
      errors.push(
        `${who}.${m.field}: does not fit type "${matchedPluginType.ref}": ${m.reason}${hint ? ` (${hint})` : ""}`,
      );
    }
  }

  if (errors.length > 0) return { ok: false, errors };

  return {
    ok: true,
    id: rawId!,
    recorded: {
      from: from.ok ? from.quotes : [],
      item: canonicalItemRecord(normalizedRaw),
    },
  };
}

function validateRuleItem(
  raw: Readonly<Record<string, Json>>,
  who: string,
): string[] {
  const errors: string[] = [];
  for (const key of Object.keys(raw)) {
    if (!RULE_KEYS.includes(key as (typeof RULE_KEYS)[number])) {
      const hint = hintOf(nearest(key, RULE_KEYS, 1));
      errors.push(
        `${who}.${key}: unknown field "${key}" on rule${hint ? ` (${hint})` : ""}; allowed: type, id, text, secret`,
      );
    }
  }
  if (typeof raw.text !== "string" || !normalizeSentence(raw.text)) {
    errors.push(
      `${who}.text: rule requires a non-empty plain-language sentence`,
    );
  } else {
    const norm = normalizeSentence(raw.text);
    if (!HAS_WORD_CHAR.test(norm)) {
      errors.push(`${who}.text: rule sentence must contain letters or digits`);
    } else if (norm.length > MAX_RULE_SENTENCE) {
      errors.push(
        `${who}.text: rule sentence must be at most ${MAX_RULE_SENTENCE} characters`,
      );
    }
  }
  if (raw.secret !== undefined && typeof raw.secret !== "boolean") {
    errors.push(`${who}.secret: must be true or false`);
  }
  return errors;
}

function allowedTypeSummary(pluginTypes: readonly TypeItem[]): string {
  const byId = new Map<string, number>();
  for (const t of pluginTypes) byId.set(t.id, (byId.get(t.id) ?? 0) + 1);
  const extra = pluginTypes.map((t) =>
    (byId.get(t.id) ?? 0) > 1 ? t.ref : t.id,
  );
  return [...KERNEL_ALLOWED_TYPES, ...extra].join(", ");
}

function parseQuestion(
  raw: Json | undefined,
  label: string,
):
  | {
      readonly ok: true;
      readonly question: Omit<OpenQuestion, "number">;
    }
  | { readonly ok: false; readonly errors: readonly string[] } {
  if (!isRecord(raw)) {
    return {
      ok: false,
      errors: [`${label}: must be an object with question, why, suggest`],
    };
  }
  const errors: string[] = [];
  for (const key of Object.keys(raw)) {
    if (!QUESTION_KEYS.includes(key as (typeof QUESTION_KEYS)[number])) {
      const hint = hintOf(nearest(key, QUESTION_KEYS, 1));
      errors.push(
        `${label}.${key}: unknown field "${key}"${hint ? ` (${hint})` : ""}; allowed: ${QUESTION_KEYS.join(", ")}`,
      );
    }
  }
  const question =
    typeof raw.question === "string" && raw.question.trim()
      ? raw.question.trim()
      : undefined;
  const why =
    typeof raw.why === "string" && raw.why.trim() ? raw.why.trim() : undefined;
  const suggest =
    typeof raw.suggest === "string" && raw.suggest.trim()
      ? raw.suggest.trim()
      : undefined;
  if (!question) errors.push(`${label}.question: must be non-empty text`);
  if (!why) errors.push(`${label}.why: must be non-empty text`);
  if (!suggest) errors.push(`${label}.suggest: must be non-empty text`);
  if (raw.blocking !== undefined && typeof raw.blocking !== "boolean") {
    errors.push(`${label}.blocking: must be true or false`);
  }
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    question: {
      question: question!,
      why: why!,
      suggest: suggest!,
      ...(raw.blocking === true ? { blocking: true } : {}),
    },
  };
}

function parseSuggestion(
  raw: Json | undefined,
  label: string,
):
  | {
      readonly ok: true;
      readonly suggestion: Omit<OpenSuggestion, "number">;
    }
  | { readonly ok: false; readonly errors: readonly string[] } {
  if (!isRecord(raw)) {
    return {
      ok: false,
      errors: [`${label}: must be an object with title, text, why`],
    };
  }
  const errors: string[] = [];
  for (const key of Object.keys(raw)) {
    if (!SUGGESTION_KEYS.includes(key as (typeof SUGGESTION_KEYS)[number])) {
      const hint = hintOf(nearest(key, SUGGESTION_KEYS, 1));
      errors.push(
        `${label}.${key}: unknown field "${key}"${hint ? ` (${hint})` : ""}; allowed: ${SUGGESTION_KEYS.join(", ")}`,
      );
    }
  }
  const title =
    typeof raw.title === "string" && raw.title.trim()
      ? raw.title.trim()
      : undefined;
  const text =
    typeof raw.text === "string" && raw.text.trim()
      ? raw.text.trim()
      : undefined;
  const why =
    typeof raw.why === "string" && raw.why.trim() ? raw.why.trim() : undefined;
  if (!title) errors.push(`${label}.title: must be non-empty text`);
  if (!text) errors.push(`${label}.text: must be non-empty text`);
  if (!why) errors.push(`${label}.why: must be non-empty text`);
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    suggestion: { title: title!, text: text!, why: why! },
  };
}
