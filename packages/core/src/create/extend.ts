/**
 * Extension mode of the shared authoring agent: turns one player sentence
 * during play into validated new items and translated rules/effects for the
 * reserved `mine` package, reusing the shared `draft` validator and rule
 * translator.
 */
import { createCallBudget, runAgentLoop } from "../agents/index.js";
import {
  assembleLibrary,
  LOCK_FILE,
  normalizeSentence,
  readRawRuleLock,
  resolveHolder,
  type AssembledLibrary,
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
  type Model,
  type ModelMessage,
  type Problem,
  type RuleLock,
  type TypeItem,
} from "../types.js";
import { isRecord } from "../values.js";
import { cleanSingleLine, say } from "./choices.js";
import { createDraftStepTracker, parseDraftCall } from "./draft-call.js";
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
 * `brought`, every existing and new rule/effect stays active, all candidate
 * items obey mid-game draft type limits, and no duplicate rule sentences exist.
 * Returns the loaded `mine` package and assembled library on success so callers
 * do not rebuild them.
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
  | {
      readonly ok: true;
      readonly minePkg: LoadedPackage;
      readonly assembled: AssembledLibrary;
    }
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

  if (!Array.isArray(candidateItems) || candidateItems.length === 0) {
    return { ok: false, issues: ["no items were added"] };
  }
  if (
    !isRecord(candidateLock) ||
    !Array.isArray(candidateLock.rules) ||
    !Array.isArray(candidateLock.effects)
  ) {
    return { ok: false, issues: ["invalid rule lock"] };
  }

  // Check draft types, ID uniqueness against `usedMineIds`, and duplicate rules.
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
  candidateItems.forEach((raw, idx) => {
    const label = `items[${idx}]`;
    if (!isRecord(raw)) {
      push(`${label}: must be an object`);
      return;
    }
    if (raw.type === "rule") {
      // Serialized rules drop their temporary draft `id`; validate with a placeholder ID.
      const checkedRule = validateDraftItem(
        {
          ...raw,
          id:
            typeof raw.id === "string" && raw.id.trim()
              ? raw.id
              : `rule-${idx + 1}`,
        },
        label,
        MINE,
        pluginTypes,
        { pkgKind: "plugin" },
      );
      if (!checkedRule.ok) {
        for (const err of checkedRule.errors) push(err);
        return;
      }
      const norm = normalizeSentence(String(checkedRule.item.text ?? ""));
      if (existingRuleSentences.has(norm)) {
        push(`rule "${norm}" duplicates an existing rule in this game`);
      } else if (candidateRuleSentences.has(norm)) {
        push(`duplicate rule sentence "${norm}" in this addition`);
      } else {
        candidateRuleSentences.add(norm);
      }
      return;
    }
    const checked = validateDraftItem(raw, label, MINE, pluginTypes, {
      pkgKind: "plugin",
    });
    if (!checked.ok) {
      for (const err of checked.errors) push(err);
      return;
    }
    if (usedMineIds.has(checked.id)) {
      push(
        `item "${checked.id}" cannot be added: id "${checked.id}" was already used in this game; choose a fresh id`,
      );
    }
    if (candidateIds.has(checked.id)) {
      push(`duplicate item id "${checked.id}" in this addition`);
    }
    candidateIds.add(checked.id);
  });
  for (const r of candidateLock.rules) {
    for (const it of r.items ?? []) {
      if (!isRecord(it)) {
        push("invalid translated rule item");
        continue;
      }
      if (it.each !== undefined) {
        push('translated rule trigger cannot use "each"');
      }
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

  // Every trigger must still be active. What a rule may do on its own was
  // checked when it was translated; only its targets can go away later.
  for (const rule of minePkg.rules) {
    const isNew = candidateRuleSentences.has(normalizeSentence(rule.sentence));
    if (isNew && opts.beforeTranslation) continue;
    if (rule.status !== "confirmed") {
      push(
        `rule "${rule.sentence}" is ${rule.status}${rule.missing ? `: ${rule.missing}` : ""}`,
      );
      continue;
    }
    for (const it of rule.items) {
      if (it.type !== "trigger") continue;
      const active =
        it.replaces !== undefined
          ? assembled.replacements
              .get(it.replaces)
              ?.some((c) => c.sourceRef === it.ref)
          : lib.triggers.get(it.ref)?.package === MINE;
      if (!active) {
        push(
          it.replaces !== undefined
            ? `${it.id}.replaces: target is not available`
            : `rule "${rule.sentence}" trigger "${it.id}" is not active`,
        );
      }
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

  return issues.length === 0
    ? { ok: true, minePkg, assembled }
    : { ok: false, issues };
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
  const steps = createDraftStepTracker({
    maxSteps: MAX_EXTEND_STEPS,
    reminder:
      'Call the draft tool to submit new items (with done: true when finished), or pass "cannot" if the request cannot be added.',
    onGiveUp: () => {
      failedReason = say(
        options.lang,
        "模型未提交有效内容，请换个说法再试。",
        "Model did not submit a valid addition; please try rephrasing.",
      );
    },
  });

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
      shouldStop: () => finished || steps.exhausted(),
      onSkippedTool: (text) => steps.onSkippedTool(text),
      report: () => {},
      runTool: (call, _sig, step) => {
        if (finished) return "Draft is already finished; ignoring extra call.";
        steps.recordStep(step);

        const parsed = parseDraftCall(call.input, {
          allowedKeys: EXTEND_DRAFT_KEYS,
          itemsShape: "{ item }",
        });
        if (!parsed.ok) return parsed.error;
        const {
          raw,
          errors: callErrors,
          removeSet,
          removeDupes,
          rawItems,
          conflictedReasons,
          done,
        } = parsed.call;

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

        for (const msg of conflictedReasons.values()) callErrors.push(msg);

        let removedCount = 0;
        for (const id of removeSet) {
          if (conflictedReasons.has(id) || removeDupes.has(id)) continue;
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
        if (rawItems) {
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
            if (rawId && conflictedReasons.has(rawId)) return;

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

        if (done) {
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
  const trRes = await translateRulesInternal(
    {
      files: preFiles,
      withPackages: options.otherActivePackages,
      model: options.model,
      signal,
    },
    {
      allowMine: true,
      onlySentences: (s) =>
        s.kind === "rule"
          ? newRuleSentences.has(normalizeSentence(s.sentence))
          : newItemIds.has(s.effect.itemId),
    },
  );
  if (trRes.errors.length > 0) {
    return { ok: false, kind: "error", message: trRes.errors.join("; ") };
  }
  if (trRes.attempted === 0) {
    return { ok: true, items: finalItems, lock: { rules: [], effects: [] } };
  }
  const missing = [...trRes.translations.values()].flatMap(
    (t) => t.entry.entry.missing ?? [],
  );
  if (missing.length > 0) {
    return {
      ok: false,
      kind: "cannot",
      message: missing.join(say(options.lang, "；", "; ")),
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
  if (!merged.ok) return { ok: false, kind: "error", message: merged.error };

  const lockProblems: Problem[] = [];
  const parsedLock = readRawRuleLock(
    new Map([[LOCK_FILE, merged.lockYaml]]),
    MINE,
    lockProblems,
  );
  if (!parsedLock.ok) {
    return {
      ok: false,
      kind: "error",
      message: lockProblems[0]?.message ?? "merged rule lock is invalid",
    };
  }

  const newLock = normalizeOwnLockRefs(
    {
      rules: parsedLock.entries
        .filter((r) => newRuleSentences.has(normalizeSentence(r.sentence)))
        .map(({ line: _line, ...r }) => ({ ...r, confirmed: true })),
      effects: parsedLock.effects
        .filter((f) => newItemIds.has(f.item))
        .map(({ line: _line, ...f }) => ({ ...f, confirmed: true })),
    },
    MINE,
  );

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
