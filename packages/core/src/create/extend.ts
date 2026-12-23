/**
 * Extension mode of the shared authoring agent: turns one player sentence
 * during play into validated new items and translated rules/effects for the
 * reserved `mine` package, reusing the shared `draft` validator and rule
 * translator.
 */
import { createCallBudget, runAgentLoop } from "../agents/index.js";
import {
  assembleLibrary,
  normalizeSentence,
  resolveHolder,
} from "../items/index.js";
import { hintOf, nearest } from "../items/near.js";
import {
  buildMineFiles,
  loadMineFromAdditions,
  minePackageName,
  normalizeOwnItemRefs,
  normalizeOwnLockRefs,
} from "../mine.js";
import {
  mergeRuleLockInternal,
  openRuleLock,
  translateRulesInternal,
  type PlainLanguage,
} from "../rules/index.js";
import { errorMessage, type GameState } from "../state/index.js";
import {
  MINE,
  PLAYER,
  type Addition,
  type Json,
  type Library,
  type LoadedPackage,
  type LockEffectEntry,
  type LockRuleEntry,
  type Model,
  type ModelMessage,
  type Problem,
  type RuleLock,
  type TypeItem,
} from "../types.js";
import { isRecord, toJson } from "../values.js";
import { cleanSingleLine, say } from "./choices.js";
import {
  buildExtendDraftTool,
  buildExtendSystemPrompt,
  buildExtendUserPrompt,
} from "./prompt.js";
import {
  checkKeys,
  serializePackageItem,
  validateDraftItem,
} from "./record.js";
import { findSecretNameLeaks } from "./secret-leak.js";

const MAX_EXTEND_STEPS = 12;
const MAX_DONE_REJECTIONS = 6;
const EXTEND_DRAFT_KEYS = ["items", "remove", "cannot", "done"] as const;

export interface ExtendGameOptions {
  readonly note: string;
  readonly worldId: string;
  readonly worldName: string;
  readonly language: string;
  readonly lang: PlainLanguage;
  /** Active library built WITHOUT `brought` and WITHOUT `session`. */
  readonly activeLibrary: Library;
  /** Full in-play library used strictly to resolve true locations/holdings/steps before filtering. */
  readonly fullLibrary: Library;
  readonly state: GameState;
  /** Active non-`mine` packages (world + active plugins). */
  readonly otherActivePackages: readonly LoadedPackage[];
  readonly existingMine: readonly Addition[];
  readonly usedMineIds: ReadonlySet<string>;
  readonly model: Model;
  readonly signal?: AbortSignal;
}

export type ExtendGameResult =
  | {
      readonly ok: true;
      readonly items: readonly Readonly<Record<string, Json>>[];
      readonly lock: RuleLock;
    }
  | {
      readonly ok: false;
      readonly kind: "cannot" | "error";
      readonly message: string;
    };

/**
 * Validates that `[...existingMine, candidate]` assembles cleanly without
 * `brought`, every existing and new rule/effect stays active, and no duplicate
 * rule sentences exist. Shared by both draft completion and commit-time re-check.
 */
