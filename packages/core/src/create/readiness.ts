/** Whether a package can be played, what in it has no effect yet, and what to do about it. */
import { checkWorldPlayability, findType } from "../items/index.js";
import { parseRef } from "../refs.js";
import {
  flatText,
  type PlainLanguage,
  type RuleLockInspection,
} from "../rules/index.js";
import type { LoadedPackage, OtherItem, Problem, TypeItem } from "../types.js";
import { countUnorganizedParagraphs, say } from "./choices.js";
import { sha256Hex } from "./hash.js";
import { computePluginHashes, samePluginHashes } from "./record.js";
import { paragraphNumbers } from "./split.js";
import type { CreateRecord } from "./types.js";

export interface ReadinessInput {
  /** The package on disk; absent before the first one is made. */
  readonly inspection?: RuleLockInspection;
  /** The `--with` packages loaded alongside it. */
  readonly withPackages?: readonly LoadedPackage[];
  /** Both absent for a package that `covel create` did not make. */
  readonly record?: CreateRecord;
  readonly idea?: string;
  /** The package is a plugin that changes the world, which players have to agree to. */
  readonly needsConsent?: boolean;
}

/**
 * What the author can do next. Questions that must be answered are `answer`;
 * `choose` is for those that may stay open; `resolve` is for merge conflicts.
 */
export type NextStep =
  | "fix"
  | "organize"
  | "resolve"
  | "answer"
  | "choose"
  | "confirm"
  | "translate"
  | "clarify"
  | "play"
  | "use";

export interface Readiness {
  readonly statusLines: readonly string[];
  /** A world that can be played as it is. */
  readonly canOpen: boolean;
  /** In the order to do them; never empty. */
  readonly steps: readonly NextStep[];
}

export function assessReadiness(
  input: ReadinessInput,
  lang: PlainLanguage,
): Readiness {
  const { inspection, record } = input;
  return inspection?.package.info?.kind === "plugin"
    ? assessPlugin(inspection, input.needsConsent === true, lang)
    : assessWorld(input, record, lang);
}

function assessPlugin(
  inspection: RuleLockInspection,
  needsConsent: boolean,
  lang: PlainLanguage,
): Readiness {
  const errors = checkWorldPlayability(
    inspection.package,
    inspection.library,
  ).worldErrors.map(describeProblem);
  const { pending, untranslated, missing } = countRules(inspection);
  return {
    canOpen: false,
    statusLines: formatStatus(
      errors,
      inactiveRules(inspection, undefined, lang),
      {
        blocked: say(lang, "还不能使用：", "Not ready to use yet:"),
        partly: say(
          lang,
          "还有没生效的内容：",
          "Some rules are not active yet:",
        ),
        ready: needsConsent
          ? say(
              lang,
              "这个插件的规则都确认了；会改世界的那几条，开局时还要问玩家同不同意。",
              "All rules in this plugin are confirmed; rules that modify the world still ask the player for consent when starting a game.",
            )
          : say(
              lang,
              "这个插件的规则都确认了。",
              "All rules in this plugin are confirmed.",
            ),
      },
      lang,
    ),
    steps: [
      errors.length > 0
        ? "fix"
        : pending > 0
          ? "confirm"
          : untranslated + missing > 0
            ? "translate"
            : "use",
    ],
  };
}

