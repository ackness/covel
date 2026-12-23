/**
 * Has a model turn an author's `idea.md` into a CreateRecord. The model sends
 * `draft` calls until its `done` passes the check, or until it was sent back
 * often enough and what is still wrong is set aside.
 */
import { createCallBudget, runAgentLoop } from "../agents/index.js";
import { buildLibrary, loadPackage, LOCK_FILE } from "../items/index.js";
import {
  mergeRuleLock,
  pickPlainLanguage,
  translateRules,
  type TranslateRulesResult,
} from "../rules/index.js";
import { errorMessage } from "../state/index.js";
import type { LoadedPackage, TypeItem } from "../types.js";
import { withoutSettled } from "./choices.js";
import { createDraftStepTracker, parseDraftCall } from "./draft-call.js";
import { Draft } from "./draft.js";
import { CODE_FILE } from "./example-schema.js";
import { runExamples } from "./examples.js";
import { buildDraftTool, buildOrganizeSystemPrompt } from "./prompt.js";
import { derivePackageFiles } from "./record.js";
import { splitIdea } from "./split.js";
import type { CreateRecord, OrganizeOptions, OrganizeResult } from "./types.js";

/**
 * Step budget for `organize`:
 * - 16 batched `draft` submissions (~10-15 items each covers ~200-paragraph docs)
 * - 4 steps for up to 3 `done` validation rejections + final retry
 * - 1 step for a text-only reminder if the model skips calling `draft`
 * - 3 steps buffer for metadata, questions, suggestions, and incremental edits
 */
export const MAX_ORGANIZE_STEPS = 24;
const MAX_DONE_REJECTIONS = 3;

const BASE_DRAFT_KEYS = [
  "package",
  "start",
  "items",
  "examples",
  "questions",
  "suggestions",
  "remove",
  "withdraw",
  "done",
] as const;