export function validateCombinedMine(opts: {
  readonly existingMine: readonly Addition[];
  readonly candidateItems: readonly Readonly<Record<string, Json>>[];
  readonly candidateLock: RuleLock;
  readonly usedMineIds: ReadonlySet<string>;
  readonly otherActivePackages: readonly LoadedPackage[];
  readonly worldId: string;
  readonly language?: string;
  readonly lang: PlainLanguage;
  readonly pluginTypes: readonly TypeItem[];
  /** True before translation: skips checking that new rules/effects are translated yet. */
  readonly beforeTranslation?: boolean;
}):
  | { readonly ok: true }
  | { readonly ok: false; readonly issues: readonly string[] } {
  const {
    existingMine,
    candidateItems,
    candidateLock,
    usedMineIds,
    pluginTypes,
  } = opts;
  const issues: string[] = [];
  const seen = new Set<string>();
  const push = (msg: string) => {
    if (!seen.has(msg)) {
      seen.add(msg);
      issues.push(msg);
    }
  };

  if (candidateItems.length === 0) {
    return { ok: false, issues: ["no items were added"] };
  }

  // Check ID uniqueness against `usedMineIds` and within `candidateItems`.
  const candidateIds = new Set<string>();
  const existingRuleSentences = new Set<string>();
  for (const add of existingMine) {
    for (const raw of add.items) {
      if (raw.type === "rule" && typeof raw.text === "string") {
        existingRuleSentences.add(normalizeSentence(raw.text));
      }
    }
  }

  const candidateRuleSentences = new Set<string>();
  for (const raw of candidateItems) {
    if (raw.type === "rule") {
      const norm =
        typeof raw.text === "string" ? normalizeSentence(raw.text) : "";
      if (!norm) {
        push("rule sentence cannot be empty");
      } else if (existingRuleSentences.has(norm)) {
        push(`rule "${norm}" duplicates an existing rule in this game`);
      } else if (candidateRuleSentences.has(norm)) {
        push(`duplicate rule sentence "${norm}" in this addition`);
      } else {
        candidateRuleSentences.add(norm);
      }
      continue;
    }
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    if (!id) {
      push('every non-rule item needs a valid "id"');
      continue;
    }
    if (usedMineIds.has(id)) {
      push(
        `item "${id}" cannot be added: id "${id}" was already used in this game; choose a fresh id`,
      );
    }
    if (candidateIds.has(id)) {
      push(`duplicate item id "${id}" in this addition`);
    }
    candidateIds.add(id);
  }
  for (const r of candidateLock.rules) {
    for (const it of r.items ?? []) {
      const id = typeof it.id === "string" ? it.id.trim() : "";
      if (id && (usedMineIds.has(id) || candidateIds.has(id))) {
        push(`translated rule item id "${id}" collides with an existing id`);
      }
    }
  }
  if (issues.length > 0) return { ok: false, issues };

  const candidateAddition: Addition = {
    n: 0,
    note: "",
    items: candidateItems,
    lock: candidateLock,
  };
  const combined = [...existingMine, candidateAddition];
  const minePkg = loadMineFromAdditions(combined, {
    worldId: opts.worldId,
    language: opts.language,
    lang: opts.lang,
    pluginTypes,
  });
  if (!minePkg?.info) {
    const first = minePkg?.problems.find((p) => p.level === "error");
    return {
      ok: false,
      issues: [first?.message ?? "could not load combined extension package"],
    };
  }

  // Assemble WITHOUT `brought` so removed items can never be referenced.
  const assembled = assembleLibrary([minePkg, ...opts.otherActivePackages], {
    code: "unchecked",
  });
  const lib = assembled.library;

  const pushProblem = (p: Problem) => {
    const target = [p.item, p.field].filter(Boolean).join(".");
    const hint = p.hint ? ` (${p.hint})` : "";
    push(`${target ? `${target}: ` : ""}${p.message}${hint}`);
  };

  for (const p of lib.problems) {
    if (p.package !== MINE) continue;
    const isDanglingRef =
      (p.field === "at" || p.field === "about") &&
      p.item !== undefined &&
      candidateIds.has(p.item);
    if (p.level !== "error" && !isDanglingRef) continue;
    pushProblem(p);
  }

  // Every new non-kernel item must match an active plugin type cleanly.
  for (const item of lib.items.values()) {
    if (
      item.package !== MINE ||
      item.type !== "other" ||
      !candidateIds.has(item.id)
    ) {
      continue;
    }
    if (item.definedBy !== undefined) continue;
    const related = lib.problems.filter(
      (p) => p.package === MINE && p.item === item.id,
    );
    if (related.length > 0) {
      for (const p of related) pushProblem(p);
    } else {
      push(
        `item "${item.id}" has type "${item.typeName}" which does not match any active plugin type`,
      );
    }
  }

  // Secret things authored in `mine` cannot start in `player` or public playable character stock.
  const publicPlayable = new Map<string, string>();
  for (const item of lib.items.values()) {
    if (item.type === "character" && !item.secret && item.playable) {
      publicPlayable.set(item.ref, item.name);
    }
  }
  for (const item of minePkg.items) {
    if (
      item.type !== "thing" ||
      !item.secret ||
      !candidateIds.has(item.id) ||
      !lib.items.has(item.ref)
    )
      continue;
    for (const rawHolder of Object.keys(item.stock)) {
      const resolved = resolveHolder(lib, rawHolder, { from: MINE });
      if (!resolved.ok) continue;
      if (resolved.ref === PLAYER || publicPlayable.has(resolved.ref)) {
        push(
          `thing "${item.id}": a secret thing cannot start in ${resolved.ref === PLAYER ? '"player"' : `playable character "${resolved.ref}"`} stock`,
        );
      }
    }
  }

  // Only check `mine`'s own secret names against `mine`'s own public items (never world secrets).
  for (const leak of findSecretNameLeaks(minePkg, pluginTypes)) {
    if (leak.itemId) {
      push(
        `item "${leak.itemId}" field "${leak.field}" mentions your own secret item "${leak.secretName}"`,
      );
    } else if (leak.sentence) {
      push(
        `public rule mentions your own secret item "${leak.secretName}"; mark the rule secret: true or remove it`,
      );
    }
  }

  // Verify existing rules/effects (and after translation, new ones too) are all active.
  for (const rule of minePkg.rules) {
    const isNew = candidateRuleSentences.has(normalizeSentence(rule.sentence));
    if (isNew && opts.beforeTranslation) continue;
    if (rule.status !== "confirmed") {
      push(
        `rule "${rule.sentence}" is ${rule.status}${rule.missing ? `: ${rule.missing}` : ""}`,
      );
      continue;
    }
    const hasTrigger = rule.items.some((it) => {
      if (it.type !== "trigger") return false;
      if (it.replaces !== undefined) {
        const cands = assembled.replacements.get(it.replaces);
        return Boolean(cands?.some((c) => c.sourceRef === it.ref));
      }
      return lib.triggers.get(it.ref)?.package === MINE;
    });
    if (!hasTrigger) {
      push(`rule "${rule.sentence}" did not produce an active trigger`);
    }
  }

  for (const item of lib.items.values()) {
    if (item.package !== MINE || item.type !== "other" || !item.definedBy)
      continue;
    const isNew = candidateIds.has(item.id);
    if (isNew && opts.beforeTranslation) continue;
    const typeItem = lib.items.get(item.definedBy);
    if (typeItem?.type !== "type") continue;
    for (const [field, spec] of Object.entries(typeItem.fields)) {
      if (spec.means !== "effect") continue;
      const rawVal = Object.hasOwn(item.data, field)
        ? item.data[field]
        : undefined;
      if (typeof rawVal !== "string" || !rawVal.trim()) continue;
      if (!item.effects?.[field]) {
        push(
          `effect "${field}" of item "${item.id}" is not active in the combined extension`,
        );
      }
    }
  }

  return issues.length === 0 ? { ok: true } : { ok: false, issues };
}

