/**
 * Has a model turn the sentences of `type: rule` into triggers and `effect`
 * fields of typed items into effects. Writes nothing: `mergeRuleLock` puts the
 * answers into the package as it is by then.
 */
import { createCallBudget, runAgentLoop } from "../agents/index.js";
import { objSchema } from "../agents/schemas.js";
import { neutralizeTags } from "../context/index.js";
import { assembleLibrary } from "../items/index.js";
import { errorMessage } from "../state/index.js";
import {
  MINE,
  type Json,
  type LoadedPackage,
  type Model,
  type ModelMessage,
  type ModelTool,
  type PackageFiles,
  type TypeItem,
} from "../types.js";
import { isRecord, parsePositiveInt, toJson } from "../values.js";
import {
  flatText,
  formatTranslationFailure,
  pickPlainLanguage,
} from "./describe.js";
import {
  formatLoadErrors,
  openRuleLock,
  type OpenRuleLock,
  type RuleTranslation,
} from "./lock.js";
import {
  buildEffectSystemPrompt,
  buildReplaceableWorldRules,
  buildTranslateSystemPrompt,
  buildTriggerInventory,
} from "./prompt.js";
import { renameRuleItems, type RawRuleItem } from "./rename.js";
import {
  entryToCandidate,
  type LockEntry,
  type RawEffectBody,
  type RuleSentence,
} from "./sentences.js";

const MAX_BATCH_SIZE = 10;
const TRANSLATE_MAX_ATTEMPTS = 2;
const MAX_MISSING_CHARS = 300;

export interface TranslateRulesOptions {
  readonly files: PackageFiles;
  readonly withPackages?: readonly LoadedPackage[];
  readonly model: Model;
  readonly signal?: AbortSignal;
}

export interface TranslateRulesResult {
  /** By sentence key. */
  readonly translations: ReadonlyMap<string, RuleTranslation>;
  /** Batch-level transport/model errors (partial results from other batches stay in `translations`). */
  readonly errors: readonly string[];
  /** Number of rules and effects selected for translation. */
  readonly attempted: number;
}

const RULE_TRANSLATE_TOOL: ModelTool = makeTranslateTool("rule");
const EFFECT_TRANSLATE_TOOL: ModelTool = makeTranslateTool("effect");

function makeTranslateTool(kind: "rule" | "effect"): ModelTool {
  const isRule = kind === "rule";
  return {
    name: "translate",
    description: isRule
      ? "Submit translations for the numbered rule sentences. Each entry must provide either items (trigger/state definitions) or missing (why it cannot be translated)."
      : "Submit translations for the numbered effect sentences. Each entry must provide either effect ({ when?, repeat, do }) or missing (why it cannot be translated).",
    input: objSchema(
      {
        results: {
          type: "array",
          description: isRule
            ? "One entry per numbered rule sentence."
            : "One entry per numbered effect sentence.",
          items: objSchema(
            {
              rule: {
                type: "integer",
                minimum: 1,
                description: isRule
                  ? "1-based rule number from the prompt."
                  : "1-based effect number from the prompt.",
              },
              ...(isRule
                ? {
                    items: {
                      type: "array",
                      description:
                        "Translated trigger (and optional counter state) objects. Omit when missing is set.",
                      items: { type: "object" },
                    },
                  }
                : {
                    effect: {
                      type: "object",
                      description:
                        'Translated effect object: { when?, repeat: "once" | "many", do: [...] }. Omit when missing is set.',
                      properties: {
                        when: { type: "object" },
                        repeat: { type: "string", enum: ["once", "many"] },
                        do: { type: "array", items: { type: "object" } },
                      },
                      required: ["repeat", "do"],
                    },
                  }),
              missing: {
                type: "string",
                description: isRule
                  ? "Why this rule cannot be translated (missing item/state/character or unsupported capability), in the author's language. Omit when items is set."
                  : "Why this effect cannot be translated (missing item/state/character or unsupported capability), in the author's language. Omit when effect is set.",
              },
            },
            ["rule"],
            true,
          ),
        },
      },
      ["results"],
      true,
    ),
  };
}

export async function translateRules(
  options: TranslateRulesOptions,
): Promise<TranslateRulesResult> {
  return translateRulesInternal(options);
}