export async function organize(
  options: OrganizeOptions,
): Promise<OrganizeResult> {
  const signal = options.signal ?? new AbortController().signal;
  const paragraphs = splitIdea(options.idea);
  if (paragraphs.length === 0) return { ok: false, error: "idea.md is empty." };

  const plugins = options.plugins ?? [];
  const inspected = inspectWithPackages(plugins, options.record);
  if (!inspected.ok) return { ok: false, error: inspected.error };
  const { targetWorld, withPlugins, pluginTypes } = inspected;
  const {
    idea,
    record,
    disk,
    diskCode,
    extraFiles,
    officialPlugins,
    allowCode,
  } = options;
  const draft = new Draft({
    idea,
    paragraphs,
    plugins,
    targetWorld,
    pluginTypes,
    officialPlugins,
    allowCode,
    last: record && withoutSettled(record, idea, disk, diskCode),
    disk,
    extraFiles,
  });
  // The same document is still of the same kind: no need to ask a model.
  if (draft.sameOrder) {
    const staticStop = draft.kindStopError(true);
    if (staticStop) return { ok: false, error: staticStop };
  }
  if (draft.isUpToDate()) return { ok: true, record: draft.toRecord() };

  const allowedKeys = allowCode
    ? [...BASE_DRAFT_KEYS, "code"]
    : [...BASE_DRAFT_KEYS];
  type CachedTranslation =
    TranslateRulesResult["translations"] extends ReadonlyMap<string, infer V>
      ? V
      : never;
  const cachedTranslations = new Map<string, CachedTranslation>();
  let result: OrganizeResult | undefined;
  let rejections = 0;
  const fail = (error: string): string => {
    result = { ok: false, error };
    return `Failed: ${error}`;
  };
  const steps = createDraftStepTracker({
    maxSteps: MAX_ORGANIZE_STEPS,
    reminder:
      "Call the draft tool to submit items, questions, or suggestions, and set done: true when finished.",
    onGiveUp: () => fail("Model replied with text instead of calling draft."),
  });

  const verifyExamples = async (
    nextRecord: CreateRecord,
  ): Promise<
    | { readonly ok: true; readonly result: OrganizeResult }
    | { readonly ok: false; readonly errors: readonly string[] }
  > => {
    if (!nextRecord.examples?.length)
      return { ok: true, result: { ok: true, record: nextRecord } };
    const files = new Map<string, string>([
      ...(extraFiles ?? []),
      ...derivePackageFiles(nextRecord),
    ]);
    if (options.lockYaml !== undefined) files.set(LOCK_FILE, options.lockYaml);
    if (nextRecord.code !== undefined) files.set(CODE_FILE, "");
    const applyCached = () => {
      if (cachedTranslations.size === 0) return;
      const merged = mergeRuleLock({
        files,
        withPackages: plugins,
        translations: cachedTranslations,
      });
      if (merged.ok) files.set(LOCK_FILE, merged.lockYaml);
    };
    applyCached();
    const tr = await translateRules({
      files,
      withPackages: plugins,
      model: options.model,
      signal,
    });
    for (const [k, v] of tr.translations) cachedTranslations.set(k, v);
    applyCached();
    const exRes = await runExamples({
      packageFiles: files,
      withPackages: plugins,
      code: nextRecord.code,
      loadCode: options.loadCode,
      withCode: options.withCode,
      examples: nextRecord.examples,
      lang: pickPlainLanguage(nextRecord.package.language, idea),
    });
    const exErrors = [...tr.errors, ...exRes.failures];
    if (exErrors.length > 0) return { ok: false, errors: exErrors };
    return {
      ok: true,
      result: {
        ok: true,
        record: nextRecord,
        ...(cachedTranslations.size > 0
          ? { translations: cachedTranslations }
          : {}),
        exampleReports: exRes.reports,
      },
    };
  };

  const runDraft = async (input: unknown): Promise<string> => {
    const parsed = parseDraftCall(input, {
      allowedKeys,
      itemsShape: "{ from, item }",
    });
    if (!parsed.ok) return parsed.error;
    const report = draft.apply(parsed.call);
    const kindStop = draft.kindStopError(parsed.call.done);
    if (kindStop) return fail(kindStop);
    const notes = report.notes.map((n) => `Note: ${n}`);

    if (!parsed.call.done) {
      const summary = draft.describe(report);
      const errors = [...report.errors, ...report.rejected];
      return [
        ...(errors.length > 0
          ? [
              `Draft updated (${summary}), with errors:`,
              ...errors.map((e) => `- ${e}`),
            ]
          : [`Recorded (${summary}).`]),
        ...notes,
      ].join("\n");
    }

    const open = [
      ...report.errors,
      ...draft.unsettled.lines(),
      ...draft.check().map((issue) => issue.message),
      ...draft.reminders(),
    ];
    if (open.length === 0) {
      const checked = await verifyExamples(draft.toRecord());
      if (checked.ok) {
        result = checked.result;
        return "Accepted. Draft validated cleanly.";
      }
      rejections++;
      if (rejections <= MAX_DONE_REJECTIONS) {
        return [
          `Done rejected (${rejections}/${MAX_DONE_REJECTIONS}; ${MAX_DONE_REJECTIONS - rejections} retry left before failing):`,
          ...checked.errors.map((e) => `- ${e}`),
          ...notes,
          "Fix the package, code, or examples and call draft again with done: true.",
        ].join("\n");
      }
      return fail(
        `Examples still failed after ${MAX_DONE_REJECTIONS} retries: ${checked.errors.join("; ")}`,
      );
    }
    rejections++;
    if (rejections <= MAX_DONE_REJECTIONS) {
      return [
        `Done rejected (${rejections}/${MAX_DONE_REJECTIONS}; ${MAX_DONE_REJECTIONS - rejections} retry left before broken items are dropped):`,
        ...open.map((e) => `- ${e}`),
        ...notes,
        "Fix these issues and call draft again with done: true.",
      ].join("\n");
    }
    if (report.errors.length > 0)
      return fail(
        `Could not finish after ${MAX_DONE_REJECTIONS} retries: ${report.errors.join("; ")}`,
      );
    const finished = draft.finishWithoutBroken();
    if (!finished.ok)
      return fail(
        `Could not produce a valid package after ${MAX_DONE_REJECTIONS} retries: ${finished.error}`,
      );
    const checked = await verifyExamples(finished.record);
    if (!checked.ok)
      return fail(
        `Examples still failed after ${MAX_DONE_REJECTIONS} retries: ${checked.errors.join("; ")}`,
      );
    result = checked.result;
    return `Accepted with ${draft.unsettled.size} unsettled entry(s).`;
  };

  try {
    await runAgentLoop({
      model: options.model,
      initialMessages: [
        {
          role: "system",
          text: buildOrganizeSystemPrompt({
            pluginTypes,
            plugins: withPlugins,
            hasTargetWorld: targetWorld !== undefined,
            officialPlugins,
            allowCode,
            followUp: draft.followUp,
            hasPrevious: record !== undefined,
            hasOpenItems: draft.hasOpenPrompts,
          }),
        },
        { role: "user", text: draft.userPrompt() },
      ],
      getTools: () => [buildDraftTool(draft.hasOpenPrompts, allowCode)],
      getToolChoice: () => ({ tool: "draft" }),
      // +1 so step MAX_ORGANIZE_STEPS-1 still gets forced toolChoice before shouldStop halts.
      maxSteps: MAX_ORGANIZE_STEPS + 1,
      budget: createCallBudget(MAX_ORGANIZE_STEPS * 4),
      signal,
      dedupeCalls: false,
      stopAfterCall: () => result !== undefined,
      shouldStop: () => result !== undefined || steps.exhausted(),
      onSkippedTool: (text) => steps.onSkippedTool(text),
      report: () => {},
      runTool: (call, _signal, step) => {
        if (result) return "Draft is already finished; ignoring extra call.";
        steps.recordStep(step);
        return runDraft(call.input);
      },
    });
  } catch (err) {
    if (signal.aborted) throw err;
    return {
      ok: false,
      error: errorMessage(err) || "Model request failed during organize.",
    };
  }
  return (
    result ?? {
      ok: false,
      error: steps.exhausted()
        ? `Organize stopped after reaching the ${MAX_ORGANIZE_STEPS}-step limit without completing done.`
        : "Model did not finish organizing (never called draft with done: true).",
    }
  );
}