function assessWorld(
  { inspection, withPackages = [], idea }: ReadinessInput,
  record: CreateRecord | undefined,
  lang: PlainLanguage,
): Readiness {
  const blockers = openingBlockers(inspection, record, lang);
  const canOpen = blockers.length === 0;
  const openConflicts = record?.conflicts ?? [];
  const hasBlocking =
    record !== undefined && blockingQuestions(record).length > 0;
  // `was` without open conflicts or blocking questions means an earlier run stopped mid-write.
  const outdated =
    record?.was !== undefined &&
    openConflicts.length === 0 &&
    !hasBlocking &&
    inspection !== undefined;
  const newIdea =
    record && idea !== undefined
      ? unorganizedIdea(idea, record, canOpen, lang)
      : [];
  const inactive = [
    ...(outdated
      ? [
          say(
            lang,
            "上次没有写完，能玩到的还是旧的世界；再整理一次就会换成新的。",
            "The last run was cut off, so what you play is still the old world; organize again to get the new one.",
          ),
        ]
      : []),
    ...(openConflicts.length > 0
      ? [
          say(
            lang,
            `还有 ${openConflicts.length} 处文档和手改的冲突没选定；选定之前，玩到的还是旧的世界。`,
            `${openConflicts.length} conflict(s) between the document and hand edits are still open; until chosen, what you play is still the old world.`,
          ),
        ]
      : []),
    ...(inspection ? inactiveRules(inspection, record, lang) : []),
    ...newIdea,
    ...(record && canOpen ? unansweredQuestions(record, lang) : []),
    ...(record ? unsettledItems(record, idea ?? "", lang) : []),
  ];
  const mustOrganize =
    record !== undefined &&
    (outdated ||
      newIdea.length > 0 ||
      // A suggestion waits until there is something new to look at.
      record.unsettled?.some((entry) => entry.list !== "suggestions") ||
      !samePluginHashes(record.plugins, computePluginHashes(withPackages)));

  return {
    canOpen,
    statusLines: formatStatus(
      blockers,
      inactive,
      {
        blocked: say(lang, "还不能开局：", "Cannot start playing yet:"),
        partly: say(
          lang,
          "可以开局，但还有没生效的内容：",
          "You can start playing, though some parts are not active yet:",
        ),
        ready: say(lang, "现在可以玩了。", "Ready to play now."),
      },
      lang,
    ),
    steps: mustOrganize
      ? ["organize"]
      : openConflicts.length > 0
        ? ["resolve"]
        : hasBlocking
          ? ["answer"]
          : canOpen
            ? stepsWhilePlayable(countRules(inspection), record)
            : [record ? "organize" : "fix"],
  };
}

function stepsWhilePlayable(
  { pending, untranslated, missing }: RuleCounts,
  record: CreateRecord | undefined,
): NextStep[] {
  const steps: NextStep[] = [];
  if (pending > 0) steps.push("confirm");
  else if (untranslated > 0) steps.push("translate");
  if (missing > 0) steps.push(record ? "clarify" : "translate");
  if (steps.length === 0) steps.push("play");
  const open =
    record && record.questions.length + record.suggestions.length > 0;
  return open ? ["choose", ...steps] : steps;
}

function formatStatus(
  blockers: readonly string[],
  inactive: readonly string[],
  text: { blocked: string; partly: string; ready: string },
  lang: PlainLanguage,
): string[] {
  const list = (head: string, reasons: readonly string[]) =>
    reasons.length > 0 ? [head, ...reasons.map((r) => `  - ${r}`)] : [];
  if (blockers.length + inactive.length === 0) return [text.ready];
  if (blockers.length === 0) return list(text.partly, inactive);
  return [
    ...list(text.blocked, blockers),
    ...list(
      say(lang, "另外还有没生效的内容：", "Also not active yet:"),
      inactive,
    ),
  ];
}

const blockingQuestions = (record: CreateRecord) =>
  record.questions.filter((q) => q.blocking === true);

function describeProblem(p: Problem): string {
  const target = [p.item, p.field].filter(Boolean).join(".");
  return target ? `${target}: ${flatText(p.message)}` : flatText(p.message);
}

/** Why no game can start; judged as `covel play` does once there is a package. */
function openingBlockers(
  inspection: RuleLockInspection | undefined,
  record: CreateRecord | undefined,
  lang: PlainLanguage,
): string[] {
  if (inspection) {
    const { worldErrors, missingStart } = checkWorldPlayability(
      inspection.package,
      inspection.library,
    );
    const reasons = worldErrors.map(describeProblem);
    if (missingStart && !worldErrors.some((e) => e.field === "start"))
      reasons.push(
        say(lang, "没有合格的开局起点。", "No valid starting item."),
      );
    return reasons;
  }
  const questions = record ? blockingQuestions(record) : [];
  if (questions.length > 0) {
    return questions.map((q) =>
      say(
        lang,
        `还有必须回答的问题 #${q.number}：${flatText(q.question)}`,
        `Required question #${q.number}: ${flatText(q.question)}`,
      ),
    );
  }
  return [
    record && !record.start
      ? say(lang, "还没有确定开局起点。", "Starting point is not set yet.")
      : say(
          lang,
          "这个世界还没生成好，需要先整理。",
          "The world has not been generated yet; organize first.",
        ),
  ];
}