/** Internal entry allowing the reserved `MINE` package to share the exact same translator. */
export async function translateRulesInternal(
  options: TranslateRulesOptions,
  opts?: {
    readonly allowMine?: boolean;
    readonly onlySentences?: (sentence: RuleSentence) => boolean;
  },
): Promise<TranslateRulesResult> {
  const signal = options.signal ?? new AbortController().signal;
  const lock = openRuleLock(options.files, options.withPackages, {
    allowMine: opts?.allowMine,
  });
  if (!lock.ok) throw new Error(lock.error);
  const { pkg, info } = lock;
  // Unreadable source files in the package or any --with package would hide names or break types.
  if (lock.loadErrors.length > 0)
    throw new Error(formatLoadErrors(lock.loadErrors));
  const assembled = assembleLibrary([pkg, ...(options.withPackages ?? [])], {
    code: "unchecked",
  });
  const library = assembled.library;
  if (!library.packages.some((p) => p.id === info.id)) {
    const fault = library.problems.find(
      (p) => p.level === "error" && p.package === info.id,
    );
    throw new Error(fault?.message ?? `package "${info.id}" is inactive`);
  }

  // Also what was translated once and does not fit the package any more.
  const toTranslate = lock.sentences.filter((sentence) => {
    if (opts?.onlySentences && !opts.onlySentences(sentence)) return false;
    const entry = lock.entryOf(sentence);
    const candidate = entry ? entryToCandidate(entry) : undefined;
    return !candidate || lock.check(sentence, candidate).length > 0;
  });
  if (toTranslate.length === 0) {
    return { translations: new Map(), errors: [], attempted: 0 };
  }

  const inventory = buildTriggerInventory(pkg, library);
  const replaceableRules = buildReplaceableWorldRules(
    pkg,
    options.withPackages ?? [],
    library,
    assembled.originals,
  );
  const hasOwnActs =
    info.id !== MINE &&
    pkg.items.some((i) => i.type === "character" && Boolean(i.acts));
  const ownEventTables =
    info.kind === "plugin"
      ? pkg.items.filter(
          (i): i is TypeItem =>
            i.type === "type" &&
            Object.values(i.fields).some((f) => f.means === "event"),
        )
      : [];
  const groups = [
    {
      kind: "rule" as const,
      queue: toTranslate.filter((s) => s.kind === "rule"),
      buildPrompt: (p: typeof info, inv: string) =>
        buildTranslateSystemPrompt(
          p,
          inv,
          replaceableRules,
          hasOwnActs,
          ownEventTables,
        ),
    },
    {
      kind: "effect" as const,
      queue: toTranslate.filter((s) => s.kind === "effect"),
      buildPrompt: (p: typeof info, inv: string) =>
        buildEffectSystemPrompt(p, inv, hasOwnActs),
    },
  ];
  const specs: {
    readonly kind: "rule" | "effect";
    readonly batch: readonly RuleSentence[];
    readonly systemPrompt: string;
  }[] = [];
  for (const { kind, queue, buildPrompt } of groups) {
    if (queue.length === 0) continue;
    const systemPrompt = buildPrompt(info, inventory);
    for (let i = 0; i < queue.length; i += MAX_BATCH_SIZE) {
      specs.push({
        kind,
        batch: queue.slice(i, i + MAX_BATCH_SIZE),
        systemPrompt,
      });
    }
  }

  // Only retry stuck conditions when this single batch sees the full candidate set.
  const checkStuck = specs.length === 1;
  const batchResults = await Promise.all(
    specs.map((spec) =>
      translateBatch({
        ...spec,
        checkStuck,
        lock,
        model: options.model,
        signal,
      }),
    ),
  );
  const entries = new Map(batchResults.flatMap((r) => [...r.translations]));
  const translations = new Map<string, RuleTranslation>();
  for (const sentence of toTranslate) {
    const entry = entries.get(sentence.key);
    if (entry) {
      translations.set(sentence.key, {
        before: lock.entryOf(sentence),
        entry,
      });
    }
  }
  const errors = batchResults.flatMap((r) => r.error ?? []);
  return { translations, errors, attempted: toTranslate.length };
}

type RawCandidate =
  | { readonly kind: "missing"; readonly missing: string }
  | { readonly kind: "rule"; readonly items: readonly RawRuleItem[] }
  | { readonly kind: "effect"; readonly effect: RawEffectBody };

