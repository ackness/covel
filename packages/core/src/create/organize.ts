/**
 * Has a model turn an author's `idea.md` into a CreateRecord. The model sends
 * `draft` calls until its `done` passes the check, or until it was sent back
 * often enough and what is still wrong is set aside.
 */
import { createCallBudget, runAgentLoop } from "../agents/index.js";
import { buildLibrary, loadPackage } from "../items/index.js";
import { errorMessage } from "../state/index.js";
import type { LoadedPackage, TypeItem } from "../types.js";
import { createDraftStepTracker, parseDraftCall } from "./draft-call.js";
import { Draft } from "./draft.js";
import { sha256Hex } from "./hash.js";
import { buildDraftTool, buildOrganizeSystemPrompt } from "./prompt.js";
import {
  computePluginHashes,
  derivePackageFiles,
  samePluginHashes,
} from "./record.js";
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

export async function organize(
  options: OrganizeOptions,
): Promise<OrganizeResult> {
  const signal = options.signal ?? new AbortController().signal;
  const paragraphs = splitIdea(options.idea);
  if (paragraphs.length === 0) return { ok: false, error: "idea.md is empty." };

  const plugins = options.plugins ?? [];
  const inspected = inspectPlugins(plugins, options.record);
  if (!inspected.ok) return { ok: false, error: inspected.error };
  const { pluginTypes, pluginHashes } = inspected;
  // Suggestions are for something new to look at, not for a second look at the same.
  const { record } = options;
  const followUp =
    record !== undefined &&
    sha256Hex(options.idea) === record.ideaHash &&
    samePluginHashes(record.plugins, pluginHashes);
  const draft = new Draft({
    idea: options.idea,
    paragraphs,
    plugins,
    pluginTypes,
    pluginHashes,
    last: record,
    followUp,
  });
  if (draft.isUpToDate()) return { ok: true, record: draft.toRecord() };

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

  const runDraft = (input: unknown): string => {
    const parsed = parseDraftCall(input, {
      allowedKeys: DRAFT_KEYS,
      itemsShape: "{ from, item }",
    });
    if (!parsed.ok) return parsed.error;
    const report = draft.apply(parsed.call);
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
      result = { ok: true, record: draft.toRecord() };
      return "Accepted. Draft validated cleanly.";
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
        `Could not produce a valid world package after ${MAX_DONE_REJECTIONS} retries: ${finished.error}`,
      );
    result = finished;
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
            plugins,
            followUp,
            hasPrevious: record !== undefined,
            hasOpenItems: draft.hasOpenPrompts,
          }),
        },
        { role: "user", text: draft.userPrompt() },
      ],
      getTools: () => [buildDraftTool(draft.hasOpenPrompts)],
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
  const world = record ? [loadPackage(derivePackageFiles(record))] : [];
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