/** Runs the authoring agent in extension mode and translates any new rules and effects. */
export async function extendGame(
  options: ExtendGameOptions,
): Promise<ExtendGameResult> {
  const signal = options.signal ?? new AbortController().signal;
  const note = options.note.trim();
  if (!note) {
    return {
      ok: false,
      kind: "cannot",
      message: say(
        options.lang,
        "请说明想要添加什么。",
        "Describe what you want to add.",
      ),
    };
  }

  const activePlugins = options.otherActivePackages.filter(
    (p) => p.info?.kind === "plugin",
  );
  const pluginTypes = [...options.activeLibrary.items.values()]
    .filter((i): i is TypeItem => i.type === "type")
    .sort((a, b) => (a.ref < b.ref ? -1 : 1));

  const existingRuleSentences = new Set<string>();
  for (const add of options.existingMine) {
    for (const raw of add.items) {
      if (raw.type === "rule" && typeof raw.text === "string") {
        existingRuleSentences.add(normalizeSentence(raw.text));
      }
    }
  }

  const initialMessages: readonly ModelMessage[] = [
    {
      role: "system",
      text: buildExtendSystemPrompt({
        worldId: options.worldId,
        language: options.language,
        pluginTypes,
        plugins: activePlugins,
      }),
    },
    {
      role: "user",
      text: buildExtendUserPrompt({
        note,
        worldId: options.worldId,
        worldName: options.worldName,
        language: options.language,
        activeLibrary: options.activeLibrary,
        fullLibrary: options.fullLibrary,
        state: options.state,
        existingMine: options.existingMine,
      }),
    },
  ];

  const draftItems = new Map<string, Readonly<Record<string, Json>>>();
  let finished = false;
  let cannotReason: string | undefined;
  let failedReason: string | undefined;
  let doneRejections = 0;
  let stepCount = 0;
  let lastStepSeen = -1;
  let textOnlySkips = 0;

  try {
    await runAgentLoop({
      model: options.model,
      initialMessages,
      getTools: () => [buildExtendDraftTool()],
      getToolChoice: () => ({ tool: "draft" }),
      maxSteps: MAX_EXTEND_STEPS + 1,
      budget: createCallBudget(MAX_EXTEND_STEPS * 4),
      signal,
      dedupeCalls: false,
      stopAfterCall: () => finished,
      shouldStop: () => finished || stepCount >= MAX_EXTEND_STEPS,
      onSkippedTool: (text) => {
        stepCount++;
        textOnlySkips++;
        const trimmed = text.trim();
        if (textOnlySkips >= 2 || stepCount >= MAX_EXTEND_STEPS) {
          if (trimmed && draftItems.size === 0) {
            cannotReason = trimmed;
          } else {
            failedReason =
              "Model replied with text instead of calling the draft tool.";
          }
          return undefined;
        }
        return 'Call the draft tool to submit new items (with done: true when finished), or pass "cannot" if the request cannot be added.';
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
        checkKeys(raw, EXTEND_DRAFT_KEYS, "draft", callErrors);

        if (raw.cannot !== undefined) {
          if (typeof raw.cannot !== "string" || !raw.cannot.trim()) {
            callErrors.push('"cannot" must be a non-empty explanation');
          } else {
            const hasIncomingItems =
              Array.isArray(raw.items) && raw.items.length > 0;
            if (hasIncomingItems || draftItems.size > 0) {
              callErrors.push(
                'do not pass "cannot" together with items; either remove items or omit "cannot"',
              );
            } else if (callErrors.length === 0) {
              cannotReason = cleanSingleLine(raw.cannot);
              finished = true;
              return "Recorded refusal.";
            }
          }
        }

        const removeSet = new Set<string>();
        const removeDupes = new Set<string>();
        if (raw.remove !== undefined) {
          if (!Array.isArray(raw.remove)) {
            callErrors.push('"remove" must be a list of item id strings');
          } else {
            raw.remove.forEach((id, i) => {
              if (typeof id !== "string" || !id.trim()) {
                callErrors.push(`remove[${i}] must be a non-empty item id`);
                return;
              }
              const trimmed = id.trim();
              if (!removeSet.has(trimmed)) removeSet.add(trimmed);
              else if (!removeDupes.has(trimmed)) {
                removeDupes.add(trimmed);
                callErrors.push(
                  `remove: duplicate item id "${trimmed}" in the same call`,
                );
              }
            });
          }
        }

        const rawItems = raw.items;
        const itemIdCounts = new Map<string, number>();
        if (rawItems !== undefined && !Array.isArray(rawItems)) {
          callErrors.push('"items" must be a list of { item } objects');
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
            callErrors.push(
              `items: duplicate item id "${id}" in the same call; submit each id once per call`,
            );
          } else if (removeSet.has(id)) {
            conflictedIds.add(id);
            callErrors.push(
              `item id "${id}" appears in both "items" and "remove" in the same call`,
            );
          }
        }

        let removedCount = 0;
        for (const id of removeSet) {
          if (conflictedIds.has(id) || removeDupes.has(id)) continue;
          if (!draftItems.delete(id)) {
            const hint = hintOf(nearest(id, [...draftItems.keys()], 1));
            callErrors.push(
              `remove: item "${id}" does not exist in this draft${hint ? ` (${hint})` : ""} (you cannot remove items from earlier additions)`,
            );
            continue;
          }
          removedCount++;
        }

        let acceptedCount = 0;
        if (Array.isArray(rawItems)) {
          rawItems.forEach((entry, i) => {
            const label = `items[${i}]`;
            if (!isRecord(entry)) {
              callErrors.push(`${label}: must be an object with "item"`);
              return;
            }
            const entryErrors: string[] = [];
            checkKeys(
              entry,
              ["item"],
              label,
              entryErrors,
              "wrap item fields inside { item: { ... } }",
            );
            if (!isRecord(entry.item)) {
              entryErrors.push(
                `${label}.item must be an object with "type" and "id"`,
              );
              callErrors.push(...entryErrors);
              return;
            }
            const rawId =
              typeof entry.item.id === "string" ? entry.item.id.trim() : "";
            if (rawId && conflictedIds.has(rawId)) return;

            const normRefs = normalizeOwnItemRefs(entry.item, MINE);
            if (!normRefs.ok) {
              entryErrors.push(`${label}: ${normRefs.error}`);
              callErrors.push(...entryErrors);
              return;
            }
            const checked = validateDraftItem(
              normRefs.item,
              label,
              MINE,
              pluginTypes,
              { pkgKind: "plugin" },
            );
            if (!checked.ok) {
              entryErrors.push(...checked.errors);
              callErrors.push(...entryErrors);
              return;
            }
            if (options.usedMineIds.has(checked.id)) {
              entryErrors.push(
                `item "${checked.id}" cannot be added: id "${checked.id}" was already used in this game (only new items with fresh ids are allowed)`,
              );
              callErrors.push(...entryErrors);
              return;
            }
            if (checked.item.type === "rule") {
              const norm = normalizeSentence(String(checked.item.text ?? ""));
              if (existingRuleSentences.has(norm)) {
                entryErrors.push(
                  `rule "${checked.id}": sentence duplicates an existing rule in this game`,
                );
                callErrors.push(...entryErrors);
                return;
              }
            }
            if (entryErrors.length > 0) {
              callErrors.push(...entryErrors);
              return;
            }
            draftItems.set(checked.id, checked.item);
            acceptedCount++;
          });
        }

        if (raw.done !== undefined && typeof raw.done !== "boolean") {
          callErrors.push('"done" must be true or false');
        }

        if (raw.done === true) {
          const serialized = [...draftItems.values()].map(serializePackageItem);
          const validation =
            serialized.length === 0
              ? {
                  ok: false as const,
                  issues: [
                    'no items in draft; submit new items or pass "cannot" explaining why this cannot be added',
                  ],
                }
              : validateCombinedMine({
                  existingMine: options.existingMine,
                  candidateItems: serialized,
                  candidateLock: { rules: [], effects: [] },
                  usedMineIds: options.usedMineIds,
                  otherActivePackages: options.otherActivePackages,
                  worldId: options.worldId,
                  language: options.language,
                  lang: options.lang,
                  pluginTypes,
                  beforeTranslation: true,
                });

          const allDoneErrors = [
            ...callErrors,
            ...(validation.ok ? [] : validation.issues),
          ];
          if (allDoneErrors.length === 0) {
            finished = true;
            return "Accepted. Draft validated cleanly.";
          }

          doneRejections++;
          if (doneRejections <= MAX_DONE_REJECTIONS) {
            return [
              `Done rejected (${doneRejections}/${MAX_DONE_REJECTIONS}):`,
              ...allDoneErrors.map((e) => `- ${e}`),
              'Fix these issues and call draft again with done: true (or drop items and pass "cannot").',
            ].join("\n");
          }
          failedReason = `Could not produce a valid addition after ${MAX_DONE_REJECTIONS} retries: ${allDoneErrors.join("; ")}`;
          finished = true;
          return `Failed: ${failedReason}`;
        }

        const summary = [
          acceptedCount > 0 ? `accepted ${acceptedCount} item(s)` : "",
          removedCount > 0 ? `removed ${removedCount} item(s)` : "",
          `total items in draft: ${draftItems.size}`,
        ]
          .filter(Boolean)
          .join(", ");
        return callErrors.length > 0
          ? [
              `Draft updated (${summary}), with errors:`,
              ...callErrors.map((e) => `- ${e}`),
            ].join("\n")
          : `Recorded (${summary}).`;
      },
    });
  } catch (err) {
    if (signal.aborted) throw err;
    return {
      ok: false,
      kind: "error",
      message: errorMessage(err) || "Model request failed while drafting.",
    };
  }

  if (cannotReason !== undefined) {
    return { ok: false, kind: "cannot", message: cannotReason };
  }
  if (!finished || failedReason !== undefined || draftItems.size === 0) {
    return {
      ok: false,
      kind: "error",
      message:
        failedReason ??
        say(
          options.lang,
          "没能生成有效的添加内容，请换个说法再试。",
          "Could not draft a valid addition; please try rephrasing.",
        ),
    };
  }

  const finalItems = [...draftItems.values()].map(serializePackageItem);
  const newItemIds = new Set(
    finalItems
      .filter((it) => it.type !== "rule" && typeof it.id === "string")
      .map((it) => String(it.id)),
  );
  const newRuleSentences = new Set(
    finalItems
      .filter((it) => it.type === "rule" && typeof it.text === "string")
      .map((it) => normalizeSentence(String(it.text))),
  );

  // Check whether any new rules or effect fields need translation.
  const preFiles = buildMineFiles({
    id: MINE,
    name: minePackageName(options.lang),
    worldId: options.worldId,
    language: options.language,
    additions: [
      ...options.existingMine,
      { n: 0, note, items: finalItems, lock: { rules: [], effects: [] } },
    ],
    pluginTypes,
  });
  const preLock = openRuleLock(preFiles, options.otherActivePackages, {
    allowMine: true,
  });
  if (!preLock.ok) {
    return { ok: false, kind: "error", message: preLock.error };
  }

  const isNewSentence = (s: (typeof preLock.sentences)[number]): boolean =>
    s.kind === "rule"
      ? newRuleSentences.has(normalizeSentence(s.sentence))
      : newItemIds.has(s.effect.itemId);
  const newSentences = preLock.sentences.filter(isNewSentence);
  // Existing rules/effects must still validate cleanly before we add on top of them.
  for (const s of preLock.sentences) {
    if (newSentences.includes(s)) continue;
    const existing = preLock.entryOf(s);
    const errs =
      existing &&
      ((existing.kind === "rule" && existing.entry.items) ||
        (existing.kind === "effect" && existing.entry.effect))
        ? preLock.check(
            s,
            existing.kind === "rule"
              ? { kind: "rule", items: existing.entry.items }
              : { kind: "effect", effect: existing.entry.effect },
            { redactForeign: true },
          )
        : ["existing rule/effect is missing a valid translation"];
    if (errs.length > 0) {
      return {
        ok: false,
        kind: "error",
        message: say(
          options.lang,
          `已有规则或效果校验失败：${errs.join("；")}`,
          `Existing rule or effect failed validation: ${errs.join("; ")}`,
        ),
      };
    }
  }

  let newLock: RuleLock = { rules: [], effects: [] };
  if (newSentences.length > 0) {
    const trRes = await translateRulesInternal(
      {
        files: preFiles,
        withPackages: options.otherActivePackages,
        model: options.model,
        signal,
      },
      true,
    );
    if (trRes.errors.length > 0) {
      return {
        ok: false,
        kind: "error",
        message: trRes.errors.join("; "),
      };
    }
    const merged = mergeRuleLockInternal(
      {
        files: preFiles,
        withPackages: options.otherActivePackages,
        translations: trRes.translations,
      },
      { allowMine: true, extraTakenNames: options.usedMineIds },
    );
    if (!merged.ok) {
      return { ok: false, kind: "error", message: merged.error };
    }

    const postFiles = new Map(preFiles);
    postFiles.set("covel.lock.yaml", merged.lockYaml);
    const postLock = openRuleLock(postFiles, options.otherActivePackages, {
      allowMine: true,
    });
    if (!postLock.ok) {
      return { ok: false, kind: "error", message: postLock.error };
    }

    const rulesOut: LockRuleEntry[] = [];
    const effectsOut: LockEffectEntry[] = [];
    const missingReasons: string[] = [];

    for (const s of postLock.sentences) {
      if (!isNewSentence(s)) continue;
      const entry = postLock.entryOf(s);
      if (!entry) {
        missingReasons.push(
          say(
            options.lang,
            `「${s.sentence}」没能译出来`,
            `"${s.sentence}" could not be translated`,
          ),
        );
        continue;
      }
      if (entry.kind === "rule") {
        if (entry.entry.missing || !entry.entry.items?.length) {
          missingReasons.push(
            entry.entry.missing ??
              say(
                options.lang,
                `「${s.sentence}」没能译出来`,
                `"${s.sentence}" could not be translated`,
              ),
          );
        } else {
          rulesOut.push({ ...entry.entry, confirmed: true });
        }
      } else {
        if (entry.entry.missing || !entry.entry.effect) {
          missingReasons.push(
            entry.entry.missing ??
              say(
                options.lang,
                `「${s.sentence}」没能译出来`,
                `"${s.sentence}" could not be translated`,
              ),
          );
        } else {
          effectsOut.push({ ...entry.entry, confirmed: true });
        }
      }
    }

    if (missingReasons.length > 0) {
      return {
        ok: false,
        kind: "cannot",
        message: missingReasons.join(say(options.lang, "；", "; ")),
      };
    }

    newLock = normalizeOwnLockRefs(
      { rules: rulesOut, effects: effectsOut },
      MINE,
    );
  }

  // Final check of the combined extension without `brought`.
  const finalCheck = validateCombinedMine({
    existingMine: options.existingMine,
    candidateItems: finalItems,
    candidateLock: newLock,
    usedMineIds: options.usedMineIds,
    otherActivePackages: options.otherActivePackages,
    worldId: options.worldId,
    language: options.language,
    lang: options.lang,
    pluginTypes,
  });
  if (!finalCheck.ok) {
    return {
      ok: false,
      kind: "error",
      message: finalCheck.issues.join("; "),
    };
  }

  return { ok: true, items: finalItems, lock: newLock };
}