interface RuleCounts {
  readonly pending: number;
  readonly untranslated: number;
  readonly missing: number;
}

function countRules(inspection: RuleLockInspection | undefined): RuleCounts {
  const count = (status: string) =>
    inspection?.sentences.filter((s) => s.status === status).length ?? 0;
  return {
    pending: count("pending"),
    untranslated: count("untranslated"),
    missing: count("missing"),
  };
}

function inactiveRules(
  inspection: RuleLockInspection,
  record: CreateRecord | undefined,
  lang: PlainLanguage,
): string[] {
  const { pending, untranslated, missing } = countRules(inspection);
  const reasons: string[] = [];
  if (pending > 0) {
    reasons.push(
      say(
        lang,
        `还有 ${pending} 条没确认，玩的时候不会生效。`,
        `${pending} rule(s)/effect(s) are not confirmed yet and will not take effect during play.`,
      ),
    );
  }
  if (untranslated > 0) {
    reasons.push(
      say(
        lang,
        `还有 ${untranslated} 条没翻译，玩的时候不会生效。`,
        `${untranslated} rule(s)/effect(s) are not translated yet and will not take effect during play.`,
      ),
    );
  }
  if (missing > 0) {
    reasons.push(
      say(
        lang,
        `还有 ${missing} 条没看懂，玩的时候不会生效，请把原句写明白后再${record ? "整理" : "翻译"}。`,
        `${missing} rule(s)/effect(s) could not be understood and will not take effect during play; clarify them and ${record ? "re-organize" : "re-translate"}.`,
      ),
    );
  }
  return [...reasons, ...withoutPlugin(inspection, record, lang)];
}

/** Notes for `covel rules` on what stays without effect although nothing waits for the author. */
export function formatRulesInactiveNotes(opts: {
  readonly inspection: RuleLockInspection;
  readonly record?: CreateRecord;
  readonly lang: PlainLanguage;
}): string | undefined {
  const { inspection, record, lang } = opts;
  const notes = withoutPlugin(inspection, record, lang).map(
    (reason) => say(lang, "提示：", "Note: ") + reason,
  );
  return notes.length > 0 ? notes.join("\n") : undefined;
}

/** Table rows and translated effects that no loaded plugin takes up. */
function withoutPlugin(
  inspection: RuleLockInspection,
  record: CreateRecord | undefined,
  lang: PlainLanguage,
): string[] {
  const reasons: string[] = [];
  const rows = unusedRows(inspection, record, lang);
  if (rows.length > 0) {
    const names = rows
      .map((name) => say(lang, `「${name}」`, `"${name}"`))
      .join(say(lang, "、", ", "));
    const many = rows.length > 1;
    reasons.push(
      say(
        lang,
        `${names}的插件没加载或和插件的表对不上，玩的时候只当资料，不会推进也不给奖励；可以加上对应插件、改写那句话，或者换回原来的插件。`,
        `${names} ${many ? "have" : "has"} an unloaded plugin or ${many ? "do" : "does"} not match the plugin table; during play ${many ? "they are" : "it is"} only read as material (no progress or rewards) — load the matching plugin, rewrite that sentence, or switch back to the previous plugin.`,
      ),
    );
  }
  const { inactiveEffects: effects, missingSuggests } = inspection;
  if (effects > 0) {
    const hint =
      missingSuggests.length > 0
        ? say(
            lang,
            `（可能要用 --with 加上：${missingSuggests.join("、")}）`,
            ` (you may need --with: ${missingSuggests.join(", ")})`,
          )
        : "";
    reasons.push(
      say(
        lang,
        `还有 ${effects} 条已译效果现在用不上，玩的时候不会生效${hint}。`,
        `${effects} translated ${effects > 1 ? "effects are" : "effect is"} currently inactive and will not take effect during play${hint}.`,
      ),
    );
  }
  return reasons;
}