function formatBatchUserPrompt(
  kind: "rule" | "effect",
  batch: readonly RuleSentence[],
): string {
  if (kind === "rule") {
    const lines = batch.map((s, i) => {
      const rule = (s as Extract<RuleSentence, { kind: "rule" }>).rule;
      const tag = rule.secret ? " [secret]" : "";
      return `${i + 1}.${tag} ${neutralizeTags(flatText(rule.sentence))}`;
    });
    return `Translate these rule sentences by calling the translate tool once:\n\n${lines.join("\n")}`;
  }

  const blocks = batch.map((s, i) => {
    const eff = (s as Extract<RuleSentence, { kind: "effect" }>).effect;
    const tag = eff.secret ? " [secret]" : "";
    const itemName = neutralizeTags(flatText(eff.itemName));
    const itemLabel =
      itemName === eff.itemId ? eff.itemId : `${itemName} (${eff.itemId})`;
    const lines = [
      `${i + 1}.${tag} ${itemLabel} · ${eff.field}: ${neutralizeTags(flatText(eff.sentence))}`,
    ];
    const desc = flatText(eff.itemText);
    if (desc) lines.push(`   Description: ${neutralizeTags(desc)}`);
    if (eff.events.length > 0 && eff.after) {
      const evText =
        eff.afterKind === "list"
          ? eff.events
              .map((ev, j) => `${j + 1}) ${neutralizeTags(flatText(ev))}`)
              .join("; ")
          : neutralizeTags(flatText(eff.events[0]!));
      const label = eff.afterKind === "list" ? "Events" : "Event";
      lines.push(
        `   ${label} (${eff.after}, automatic prerequisite): ${evText}`,
      );
    }
    return lines.join("\n");
  });
  return `Translate these effect sentences by calling the translate tool once:\n\n${blocks.join("\n")}`;
}

