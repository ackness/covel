/**
 * Has a model turn the sentences of `type: rule` into triggers. Writes nothing:
 * `mergeRuleLock` puts the answers into the package as it is by then.
 */
import { createCallBudget, runAgentLoop } from "../agents/index.js";
import { objSchema } from "../agents/schemas.js";
import { neutralizeTags } from "../context/index.js";
import { buildLibrary, normalizeSentence } from "../items/index.js";
import { errorMessage } from "../state/index.js";
import type {
  Json,
  LoadedPackage,
  LoadedRule,
  LockRuleEntry,
  Model,
  ModelMessage,
  ModelTool,
  PackageFiles,
} from "../types.js";
import { isRecord, parsePositiveInt, toJson } from "../values.js";
import {
  flatText,
  formatTranslationFailure,
  pickPlainLanguage,
} from "./describe.js";
import {
  openRuleLock,
  renameRuleItems,
  type OpenRuleLock,
  type RawRuleItem,
  type RuleTranslation,
} from "./lock.js";
import { buildTranslateSystemPrompt, buildTriggerInventory } from "./prompt.js";

const MAX_BATCH_SIZE = 10;
const TRANSLATE_MAX_ATTEMPTS = 2;

export interface TranslateRulesOptions {
  readonly files: PackageFiles;
  readonly withPackages?: readonly LoadedPackage[];
  readonly model: Model;
  readonly signal?: AbortSignal;
}

export interface TranslateRulesResult {
  /** By normalized sentence. */
  readonly translations: ReadonlyMap<string, RuleTranslation>;
  /** Batch-level transport/model errors (partial results from other batches stay in `translations`). */
  readonly errors: readonly string[];
  /** Number of rules selected for translation. */
  readonly attempted: number;
}