/** Names of the world's table rows that are only read as notes, told apart by id where needed. */
function unusedRows(
  { package: pkg, library }: RuleLockInspection,
  record: CreateRecord | undefined,
  lang: PlainLanguage,
): string[] {
  const world = pkg.info;
  if (world?.kind !== "world") return [];
  const items = [...library.items.values()];
  const types = items.filter((i): i is TypeItem => i.type === "type");
  const rows = items.filter(
    (i): i is OtherItem => i.type === "other" && i.package === world.id,
  );
  // By hand, any word may be used as a type; only a table that was meant to be one is worth a note.
  const isMeantAsTable = (row: OtherItem): boolean => {
    if (record || parseRef(row.typeName)?.package) return true;
    const found = findType(types, row.typeName, world.id);
    return found.ok || found.kind === "ambiguous";
  };
  const names = rows.map((row) => flatText(row.name));
  return rows.flatMap((row, i) => {
    if (row.definedBy !== undefined || !isMeantAsTable(row)) return [];
    const name = names[i]!;
    return names.indexOf(name) === names.lastIndexOf(name)
      ? [name]
      : [say(lang, `${name}（${row.id}）`, `${name} (${row.id})`)];
  });
}

function unorganizedIdea(
  idea: string,
  record: CreateRecord,
  canOpen: boolean,
  lang: PlainLanguage,
): string[] {
  const count = countUnorganizedParagraphs(idea, record);
  if (count === 0 && sha256Hex(idea) === record.ideaHash) return [];
  const played = canOpen
    ? say(
        lang,
        "；现在玩的内容里还没有这些",
        "; what you play now does not include them yet",
      )
    : "";
  return [
    count > 0
      ? say(
          lang,
          `idea.md 有 ${count} 段还没整理进去${played}。`,
          `idea.md has ${count} paragraph(s) not organized yet${played}.`,
        )
      : say(
          lang,
          `idea.md 改过，还没整理进去${played}。`,
          `idea.md was edited and has not been organized yet${played}.`,
        ),
  ];
}

function unansweredQuestions(
  record: CreateRecord,
  lang: PlainLanguage,
): string[] {
  const questions = blockingQuestions(record);
  if (questions.length === 0) return [];
  const detail = questions
    .map((q) => `#${q.number}：${flatText(q.question)}`)
    .join(say(lang, "；", "; "));
  return [
    say(
      lang,
      `还有 ${questions.length} 个必须回答的问题（${detail}）；答了才会写进世界。`,
      `${questions.length} required question(s) still need an answer (${detail}); answers will be written into the world once given.`,
    ),
  ];
}

function unsettledItems(
  record: CreateRecord,
  idea: string,
  lang: PlainLanguage,
): string[] {
  const numbers = paragraphNumbers(idea);
  const entries = (record.unsettled ?? []).map((item) => {
    const cited = [...new Set(item.from.flatMap((q) => numbers.get(q) ?? []))]
      .sort((a, b) => a - b)
      .join(say(lang, "、", ", "));
    return {
      item,
      label: item.name ? flatText(item.name) : item.key,
      where:
        cited &&
        say(
          lang,
          `第 ${cited} 段`,
          `${cited.includes(",") ? "paragraphs" : "paragraph"} ${cited}`,
        ),
    };
  });
  return entries.map(({ item, label, where }) => {
    const twins = entries.filter((e) => e.label === label && e.where === where);
    const showKey = item.name && (!where || twins.length > 1);
    const tags = [where, showKey ? item.key : ""].filter(Boolean);
    return say(
      lang,
      `没有收下「${label}」${tags.length > 0 ? `（${tags.join("，")}）` : ""}：${flatText(item.reason)}`,
      `Not accepted "${label}"${tags.length > 0 ? ` (${tags.join(", ")})` : ""}: ${flatText(item.reason)}`,
    );
  });
}