async function translateBatch(params: {
  readonly kind: "rule" | "effect";
  readonly batch: readonly RuleSentence[];
  readonly systemPrompt: string;
  readonly checkStuck: boolean;
  readonly lock: OpenRuleLock;
  readonly model: Model;
  readonly signal: AbortSignal;
}): Promise<{
  readonly translations: ReadonlyMap<string, LockEntry>;
  readonly error?: string;
}> {
  const { kind, batch, systemPrompt, checkStuck, lock } = params;
  const tool = kind === "rule" ? RULE_TRANSLATE_TOOL : EFFECT_TRANSLATE_TOOL;
  const label = kind === "rule" ? "Rule" : "Effect";
  const lower = kind === "rule" ? "rule" : "effect";
  const initialMessages: readonly ModelMessage[] = [
    { role: "system", text: systemPrompt },
    { role: "user", text: formatBatchUserPrompt(kind, batch) },
  ];

  const accepted = new Map<number, LockEntry>();
  /** Sound, but it can never happen. Stands when the retry brings nothing better. */
  const doubtful = new Map<number, LockEntry>();
  const lastErrors = new Map<number, string>();
  const seenInStep = new Set<number>();
  const acceptedBeforeStep = new Set<number>();
  let attempts = 0;
  let activeStep: number | undefined;
  let batchFailed = false;
  let batchError = "";

  try {
    await runAgentLoop({
      model: params.model,
      initialMessages,
      getTools: () => [tool],
      getToolChoice: () => ({ tool: "translate" }),
      // 3 steps = 1 initial call + 1 retry with forced toolChoice before step maxSteps-1 forces "none".
      maxSteps: TRANSLATE_MAX_ATTEMPTS + 1,
      budget: createCallBudget(Number.MAX_SAFE_INTEGER),
      signal: params.signal,
      runTool: (call, _signal, step) => {
        if (step !== activeStep) {
          activeStep = step;
          attempts++;
          seenInStep.clear();
          acceptedBeforeStep.clear();
          for (const idx of accepted.keys()) acceptedBeforeStep.add(idx);
        }
        const extracted = extractToolEntries(call.input, batch.length, kind);
        if (!extracted.ok) {
          for (let i = 0; i < batch.length; i++) {
            if (!accepted.has(i) && !lastErrors.has(i)) {
              lastErrors.set(i, extracted.reason);
            }
          }
          return attempts >= TRANSLATE_MAX_ATTEMPTS
            ? `Error: ${extracted.reason}.`
            : `Error: ${extracted.reason}. Call translate once more with a JSON object containing a "results" array.`;
        }

        const callErrors = new Map<number, string[]>();
        const pushErr = (idx: number, msg: string) => {
          const list = callErrors.get(idx);
          if (list) list.push(msg);
          else callErrors.set(idx, [msg]);
        };

        for (const [idx, res] of extracted.entries) {
          // Ignore repeats of numbers already accepted in an earlier attempt.
          if (acceptedBeforeStep.has(idx)) continue;
          // A number repeated across two tool calls in the same reply is ambiguous: fail only it.
          if (seenInStep.has(idx)) {
            accepted.delete(idx);
            doubtful.delete(idx);
            pushErr(
              idx,
              `duplicate entry for ${lower} ${idx + 1}; provide only one result per ${lower}`,
            );
            continue;
          }
          seenInStep.add(idx);
          if (!res.ok) {
            pushErr(idx, res.reason);
            continue;
          }
          const sentence = batch[idx]!;
          if (res.candidate.kind === "missing") {
            accepted.set(
              idx,
              missingLockEntry(
                sentence,
                truncateText(
                  flatText(res.candidate.missing),
                  MAX_MISSING_CHARS,
                ),
              ),
            );
            lastErrors.delete(idx);
            continue;
          }

          if (sentence.kind === "rule" && res.candidate.kind === "rule") {
            // Check each sentence alone; preview-rename against author IDs so benign collisions do not waste a retry.
            const cleaned = res.candidate.items.map(withoutFixedFields);
            const preview = renameRuleItems(
              cleaned,
              new Set(lock.authorNames),
              lock.info.id,
            );
            const errs = [
              ...repeatedStates(cleaned, lock.pkg),
              ...lock.check(
                sentence,
                { kind: "rule", items: preview },
                { redactForeign: true },
              ),
            ];
            if (errs.length === 0) {
              // Store pre-rename items; `mergeRuleLock` assigns final IDs once in sentence order.
              accepted.set(idx, {
                kind: "rule",
                entry: {
                  sentence: sentence.sentence,
                  confirmed: false,
                  items: cleaned,
                },
              });
              lastErrors.delete(idx);
            } else {
              for (const e of errs) pushErr(idx, e);
            }
          } else if (
            sentence.kind === "effect" &&
            res.candidate.kind === "effect"
          ) {
            const rawEff = res.candidate.effect;
            const errs = lock.check(
              sentence,
              { kind: "effect", effect: rawEff },
              { redactForeign: true },
            );
            if (errs.length === 0) {
              const eff = sentence.effect;
              accepted.set(idx, {
                kind: "effect",
                entry: {
                  item: eff.itemId,
                  field: eff.field,
                  sentence: eff.sentence,
                  ...(eff.after !== undefined ? { after: eff.after } : {}),
                  confirmed: false,
                  effect: rawEff,
                },
              });
              lastErrors.delete(idx);
            } else {
              for (const e of errs) pushErr(idx, e);
            }
          }
        }

        if (checkStuck && attempts < TRANSLATE_MAX_ATTEMPTS) {
          for (const [idx, reason] of findStuck(batch, accepted, lock)) {
            doubtful.set(idx, accepted.get(idx)!);
            accepted.delete(idx);
            pushErr(idx, reason);
          }
        }

        const missingNums: number[] = [];
        for (let i = 0; i < batch.length; i++) {
          if (accepted.has(i)) continue;
          const errs = callErrors.get(i);
          if (errs && errs.length > 0) {
            lastErrors.set(i, errs.join("; "));
          } else {
            missingNums.push(i + 1);
            if (!lastErrors.has(i)) {
              lastErrors.set(
                i,
                `model did not return a translation for this ${lower}`,
              );
            }
          }
        }

        if (accepted.size === batch.length) return `All ${lower}s accepted.`;

        const lines: string[] = [];
        for (const [idx, errs] of [...callErrors.entries()].sort(
          ([a], [b]) => a - b,
        )) {
          lines.push(`${label} ${idx + 1} failed: ${errs.join("; ")}`);
        }
        if (missingNums.length > 0) {
          lines.push(
            `Missing results for ${lower}(s): ${missingNums.join(", ")}.`,
          );
        }
        if (attempts < TRANSLATE_MAX_ATTEMPTS) {
          lines.push(
            `Fix the failed/missing ${lower}(s) (or return missing if the package lacks what they need) and call translate once more with only those ${lower} numbers.`,
          );
        }
        return lines.join("\n");
      },
      onSkippedTool: () => {
        attempts++;
        for (let i = 0; i < batch.length; i++) {
          if (!accepted.has(i) && !lastErrors.has(i)) {
            lastErrors.set(i, "model did not call the translate tool");
          }
        }
        if (attempts >= TRANSLATE_MAX_ATTEMPTS) return undefined;
        return `Call the translate tool with your results for each numbered ${lower}.`;
      },
      shouldStop: () =>
        accepted.size === batch.length || attempts >= TRANSLATE_MAX_ATTEMPTS,
      report: () => {},
    });
  } catch (err) {
    // Explicit cancellation propagates; transport/model errors preserve already-accepted entries.
    if (params.signal.aborted) throw err;
    batchFailed = true;
    const detail = errorMessage(err).trim() || "model request failed";
    batchError = `${lower} batch: ${detail}`;
  }

  const translations = new Map<string, LockEntry>();
  for (let i = 0; i < batch.length; i++) {
    const sentence = batch[i]!;
    const okEntry = accepted.get(i) ?? doubtful.get(i);
    if (okEntry) {
      translations.set(sentence.key, okEntry);
      continue;
    }
    // If the batch threw mid-flight, leave unanswered entries untouched so they stay untranslated.
    if (batchFailed) continue;
    const reason =
      lastErrors.get(i) ?? "model did not return a valid translation";
    const lang = pickPlainLanguage(lock.info.language, sentence.sentence);
    translations.set(
      sentence.key,
      missingLockEntry(
        sentence,
        formatTranslationFailure(reason, lang, sentence.kind),
      ),
    );
  }

  return { translations, ...(batchFailed ? { error: batchError } : {}) };
}