function inspectWithPackages(
  withPackages: readonly LoadedPackage[],
  record: CreateRecord | undefined,
):
  | {
      readonly ok: true;
      readonly targetWorld?: LoadedPackage;
      readonly withPlugins: readonly LoadedPackage[];
      readonly pluginTypes: readonly TypeItem[];
    }
  | { readonly ok: false; readonly error: string } {
  if (withPackages.length === 0) {
    return { ok: true, withPlugins: [], pluginTypes: [] };
  }
  const fail = (error: string) => ({ ok: false as const, error });
  for (const pkg of withPackages) {
    const err = pkg.problems.find((p) => p.level === "error");
    if (!pkg.info)
      return fail(
        `--with package failed to load: ${err?.message ?? "invalid package.yaml"}`,
      );
    if (err)
      return fail(
        `--with package "${pkg.info.id}" has load error: ${err.message}`,
      );
  }
  const worlds = withPackages.filter((p) => p.info!.kind === "world");
  if (worlds.length > 1) {
    return fail(
      `Only one world may be passed with --with; got ${worlds.map((w) => w.info!.id).join(", ")}`,
    );
  }
  const targetWorld = worlds[0];
  const withPlugins = withPackages.filter((p) => p.info!.kind === "plugin");
  // Without a `--with` world, a `--with` extension may need the world as last organized.
  const base =
    !targetWorld && record?.package.kind === "world"
      ? [loadPackage(derivePackageFiles(record))]
      : [];
  const lib = buildLibrary([...base, ...withPackages], { code: "unchecked" });
  const activeIds = new Set(lib.packages.map((p) => p.id));
  const inactive = withPackages.find((p) => !activeIds.has(p.info!.id))?.info!
    .id;
  if (inactive !== undefined) {
    const why = lib.problems.find(
      (p) => p.package === inactive && p.level === "error",
    );
    return fail(`--with package "${inactive}" is inactive: ${why?.message}`);
  }
  return {
    ok: true,
    ...(targetWorld ? { targetWorld } : {}),
    withPlugins,
    pluginTypes: [...lib.items.values()]
      .filter((i): i is TypeItem => i.type === "type")
      .sort((a, b) => (a.ref < b.ref ? -1 : 1)),
  };
}