const TRANSLATE_TOOL: ModelTool = {
  name: "translate",
  description:
    "Submit translations for the numbered rule sentences. Each entry must provide either items (trigger/state definitions) or missing (why it cannot be translated).",
  input: objSchema(
    {
      results: {
        type: "array",
        description: "One entry per numbered rule sentence.",
        items: objSchema(
          {
            rule: {
              type: "integer",
              minimum: 1,
              description: "1-based rule number from the prompt.",
            },
            items: {
              type: "array",
              description:
                "Translated trigger (and optional counter state) objects. Omit when missing is set.",
              items: { type: "object" },
            },
            missing: {
              type: "string",
              description:
                "Why this rule cannot be translated (missing item/state/character or unsupported capability), in the author's language. Omit when items is set.",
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

export async function translateRules(
  options: TranslateRulesOptions,
): Promise<TranslateRulesResult> {
  const signal = options.signal ?? new AbortController().signal;
  const lock = openRuleLock(options.files, options.withPackages);
  if (!lock.ok) throw new Error(lock.error);
  const { pkg, info } = lock;
  // Its names would be missing, and sound rules would look broken.
  if (lock.unreadable) throw new Error(`Fix this first: ${lock.unreadable}`);
  const library = buildLibrary([pkg, ...(options.withPackages ?? [])], {
    code: "unchecked",
  });
  if (!library.packages.some((p) => p.id === info.id)) {
    const fault = library.problems.find(
      (p) => p.level === "error" && p.package === info.id,
    );
    throw new Error(fault?.message ?? `package "${info.id}" is inactive`);
  }

  // Also what was translated once and does not fit the package any more.
  const toTranslate = pkg.rules.filter((rule) => {
    const items = lock.entryOf(rule)?.items;
    return !items || lock.check(rule, items).length > 0;
  });
  if (toTranslate.length === 0) {
    return { translations: new Map(), errors: [], attempted: 0 };
  }

  const inventory = buildTriggerInventory(pkg, library);
  const systemPrompt = buildTranslateSystemPrompt(info, inventory);
  const batches: LoadedRule[][] = [];
  for (let i = 0; i < toTranslate.length; i += MAX_BATCH_SIZE) {
    batches.push(toTranslate.slice(i, i + MAX_BATCH_SIZE));
  }

  const batchResults = await Promise.all(
    batches.map((batch) =>
      translateBatch({
        batch,
        systemPrompt,
        lock,
        model: options.model,
        signal,
      }),
    ),
  );

  const entries = new Map(batchResults.flatMap((r) => [...r.translations]));
  const translations = new Map<string, RuleTranslation>();
  for (const rule of toTranslate) {
    const sentence = normalizeSentence(rule.sentence);
    const entry = entries.get(sentence);
    if (entry)
      translations.set(sentence, { before: lock.entryOf(rule), entry });
  }
  const errors = batchResults.flatMap((r) => r.error ?? []);
  return { translations, errors, attempted: toTranslate.length };
}

type RawCandidate =
  | { readonly kind: "missing"; readonly missing: string }
  | {
      readonly kind: "items";
      readonly items: readonly Readonly<Record<string, Json>>[];
    };

async function translateBatch(params: {
  readonly batch: readonly LoadedRule[];
  readonly systemPrompt: string;
  readonly lock: OpenRuleLock;
  readonly model: Model;
  readonly signal: AbortSignal;
}): Promise<{
  readonly translations: ReadonlyMap<string, LockRuleEntry>;
  readonly error?: string;
}> {
  const { batch, systemPrompt, lock } = params;
  const ruleLines = batch.map((r, i) => {
    const tag = r.secret ? " [secret]" : "";
    return `${i + 1}.${tag} ${neutralizeTags(flatText(r.sentence))}`;
  });
  const initialMessages: readonly ModelMessage[] = [
    { role: "system", text: systemPrompt },
    {
      role: "user",
      text: `Translate these rule sentences by calling the translate tool once:\n\n${ruleLines.join("\n")}`,
    },
  ];

  const accepted = new Map<number, LockRuleEntry>();
  /** Sound, but it can never happen. Stands when the retry brings nothing better. */
  const doubtful = new Map<number, LockRuleEntry>();
  const lastErrors = new Map<number, string>();
  let attempts = 0;
  let activeStep: number | undefined;
  let batchError: string | undefined;

  try {
    await runAgentLoop({
      model: params.model,
      initialMessages,
      getTools: () => [TRANSLATE_TOOL],
      getToolChoice: () => ({ tool: "translate" }),
      // 3 steps = 1 initial call + 1 retry with forced toolChoice before step maxSteps-1 forces "none".
      maxSteps: TRANSLATE_MAX_ATTEMPTS + 1,
      budget: createCallBudget(Number.MAX_SAFE_INTEGER),
      signal: params.signal,
      runTool: (call, _signal, step) => {
        if (step !== activeStep) {
          activeStep = step;
          attempts++;
        }
        const extracted = extractToolEntries(call.input, batch.length);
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
          if (accepted.has(idx)) continue;
          if (!res.ok) {
            pushErr(idx, res.reason);
            continue;
          }
          const rule = batch[idx]!;
          if (res.candidate.kind === "missing") {
            accepted.set(idx, {
              sentence: rule.sentence,
              missing: flatText(res.candidate.missing),
            });
            lastErrors.delete(idx);
            continue;
          }

          // Check each sentence alone; preview-rename against author IDs so benign collisions do not waste a retry.
          const cleaned = res.candidate.items.map(withoutFixedFields);
          const preview = renameRuleItems(
            cleaned,
            new Set(lock.authorNames),
            lock.info.id,
          );
          const errs = lock.check(rule, preview);
          if (errs.length === 0) {
            // Store pre-rename items; `mergeRuleLock` assigns final IDs once in sentence order.
            accepted.set(idx, {
              sentence: rule.sentence,
              confirmed: false,
              items: cleaned,
            });
            lastErrors.delete(idx);
          } else {
            for (const e of errs) pushErr(idx, e);
          }
        }

        if (attempts < TRANSLATE_MAX_ATTEMPTS)
          for (const [idx, reason] of findStuck(batch, accepted, lock)) {
            doubtful.set(idx, accepted.get(idx)!);
            accepted.delete(idx);
            pushErr(idx, reason);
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
                "model did not return a translation for this rule",
              );
            }
          }
        }

        if (accepted.size === batch.length) return "All rules accepted.";

        const lines: string[] = [];
        for (const [idx, errs] of [...callErrors.entries()].sort(
          ([a], [b]) => a - b,
        )) {
          lines.push(`Rule ${idx + 1} failed: ${errs.join("; ")}`);
        }
        if (missingNums.length > 0) {
          lines.push(`Missing results for rule(s): ${missingNums.join(", ")}.`);
        }
        if (attempts < TRANSLATE_MAX_ATTEMPTS) {
          lines.push(
            "Fix the failed/missing rule(s) (or return missing if the package lacks what they need) and call translate once more with only those rule numbers.",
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
        return "Call the translate tool with your results for each numbered rule.";
      },
      shouldStop: () =>
        accepted.size === batch.length || attempts >= TRANSLATE_MAX_ATTEMPTS,
      report: () => {},
    });
  } catch (err) {
    // Explicit cancellation propagates; transport/model errors preserve already-accepted rules.
    if (params.signal.aborted) throw err;
    batchError = errorMessage(err);
  }

  const translations = new Map<string, LockRuleEntry>();
  for (let i = 0; i < batch.length; i++) {
    const rule = batch[i]!;
    const norm = normalizeSentence(rule.sentence);
    const okEntry = accepted.get(i) ?? doubtful.get(i);
    if (okEntry) {
      translations.set(norm, okEntry);
      continue;
    }
    // If the batch threw mid-flight, leave unanswered rules untouched so they stay untranslated.
    if (batchError !== undefined) continue;
    const reason =
      lastErrors.get(i) ?? "model did not return a valid translation";
    const lang = pickPlainLanguage(lock.info.language, rule.sentence);
    translations.set(norm, {
      sentence: rule.sentence,
      missing: formatTranslationFailure(reason, lang),
    });
  }

  return { translations, ...(batchError ? { error: batchError } : {}) };
}

/** Accepted rules that wait for something which no rule of the package brings about. */
function findStuck(
  batch: readonly LoadedRule[],
  accepted: ReadonlyMap<number, LockRuleEntry>,
  lock: OpenRuleLock,
): [number, string][] {
  const taken = new Set(lock.authorNames);
  const others = lock.pkg.rules.filter((rule) => !batch.includes(rule));
  const entries = [
    ...others.flatMap((rule) => lock.entryOf(rule) ?? []),
    ...accepted.values(),
  ].map((entry) => ({
    ...entry,
    items: entry.items && renameRuleItems(entry.items, taken, lock.info.id),
  }));
  const stuck = lock.stuck(entries);
  return [...accepted].flatMap(([idx, { sentence }]) => {
    const found = stuck.get(normalizeSentence(sentence));
    if (!found) return [];
    const names = found.states.map((s) => `"${s}"`).join(", ");
    return [
      [
        idx,
        `its "when" waits for ${names}, which is locked and which no rule ever sets to that. If this sentence tells how it comes about, make that an "event" and "set" the state here`,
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
 * Extracts per-rule entries and runs `toJson` per item so one deeply-nested or
 * non-JSON entry only fails its own rule instead of poisoning the whole batch.
 */
function extractToolEntries(
  input: unknown,
  batchSize: number,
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
  let rawResults: unknown = (input as Record<string, unknown>).results;
  if (typeof rawResults === "string" && rawResults.trim().startsWith("[")) {
    try {
      rawResults = JSON.parse(rawResults);
    } catch {
      // Fall through to array check below.
    }
  }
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

    const clean = toJson(rawEntry);
    if (!clean.ok || !isRecord(clean.value)) {
      entries.set(idx, {
        ok: false,
        reason: clean.ok ? "rule entry must be a JSON object" : clean.reason,
      });
      continue;
    }
    const raw = clean.value;
    const rawItems = maybeParseArray(raw.items);
    const hasItems = rawItems !== undefined && rawItems !== null;
    const hasMissing = raw.missing !== undefined && raw.missing !== null;

    if (hasItems && hasMissing) {
      entries.set(idx, {
        ok: false,
        reason: 'provide either "items" or "missing", not both',
      });
      continue;
    }
    if (!hasItems && !hasMissing) {
      entries.set(idx, {
        ok: false,
        reason: 'must provide either "items" or "missing"',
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
    if (
      !Array.isArray(rawItems) ||
      rawItems.length === 0 ||
      !rawItems.every((it) => isRecord(it))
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
        kind: "items",
        items: rawItems as readonly Readonly<Record<string, Json>>[],
      },
    });
  }

  if (rawResults.length > 0 && entries.size === 0) {
    return {
      ok: false,
      reason:
        'no readable entries in "results"; each entry needs "rule" (1..N) and either "items" or "missing"',
    };
  }
  return { ok: true, entries };
}

function maybeParseArray(value: Json | undefined): Json | undefined {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith("[")) return value;
  try {
    const parsed = JSON.parse(trimmed);
    const clean = toJson(parsed);
    return clean.ok ? clean.value : value;
  } catch {
    return value;
  }
}