function truncateText(text: string, maxChars: number): string {
  const chars = [...text];
  if (chars.length <= maxChars) return text;
  return `${chars.slice(0, maxChars - 1).join("")}…`;
}

function missingLockEntry(sentence: RuleSentence, missing: string): LockEntry {
  if (sentence.kind === "rule") {
    return { kind: "rule", entry: { sentence: sentence.sentence, missing } };
  }
  const eff = sentence.effect;
  return {
    kind: "effect",
    entry: {
      item: eff.itemId,
      field: eff.field,
      sentence: eff.sentence,
      ...(eff.after !== undefined ? { after: eff.after } : {}),
      missing,
    },
  };
}

/** Counters that repeat a state of the package: the two would drift apart. */
function repeatedStates(
  items: readonly RawRuleItem[],
  pkg: LoadedPackage,
): string[] {
  const states = pkg.items.filter((i) => i.type === "state");
  return items
    .filter((raw) => raw.type === "state")
    .flatMap((raw) => {
      const same = states.find((s) => s.id === raw.id || s.name === raw.name);
      return same
        ? [
            `there already is a state "${same.id}" (${flatText(same.name)}); use it instead of making another one`,
          ]
        : [];
    });
}

/** Accepted rules or effects that wait for something which nothing in the package brings about. */
function findStuck(
  batch: readonly RuleSentence[],
  accepted: ReadonlyMap<number, LockEntry>,
  lock: OpenRuleLock,
): [number, string][] {
  const taken = new Set(lock.authorNames);
  const batchKeys = new Set(batch.map((s) => s.key));
  const others = lock.sentences
    .filter((s) => !batchKeys.has(s.key))
    .flatMap((s) => lock.entryOf(s) ?? []);
  const entries: LockEntry[] = [...others, ...accepted.values()].map((item) => {
    if (item.kind === "rule" && item.entry.items) {
      return {
        kind: "rule",
        entry: {
          ...item.entry,
          items: renameRuleItems(item.entry.items, taken, lock.info.id),
        },
      };
    }
    return item;
  });
  const stuck = lock.stuck(entries);
  return [...accepted].flatMap(([idx]) => {
    const sentence = batch[idx]!;
    const found = stuck.get(sentence.key);
    if (!found) return [];
    const names = found.states.map((s) => `"${s}"`).join(", ");
    if (sentence.kind === "rule") {
      return [
        [
          idx,
          `its "when" waits for ${names}, which is locked and which no rule ever sets to that. If this sentence tells how it comes about, make that an "event" and "set" the state here`,
        ],
      ];
    }
    return [
      [
        idx,
        `its "when" waits for ${names}, which is locked and which no trigger or effect ever sets to that. Waiting for the item's own steps/events is automatic and must not be put in "when"; otherwise use the right state or return "missing"`,
      ],
    ];
  });
}

/** Reading the lock decides these; in the file they would only confuse. */
const FIXED_FIELDS = new Set(["text", "secret", "by"]);
const withoutFixedFields = (item: RawRuleItem): RawRuleItem =>
  Object.fromEntries(
    Object.entries(item).filter(([field]) => !FIXED_FIELDS.has(field)),
  );

