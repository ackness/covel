/**
 * Organizes an author's `idea.md` into a validated CreateRecord by running the
 * `draft` tool loop with shape validation, full package validation on `done`,
 * up to 3 `done` rejections, and fallback dropping of stubborn broken items.
 */
import { createCallBudget, runAgentLoop } from "../agents/index.js";
import {
  buildLibrary,
  isValidLanguage,
  loadPackage,
  normalizeSentence,
  resolveHolder,
} from "../items/index.js";
import { hintOf, nearest } from "../items/near.js";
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
import { isRecord, parsePositiveInt, sameJson, toJson } from "../values.js";
import {
  cleanSingleLine,
  isAnswered,
  normalizeChoiceKey,
  unsettledParagraphHashes,
} from "./choices.js";
import { sha256Hex } from "./hash.js";
import {
  buildDraftTool,
  buildOrganizeSystemPrompt,
  buildOrganizeUserPrompt,
  unsettledFix,
} from "./prompt.js";
import {
  checkKeys,
  computePluginHashes,
  computeSuggests,
  derivePackageFiles,
  KERNEL_DRAFT_TYPES,
  samePluginHashes,
  validateDraftItem,
} from "./record.js";
import { findSecretNameLeaks } from "./secret-leak.js";
import { splitIdea, type IdeaParagraph } from "./split.js";
import type {
  CreateRecord,
  OpenQuestion,
  OpenSuggestion,
  OrganizeOptions,
  OrganizeResult,
  RecordedItem,
  RecordedStart,
  RejectedEntry,
  UnsettledItem,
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
  const pluginCheck = inspectPlugins(plugins, options.record);
  if (!pluginCheck.ok) return { ok: false, error: pluginCheck.error };
  const { pluginTypes, pluginHashes } = pluginCheck;

  const prev = options.record;
  const currentParagraphTexts = new Set(paragraphs.map((p) => p.text));
  const currentParagraphHashes = paragraphs.map((p) => sha256Hex(p.text));
  const ideaHash = sha256Hex(options.idea);
  const defaultLanguage = /\p{Script=Han}/u.test(options.idea) ? "zh-CN" : "en";
  const fallbackId = fallbackWorldId(options.idea);

  // Single persistent ledger hydrated from `prev.unsettled` (monotonic `!n` keys, never reused).
  const ledger = new Map<string, UnsettledItem>();
  // A round after author choices takes no suggestions, so rejected ones wait for the next full round.
  const waitingSuggestions: UnsettledItem[] = [];
  let nextAnonKey = prev?.nextUnsettled ?? 1;
  for (const u of prev?.unsettled ?? []) {
    if (u.key.startsWith("!")) {
      const n = Number(u.key.slice(1));
      if (Number.isInteger(n) && n >= nextAnonKey) nextAnonKey = n + 1;
    }
    if (
      u.from.length > 0 &&
      !u.from.some((q) => currentParagraphTexts.has(q))
    ) {
      continue;
    }
    if (options.followUp && u.list === "suggestions")
      waitingSuggestions.push(u);
    else ledger.set(u.key, u);
  }
  // Quotes of entries whose resubmission passed the shape check; a later rejection still needs them.
  const clearedQuotes = new Map<string, readonly string[]>();
  const recordLedger = (entry: {
    /** An item id, or the `!n` key of the entry this one replaces. */
    readonly id?: string;
    readonly list?: UnsettledItem["list"];
    readonly type: string;
    readonly name?: string;
    readonly reason: string;
    readonly from: readonly string[];
  }): string => {
    const known = entry.id !== undefined ? ledger.get(entry.id) : undefined;
    const key =
      entry.id && (isItemId(entry.id) || (known && known.list === entry.list))
        ? entry.id
        : `!${nextAnonKey++}`;
    const prevEntry = ledger.get(key);
    const earlier = prevEntry?.from ?? clearedQuotes.get(key) ?? [];
    const from = [...new Set([...earlier, ...entry.from])];
    ledger.set(key, {
      key,
      ...(entry.list ? { list: entry.list } : {}),
      type: entry.type,
      ...(entry.name
        ? { name: entry.name }
        : prevEntry?.name
          ? { name: prevEntry.name }
          : {}),
      reason: entry.reason,
      from,
    });
    return key;
  };
  const formatLedgerLine = (entry: UnsettledItem): string =>
    `${entry.key.startsWith("!") ? `[${entry.key}] ` : ""}${entry.reason} — ${unsettledFix(entry)}`;

  // Start from surviving items whose quotes are intact; rows whose plugin table changed stay in
  // `draftItems` (as material) rather than entering `unsettled`, so their content is never lost.
  const draftItems = new Map<string, RecordedItem>();
  const survivingById = new Map<string, RecordedItem>();
  const untouchedSurviving = new Set<string>();
  const originalOrder = new Map<string, number>();
  const droppedStaleItems: RecordedItem[] = [];
  const mismatchedTableItems = new Map<string, string>();
  if (prev) {
    prev.items.forEach((entry, idx) => {
      const id = String(entry.item.id);
      originalOrder.set(id, idx);
      if (!entry.from.every((q) => currentParagraphTexts.has(q))) {
        droppedStaleItems.push(entry);
        return;
      }
      untouchedSurviving.add(id);
      let kept = entry;
      if (!KERNEL_DRAFT_TYPES.has(String(entry.item.type).trim())) {
        const fit = validateDraftItem(
          entry.item,
          id,
          prev.world.id,
          pluginTypes,
        );
        if (fit.ok) kept = { from: entry.from, item: fit.item };
        else mismatchedTableItems.set(id, fit.errors.join("; "));
      }
      draftItems.set(id, kept);
      survivingById.set(id, kept);
    });
  }

  let draftStart: RecordedStart | undefined =
    prev?.start && prev.start.from.every((q) => currentParagraphTexts.has(q))
      ? prev.start
      : undefined;
  const draftWorld: { id?: string; name?: string; language?: string } = prev
    ? { ...prev.world }
    : {};

  const prevHashSet = new Set(prev?.paragraphHashes ?? []);
  const prevUnsettledHashes = unsettledParagraphHashes([...ledger.values()]);
  const currentHashSet = new Set(currentParagraphHashes);
  const newParagraphs: IdeaParagraph[] = prev
    ? paragraphs.filter((_, i) => {
        const h = currentParagraphHashes[i]!;
        return !prevHashSet.has(h) || prevUnsettledHashes.has(h);
      })
    : [];
  const newNonHeadingParagraphs = newParagraphs.filter((p) => !p.heading);
  const newParagraphTexts = new Set(newParagraphs.map((p) => p.text));
  const sameParagraphOrder =
    prev !== undefined &&
    prev.paragraphHashes.length === currentParagraphHashes.length &&
    prev.paragraphHashes.every((h, i) => h === currentParagraphHashes[i]);
  const removedParagraphCount = prev
    ? prev.paragraphHashes.filter((h) => !currentHashSet.has(h)).length
    : 0;
  const reorderedParagraphs =
    prev !== undefined &&
    !sameParagraphOrder &&
    removedParagraphCount === 0 &&
    newParagraphs.length === 0;
  const pluginsChanged =
    prev !== undefined && !samePluginHashes(prev.plugins, pluginHashes);

  const openQuestions: OpenQuestion[] = prev
    ? prev.questions.filter((q) => !isAnswered(options.idea, q.question))
    : [];
  const carriedQuestionNums = new Set(openQuestions.map((q) => q.number));
  const openSuggestions: OpenSuggestion[] = prev ? [...prev.suggestions] : [];
  const rejected: readonly RejectedEntry[] = prev ? [...prev.rejected] : [];
  const rejectedKeys = (kind: RejectedEntry["kind"]) =>
    new Set(
      rejected
        .filter((r) => r.kind === kind)
        .map((r) => normalizeChoiceKey(r.text)),
    );
  const rejectedQuestionKeys = rejectedKeys("question");
  const rejectedSuggestionKeys = rejectedKeys("suggestion");
  let nextNumber = prev?.nextNumber ?? 1;

  const followUp = options.followUp === true;
  const initialMessages: readonly ModelMessage[] = [
    {
      role: "system",
      text: buildOrganizeSystemPrompt({
        pluginTypes,
        plugins,
        followUp,
        hasPrevious: prev !== undefined,
        hasOpenItems: openQuestions.length > 0 || openSuggestions.length > 0,
      }),
    },
    {
      role: "user",
      text: buildOrganizeUserPrompt({
        paragraphs,
        previous: prev ? { ...prev, questions: openQuestions } : undefined,
        survivingItems: [...draftItems.values()],
        survivingStart: draftStart,
        newParagraphIndices: newParagraphs.map((p) => p.index),
        removedParagraphCount,
        reorderedParagraphs,
        droppedStaleItems,
        mismatchedTableItems: [...mismatchedTableItems.entries()].map(
          ([id, reason]) => ({ id, reason }),
        ),
        unsettledItems: [...ledger.values()],
        followUp,
      }),
    },
  ];

  let finished = false;
  let resultRecord: CreateRecord | undefined;
  let failedReason: string | undefined;
  let doneRejections = 0;
  let warnedUnusedNew = false;
  let warnedCarriedQuestions = false;
  let stepCount = 0;
  let lastStepSeen = -1;
  let textOnlySkips = 0;

  const effectiveWorldId = (): string =>
    prev ? prev.world.id : (draftWorld.id ?? fallbackId);

  const orderItems = (
    itemsMap: ReadonlyMap<string, RecordedItem>,
  ): RecordedItem[] => {
    if (originalOrder.size === 0) return [...itemsMap.values()];
    const entries = [...itemsMap.entries()];
    return entries
      .map(([id, entry], i) => ({
        entry,
        rank: originalOrder.get(id) ?? originalOrder.size + i,
      }))
      .sort((a, b) => a.rank - b.rank)
      .map((x) => x.entry);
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
    const items = orderItems(itemsMap);
    const unsettled = [...ledger.values(), ...waitingSuggestions];
    return {
      ideaHash,
      paragraphHashes: currentParagraphHashes,
      ...(unsettled.length > 0 ? { unsettled } : {}),
      ...(nextAnonKey > 1 ? { nextUnsettled: nextAnonKey } : {}),
      plugins: pluginHashes,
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
    includeCarriedQuestions = false,
    ignoreMaterialRows = false,
  ): {
    readonly issues: DraftIssue[];
    readonly triggeredUnusedNew: boolean;
    readonly triggeredCarriedQuestions: boolean;
  } => {
    const issues: DraftIssue[] = [];
    const seenErr = new Set<string>();
    const pushIssue = (issue: DraftIssue) => {
      const k = `${issue.itemId ?? ""}\0${issue.message}`;
      if (seenErr.has(k)) return;
      seenErr.add(k);
      issues.push(issue);
    };
    const hasBlocking = openQuestions.some((q) => q.blocking === true);

    if (!draftWorld.name?.trim()) {
      pushIssue({
        message:
          "world.name is required; provide world: { id, name, language }",
      });
    }
    if (start === undefined && !hasBlocking) {
      pushIssue({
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
        // Blame the rule that changed, not the one that was already there.
        const [bad, kept] =
          untouchedSurviving.has(id) && !untouchedSurviving.has(firstId)
            ? [firstId, id]
            : [id, firstId];
        pushIssue({
          itemId: bad,
          message: `rule "${bad}" duplicates rule "${kept}" ("${norm}"); keep only one`,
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
        const isDanglingRef =
          p.field === "about" ||
          (p.field === "at" &&
            p.item !== undefined &&
            itemsMap.get(p.item)?.item.type === "character");
        if (p.level !== "error" && !isDanglingRef) continue;
        if (p.package && p.package !== snap.world.id) continue;
        if (ignoreMissingStart(p)) continue;
        pushProblem(p);
      }
    }

    // Items filling a plugin table must match an active type cleanly. An untouched earlier row that
    // does not is only material: it stays, and no player sees it.
    const materialRows = new Set<string>();
    for (const item of libWith.items.values()) {
      if (item.package !== snap.world.id || item.type !== "other") continue;
      if (item.definedBy !== undefined) continue;
      if (ignoreMaterialRows && untouchedSurviving.has(item.id)) {
        materialRows.add(item.id);
        continue;
      }
      const related = libWith.problems.filter(
        (p) => p.package === snap.world.id && p.item === item.id,
      );
      if (related.length > 0) {
        for (const p of related) pushProblem(p, item.id);
      } else {
        pushIssue({
          itemId: item.id,
          message:
            mismatchedTableItems.get(item.id) ??
            `item "${item.id}" has type "${item.typeName}" which does not match any active plugin type`,
        });
      }
    }

    // Secret things cannot start in `player` stock or any public playable character's stock.
    const publicPlayable = new Map<
      string,
      { readonly id: string; readonly name: string }
    >();
    for (const item of loaded.items) {
      if (item.type === "character" && !item.secret && item.playable) {
        publicPlayable.set(item.ref, { id: item.id, name: item.name });
      }
    }
    for (const item of loaded.items) {
      if (item.type !== "thing" || !item.secret) continue;
      for (const rawHolder of Object.keys(item.stock)) {
        const resolved = resolveHolder(libAlone, rawHolder, {
          from: snap.world.id,
        });
        if (!resolved.ok) continue;
        const ch = publicPlayable.get(resolved.ref);
        const holderDesc =
          resolved.ref === PLAYER
            ? '"player" stock (items held by the player are immediately public)'
            : ch
              ? `public playable character "${ch.id}" (${ch.name}) stock (picking that character immediately reveals it to the player)`
              : undefined;
        if (holderDesc) {
          pushIssue({
            itemId: item.id,
            message: `thing "${item.id}": a secret thing cannot start in ${holderDesc}; give it to a non-playable character or place, or remove secret: true`,
          });
        }
      }
    }

    // Public text must not reveal any secret item's name (event-list steps 2+ are hidden until reached).
    for (const leak of findSecretNameLeaks(loaded, pluginTypes)) {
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

    let triggeredCarriedQuestions = false;
    if (includeCarriedQuestions && removedParagraphCount > 0) {
      const remaining = openQuestions.filter((q) =>
        carriedQuestionNums.has(q.number),
      );
      if (remaining.length > 0) {
        triggeredCarriedQuestions = true;
        const list = remaining
          .map((q) => `#${q.number} ("${cleanSingleLine(q.question)}")`)
          .join(", ");
        pushIssue({
          message: `earlier paragraph(s) were edited or removed, and older open question(s) remain: ${list}; use "withdraw" for any whose reason is no longer in <idea>, or call done again to keep those that still need an answer`,
        });
      }
    }

    return {
      issues: issues.filter((i) => !i.itemId || !materialRows.has(i.itemId)),
      triggeredUnusedNew,
      triggeredCarriedQuestions,
    };
  };

  // Skip the organize model ONLY when paragraph hashes match in exact order, plugins & definitions
  // match, ledger is empty, no items/start were dropped as stale, no paragraphs are unused, and
  // validation passes (carried mismatched plugin-table rows stay in items without looping).
  const initialIssues =
    prev && draftItems.size > 0
      ? validateCurrentDraft(draftItems, draftStart, false, false, true).issues
      : undefined;
  const usedQuotes = new Set<string>([
    ...[...draftItems.values()].flatMap((e) => e.from),
    ...(draftStart?.from ?? []),
  ]);
  const hasUnused = paragraphs.some(
    (p) => !p.heading && !usedQuotes.has(p.text),
  );
  if (
    prev !== undefined &&
    sameParagraphOrder &&
    ledger.size === 0 &&
    droppedStaleItems.length === 0 &&
    (prev.start === undefined || draftStart !== undefined) &&
    !hasUnused &&
    !pluginsChanged &&
    (
      initialIssues ??
      validateCurrentDraft(draftItems, draftStart, false, false, true).issues
    ).length === 0
  ) {
    return {
      ok: true,
      record: buildRecordSnapshot(draftItems, draftStart),
    };
  }

  try {
    await runAgentLoop({
      model: options.model,
      initialMessages,
      getTools: () => [
        buildDraftTool(openQuestions.length > 0 || openSuggestions.length > 0),
      ],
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
        const callEntryErrors: string[] = [];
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
              if (!removeSet.has(trimmed)) removeSet.add(trimmed);
              else if (!removeDupes.has(trimmed)) {
                removeDupes.add(trimmed);
                callUnattributed.push(
                  `remove: duplicate item id "${trimmed}" in the same call`,
                );
              }
            });
          }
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

        const conflictedReasons = new Map<string, string>();
        for (const [id, count] of itemIdCounts) {
          if (count > 1) {
            conflictedReasons.set(
              id,
              `items: duplicate item id "${id}" in the same call; submit each id once per call`,
            );
          } else if (removeSet.has(id)) {
            conflictedReasons.set(
              id,
              `item id "${id}" appears in both "items" and "remove" in the same call`,
            );
          }
        }

        let removedCount = 0;
        for (const id of removeSet) {
          if (conflictedReasons.has(id) || removeDupes.has(id)) continue;
          clearedQuotes.delete(id);
          const clearedLedger = ledger.delete(id);
          const inDraft = !id.startsWith("!") && draftItems.delete(id);
          if (inDraft) {
            mismatchedTableItems.delete(id);
            untouchedSurviving.delete(id);
          }
          if (!inDraft && !clearedLedger) {
            // Already settled by resubmitting it; `!n` keys are never reused.
            const anon = /^!(\d+)$/.exec(id);
            if (anon && Number(anon[1]) < nextAnonKey) continue;
            const hint = hintOf(
              nearest(id, [...draftItems.keys(), ...ledger.keys()], 1),
            );
            callUnattributed.push(
              `remove: item "${id}" does not exist in draft${hint ? ` (${hint})` : ""}`,
            );
            continue;
          }
          removedCount++;
        }

        // Validate and upsert items.
        let acceptedItems = 0;
        const reportedConflictIds = new Set<string>();
        const worldId = effectiveWorldId();
        const accept = (id: string, recorded: RecordedItem) => {
          const settled = ledger.get(id);
          if (settled) clearedQuotes.set(id, settled.from);
          ledger.delete(id);
          mismatchedTableItems.delete(id);
          untouchedSurviving.delete(id);
          draftItems.set(id, recorded);
          if (survivingById.has(id)) survivingById.set(id, recorded);
          acceptedItems++;
        };
        const withoutBasis = new Map<string, RecordedItem>();
        if (Array.isArray(rawItems)) {
          rawItems.forEach((entry, i) => {
            const label = `items[${i}]`;
            if (!isRecord(entry)) {
              const key = recordLedger({
                type: "item",
                reason: `${label}: must be an object with "from" and "item"`,
                from: [],
              });
              callEntryErrors.push(formatLedgerLine(ledger.get(key)!));
              return;
            }
            const rawItemObj = isRecord(entry.item) ? entry.item : undefined;
            const entryId =
              rawItemObj && typeof rawItemObj.id === "string"
                ? rawItemObj.id.trim() || undefined
                : undefined;
            const rawType =
              rawItemObj && typeof rawItemObj.type === "string"
                ? rawItemObj.type.trim() || "unknown"
                : "unknown";
            const rawName =
              rawItemObj && typeof rawItemObj.name === "string"
                ? rawItemObj.name.trim() || undefined
                : undefined;

            if (entryId && conflictedReasons.has(entryId)) {
              const reason = conflictedReasons.get(entryId)!;
              const from = [
                ...extractValidFromQuotes(entry.from, paragraphs),
                ...(removeSet.has(entryId)
                  ? (draftItems.get(entryId)?.from ?? [])
                  : []),
              ];
              const key = recordLedger({
                id: entryId,
                type: rawType,
                name: rawName,
                reason,
                from,
              });
              if (!reportedConflictIds.has(entryId)) {
                reportedConflictIds.add(entryId);
                callEntryErrors.push(formatLedgerLine(ledger.get(key)!));
              }
              return;
            }

            const validated = validateItemEntry(
              entry,
              label,
              paragraphs,
              pluginTypes,
              worldId,
            );
            if (!validated.ok) {
              const key = recordLedger({
                id: entryId,
                type: rawType,
                name: rawName,
                reason: validated.errors.join("; "),
                from: extractValidFromQuotes(entry.from, paragraphs),
              });
              callEntryErrors.push(formatLedgerLine(ledger.get(key)!));
              return;
            }

            const prevAccepted = survivingById.get(validated.id);
            if (
              prevAccepted &&
              !sameRecordedItem(prevAccepted, validated.recorded) &&
              !pluginsChanged
            ) {
              const hasNewBasis =
                validated.recorded.from.some((q) => newParagraphTexts.has(q)) &&
                prevAccepted.from.every(
                  (q) =>
                    !newParagraphTexts.has(q) ||
                    validated.recorded.from.includes(q),
                );
              if (!hasNewBasis) {
                draftItems.set(validated.id, prevAccepted);
                withoutBasis.set(validated.id, validated.recorded);
                return;
              }
            }
            accept(validated.id, validated.recorded);
          });
        }
        if (withoutBasis.size > 0) {
          // Without a new source an accepted item may change only to mend an error it has right now.
          const { issues } = validateCurrentDraft(
            draftItems,
            draftStart,
            false,
          );
          const broken = new Set(issues.map((iss) => iss.itemId));
          for (const [id, recorded] of withoutBasis) {
            if (broken.has(id)) accept(id, recorded);
            else
              notes.push(
                `Restored last accepted item "${id}" unchanged because the resubmission had no new source basis (cite all new paragraphs already supporting it).`,
              );
          }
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
          const plural = `${kind}s` as const;
          if (!Array.isArray(rawList)) {
            callUnattributed.push(
              `"${plural}" must be a list of ${kind} objects`,
            );
            return;
          }
          const target = kind === "question" ? openQuestions : openSuggestions;
          rawList.forEach((entry, i) => {
            const label = `${plural}[${i}]`;
            const nameField = kind === "question" ? "question" : "title";
            const rawName =
              isRecord(entry) && typeof entry[nameField] === "string"
                ? cleanSingleLine(entry[nameField]) || undefined
                : undefined;
            // Resubmitting under the same name replaces the rejected entry.
            const earlier = [...ledger.values()].find(
              (u) => u.list === plural && u.name && u.name === rawName,
            );
            const reject = (reason: string) => {
              const key = recordLedger({
                id: earlier?.key,
                list: plural,
                type: kind,
                name: rawName,
                reason,
                from: [],
              });
              callEntryErrors.push(formatLedgerLine(ledger.get(key)!));
            };
            const parsed = parseDraftPromptEntry(entry, label, kind);
            if (!parsed.ok) return reject(parsed.errors.join("; "));
            const known =
              seenKeys.has(parsed.key) ||
              (parsed.question &&
                isAnswered(options.idea, parsed.question.question));
            if (!known && target.length >= max) {
              return reject(
                `${label}: at most ${max} open ${plural} are allowed`,
              );
            }
            if (earlier) ledger.delete(earlier.key);
            if (known) return;
            seenKeys.add(parsed.key);
            if (parsed.question) {
              openQuestions.push({ number: nextNumber++, ...parsed.question });
            } else if (parsed.suggestion) {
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

        const allCallErrors = [...callUnattributed, ...callEntryErrors];

        if (raw.done === true) {
          const check = validateCurrentDraft(
            draftItems,
            draftStart,
            !warnedUnusedNew,
            !warnedCarriedQuestions,
          );
          if (check.triggeredUnusedNew) warnedUnusedNew = true;
          if (check.triggeredCarriedQuestions) warnedCarriedQuestions = true;

          const unresolvedErrors = [...ledger.values()].map(formatLedgerLine);
          const allDoneErrors = [
            ...callUnattributed,
            ...unresolvedErrors,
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
              ...notes.map((n) => `Note: ${n}`),
              "Fix these issues and call draft again with done: true.",
            ].join("\n");
          }

          // 4th done: fail on unattributed call errors; otherwise move broken new or edited items to
          // `unsettled`. An error left on an untouched item means this run conflicts with it: fail
          // and keep the previous package rather than drop the item or write something broken.
          if (callUnattributed.length > 0) {
            failedReason = `Could not finish after ${MAX_DONE_REJECTIONS} retries: ${callUnattributed.join("; ")}`;
            finished = true;
            return `Failed: ${failedReason}`;
          }

          const trimmedItems = new Map(draftItems);
          for (let round = 0; round <= 4; round++) {
            const recheck = validateCurrentDraft(
              trimmedItems,
              draftStart,
              false,
              false,
              true,
            );
            if (recheck.issues.length === 0) {
              resultRecord = buildRecordSnapshot(trimmedItems, draftStart);
              finished = true;
              return `Accepted with ${ledger.size} unsettled entry(s).`;
            }
            const badIds = new Map<string, string[]>();
            for (const iss of recheck.issues) {
              if (
                !iss.itemId ||
                !trimmedItems.has(iss.itemId) ||
                untouchedSurviving.has(iss.itemId)
              ) {
                continue;
              }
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
              mismatchedTableItems.delete(badId);
              recordLedger({
                id: badId,
                type:
                  typeof entry.item.type === "string"
                    ? entry.item.type
                    : "unknown",
                name:
                  typeof entry.item.name === "string"
                    ? entry.item.name
                    : undefined,
                reason: reasons.join("; "),
                from: entry.from,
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
    return { ok: true, record: resultRecord };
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

function inspectPlugins(
  plugins: readonly LoadedPackage[],
  record: CreateRecord | undefined,
):
  | {
      readonly ok: true;
      readonly pluginTypes: readonly TypeItem[];
      readonly pluginHashes: Readonly<Record<string, string>>;
    }
  | { readonly ok: false; readonly error: string } {
  if (plugins.length === 0) {
    return { ok: true, pluginTypes: [], pluginHashes: {} };
  }
  const fail = (error: string) => ({ ok: false as const, error });
  for (const pkg of plugins) {
    const err = pkg.problems.find((p) => p.level === "error");
    if (!pkg.info)
      return fail(
        `Plugin package failed to load: ${err?.message ?? "invalid package.yaml"}`,
      );
    if (pkg.info.kind !== "plugin")
      return fail(`--with package "${pkg.info.id}" is a world, not a plugin`);
    if (err)
      return fail(`Plugin "${pkg.info.id}" has load error: ${err.message}`);
  }
  // An extension may need the world as it was last organized.
  const world = record ? [loadPackage(derivePackageFiles(record).files)] : [];
  const lib = buildLibrary([...world, ...plugins], { code: "unchecked" });
  const activeIds = new Set(lib.packages.map((p) => p.id));
  const inactive = plugins.find((p) => !activeIds.has(p.info!.id))?.info!.id;
  if (inactive !== undefined) {
    const why = lib.problems.find(
      (p) => p.package === inactive && p.level === "error",
    );
    return fail(`Plugin "${inactive}" is inactive: ${why?.message}`);
  }
  return {
    ok: true,
    pluginTypes: [...lib.items.values()]
      .filter((i): i is TypeItem => i.type === "type")
      .sort((a, b) => (a.ref < b.ref ? -1 : 1)),
    pluginHashes: computePluginHashes(plugins),
  };
}

function extractValidFromQuotes(
  rawFrom: Json | undefined,
  paragraphs: readonly IdeaParagraph[],
): string[] {
  const list =
    parsePositiveInt(rawFrom) !== undefined
      ? [rawFrom]
      : Array.isArray(rawFrom)
        ? rawFrom
        : [];
  const quotes: string[] = [];
  for (const entry of list) {
    const n = parsePositiveInt(entry);
    if (n !== undefined && n <= paragraphs.length) {
      quotes.push(paragraphs[n - 1]!.text);
    }
  }
  return quotes;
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
  const checked = validateDraftItem(entry.item, label, worldId, pluginTypes);
  if (!checked.ok) errors.push(...checked.errors);
  return errors.length > 0 || !from.ok || !checked.ok
    ? { ok: false, errors }
    : {
        ok: true,
        id: checked.id,
        recorded: { from: from.quotes, item: checked.item },
      };
}

function parseDraftPromptEntry(
  raw: Json | undefined,
  label: string,
  kind: "question" | "suggestion",
):
  | {
      readonly ok: true;
      readonly key: string;
      readonly question?: Omit<OpenQuestion, "number">;
      readonly suggestion?: Omit<OpenSuggestion, "number">;
    }
  | { readonly ok: false; readonly errors: readonly string[] } {
  const reqFields =
    kind === "question"
      ? (["question", "why", "suggest"] as const)
      : (["title", "text", "why"] as const);
  if (!isRecord(raw)) {
    return {
      ok: false,
      errors: [`${label}: must be an object with ${reqFields.join(", ")}`],
    };
  }
  const errors: string[] = [];
  checkKeys(
    raw,
    kind === "question" ? [...reqFields, "blocking"] : reqFields,
    label,
    errors,
  );
  const v: Record<string, string> = {};
  for (const f of reqFields) {
    const text = reqText(raw, f, label, errors);
    if (text) v[f] = text;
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
      key: normalizeChoiceKey(v.question!),
      question: {
        question: v.question!,
        why: v.why!,
        suggest: v.suggest!,
        ...(raw.blocking === true ? { blocking: true } : {}),
      },
    };
  }
  return {
    ok: true,
    key: normalizeChoiceKey(v.text!),
    suggestion: { title: v.title!, text: v.text!, why: v.why! },
  };
}