/**
 * Extracts per-sentence entries and runs `toJson` per entry so one deeply-nested or
 * non-JSON entry only fails itself instead of poisoning the whole batch.
 */
function extractToolEntries(
  input: unknown,
  batchSize: number,
  kind: "rule" | "effect",
):
  | {
      readonly ok: true;
      readonly entries: ReadonlyMap<
        number,
        | { readonly ok: true; readonly candidate: RawCandidate }
        | { readonly ok: false; readonly reason: string }
      >;
    }
  | { readonly ok: false; readonly reason: string } {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { ok: false, reason: "translate input must be a JSON object" };
  }
  const rawResults = (input as Record<string, unknown>).results;
  if (!Array.isArray(rawResults)) {
    return {
      ok: false,
      reason: '"results" must be a JSON array of objects',
    };
  }

  const entries = new Map<
    number,
    | { readonly ok: true; readonly candidate: RawCandidate }
    | { readonly ok: false; readonly reason: string }
  >();
  const payloadKey = kind === "rule" ? "items" : "effect";

  for (const rawEntry of rawResults) {
    if (
      typeof rawEntry !== "object" ||
      rawEntry === null ||
      Array.isArray(rawEntry)
    ) {
      continue;
    }
    const ruleNum = parsePositiveInt(
      (rawEntry as Record<string, unknown>).rule,
    );
    if (ruleNum === undefined || ruleNum > batchSize) continue;
    const idx = ruleNum - 1;

    if (entries.has(idx)) {
      entries.set(idx, {
        ok: false,
        reason: `duplicate entry for ${kind} ${ruleNum}; provide only one result per ${kind}`,
      });
      continue;
    }

    const clean = toJson(rawEntry);
    if (!clean.ok || !isRecord(clean.value)) {
      entries.set(idx, {
        ok: false,
        reason: clean.ok ? "entry must be a JSON object" : clean.reason,
      });
      continue;
    }
    const raw = clean.value;
    const rawPayload =
      kind === "rule"
        ? maybeParseJson(raw.items, "[")
        : maybeParseJson(raw.effect, "{");
    const hasPayload = rawPayload !== undefined && rawPayload !== null;
    const hasMissing = raw.missing !== undefined && raw.missing !== null;

    if (hasPayload && hasMissing) {
      entries.set(idx, {
        ok: false,
        reason: `provide either "${payloadKey}" or "missing", not both`,
      });
      continue;
    }
    if (!hasPayload && !hasMissing) {
      entries.set(idx, {
        ok: false,
        reason: `must provide either "${payloadKey}" or "missing"`,
      });
      continue;
    }
    if (hasMissing) {
      if (typeof raw.missing !== "string" || !raw.missing.trim()) {
        entries.set(idx, {
          ok: false,
          reason: '"missing" must be a non-empty explanation',
        });
        continue;
      }
      entries.set(idx, {
        ok: true,
        candidate: { kind: "missing", missing: raw.missing.trim() },
      });
      continue;
    }

    if (kind === "rule") {
      if (
        !Array.isArray(rawPayload) ||
        rawPayload.length === 0 ||
        !rawPayload.every((it) => isRecord(it))
      ) {
        entries.set(idx, {
          ok: false,
          reason: '"items" must be a non-empty list of trigger/state objects',
        });
        continue;
      }
      entries.set(idx, {
        ok: true,
        candidate: {
          kind: "rule",
          items: rawPayload as readonly RawRuleItem[],
        },
      });
    } else {
      if (!isRecord(rawPayload)) {
        entries.set(idx, {
          ok: false,
          reason: '"effect" must be a JSON object with "repeat" and "do"',
        });
        continue;
      }
      entries.set(idx, {
        ok: true,
        candidate: { kind: "effect", effect: rawPayload },
      });
    }
  }

  if (rawResults.length > 0 && entries.size === 0) {
    return {
      ok: false,
      reason: `no readable entries in "results"; each entry needs "rule" (1..N) and either "${payloadKey}" or "missing"`,
    };
  }
  return { ok: true, entries };
}

function maybeParseJson(
  value: Json | undefined,
  startsWith: "[" | "{",
): Json | undefined {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith(startsWith)) return value;
  try {
    const parsed = JSON.parse(trimmed);
    const clean = toJson(parsed);
    return clean.ok ? clean.value : value;
  } catch {
    return value;
  }
}
