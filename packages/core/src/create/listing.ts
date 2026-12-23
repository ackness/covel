/**
 * Author-facing plain-language checklist for `covel create` (Chinese and
 * English, zero raw YAML). Reuses `formatRuleListing` for section 5 so rule
 * and effect translations share the exact same wording and numbering as
 * `covel rules`.
 */
import {
  buildLibrary,
  checkWorldPlayability,
  extraPackageRejection,
  findType,
} from "../items/index.js";
import { parseRef } from "../refs.js";
import {
  flatText,
  formatRuleListing,
  pickPlainLanguage,
  type PlainLanguage,
  type RuleLockInspection,
} from "../rules/index.js";
import {
  PLAYER,
  type Json,
  type Library,
  type LoadedPackage,
  type OtherItem,
  type Problem,
  type TypeItem,
} from "../types.js";
import { isRecord } from "../values.js";
import { countUnorganizedParagraphs, say } from "./choices.js";
import { computePluginHashes, samePluginHashes } from "./record.js";
import { splitIdea } from "./split.js";
import type { CreateRecord, RecordedItem } from "./types.js";

export interface CommandFormatOptions {
  readonly dir: string;
  readonly withDirs?: readonly string[];
  readonly modelSlot?: string;
  readonly configPath?: string;
}

export interface CreateListingOptions {
  readonly idea: string;
  readonly record: CreateRecord;
  readonly ruleInspection?: RuleLockInspection;
  /** Active `--with` packages loaded alongside the world. */
  readonly withPackages?: readonly LoadedPackage[];
  /** Active plugin type definitions for rendering table names and event/effect field meanings. */
  readonly pluginTypes?: readonly TypeItem[];
  /** True when the generated package changed in this run (shows save warning). */
  readonly packageChanged?: boolean;
  /** True when `idea.md` has been edited since `record.ideaHash`. */
  readonly ideaModified?: boolean;
  readonly commands?: CommandFormatOptions;
}

export interface WorldReadinessInput {
  readonly inspection?: RuleLockInspection;
  /** Extra `--with` packages loaded alongside the target, filtered the same way as `covel play`. */
  readonly withPackages?: readonly LoadedPackage[];
  readonly record?: CreateRecord;
  /** Optional `idea.md` text for disambiguating same-name items by paragraph number. */
  readonly idea?: string;
  /** Prebuilt item labeler (avoids re-splitting `idea` when called from `formatCreateListing`). */
  readonly itemLabel?: (id: string) => string;
  readonly ideaModified?: boolean;
  readonly unorganizedParagraphs?: number;
  /** True when a plugin package has cross-package modifications requiring player consent. */
  readonly pluginNeedsConsent?: boolean;
}

export interface WorldReadinessSummary {
  readonly isPlugin: boolean;
  readonly canOpen: boolean;
  readonly allReady: boolean;
  readonly statusLines: readonly string[];
  readonly nPend: number;
  readonly nUntr: number;
  readonly nMiss: number;
  readonly hasBlocking: boolean;
  readonly needsOrganize: boolean;
  readonly hasRecord: boolean;
  readonly hasErrors: boolean;
}

/** POSIX-literal single-quoting; path arguments starting with `-` get `./` prefixed. */
export function quoteShellArg(arg: string, asPath = true): string {
  const value = asPath && arg.startsWith("-") ? `./${arg}` : arg;
  if (/^[\w./:@%+=,-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** Shared `<模型>` explanation line placed on its own line after any command using `<模型>`. */
export function modelSlotNote(lang: PlainLanguage): string {
  return say(
    lang,
    "其中 <模型> 填你在 llm.toml 里起的名字。",
    "Replace <model> with a slot name from your llm.toml.",
  );
}

interface InactiveTableDiagnosis {
  readonly hasInactivePassedPlugin: boolean;
  readonly reasons: readonly string[];
}

function buildPlayLibrary(
  inspection: RuleLockInspection,
  withPackages?: readonly LoadedPackage[],
): Library {
  const worldId = inspection.package.info?.id;
  return withPackages &&
    withPackages.some((p) => extraPackageRejection(p, worldId) !== undefined)
    ? buildLibrary(
        [
          inspection.package,
          ...withPackages.filter(
            (p) => extraPackageRejection(p, worldId) === undefined,
          ),
        ],
        { code: "unchecked" },
      )
    : inspection.library;
}

function havePluginsChanged(
  record: CreateRecord | undefined,
  withPackages: readonly LoadedPackage[] | undefined,
): boolean {
  if (record === undefined || withPackages === undefined) return false;
  const activePlugins = withPackages.filter((p) => p.info?.kind === "plugin");
  return !samePluginHashes(record.plugins, computePluginHashes(activePlugins));
}

function makeOtherItemLabeler(
  playLibrary: Library,
  worldId: string | undefined,
  record: CreateRecord | undefined,
  idea: string | undefined,
  itemLabel: ((id: string) => string) | undefined,
  lang: PlainLanguage,
): (item: OtherItem) => string {
  if (itemLabel) return (item) => itemLabel(item.id);
  if (record && idea !== undefined) {
    const paraNumByText = new Map<string, number>();
    for (const p of splitIdea(idea)) {
      if (!paraNumByText.has(p.text)) paraNumByText.set(p.text, p.index);
    }
    const labeler = createItemLabeler(record.items, paraNumByText, lang);
    return (item) => labeler.labelById(item.id);
  }
  const byName = new Map<string, number>();
  for (const i of playLibrary.items.values()) {
    if (i.package !== worldId || i.type !== "other") continue;
    const n = flatText(i.name);
    byName.set(n, (byName.get(n) ?? 0) + 1);
  }
  return (item) => {
    const n = flatText(item.name);
    return (byName.get(n) ?? 0) > 1
      ? say(lang, `${n}（${item.id}）`, `${n} (${item.id})`)
      : n;
  };
}

function diagnoseInactiveTablesAndEffects(opts: {
  readonly inspection: RuleLockInspection;
  readonly playLibrary: Library;
  readonly withPackages?: readonly LoadedPackage[];
  readonly record?: CreateRecord;
  readonly idea?: string;
  readonly itemLabel?: (id: string) => string;
  readonly lang: PlainLanguage;
}): InactiveTableDiagnosis {
  const {
    inspection,
    playLibrary,
    withPackages,
    record,
    idea,
    itemLabel,
    lang,
  } = opts;
  const t = (zh: string, en: string) => say(lang, zh, en);
  const worldId = inspection.package.info?.id;
  const isWorld = inspection.package.info?.kind === "world";
  const activePkgIds = new Set(playLibrary.packages.map((p) => p.id));
  const passedPlugins = (withPackages ?? []).filter(
    (p) => p.info?.kind === "plugin",
  );
  const passedPkgIds = new Set(passedPlugins.map((p) => p.info!.id));
  const recordedPkgIds = new Set(Object.keys(record?.plugins ?? {}));
  const inactivePassed = passedPlugins.filter(
    (p) => !activePkgIds.has(p.info!.id),
  );
  const reasons: string[] = [];

  for (const p of inactivePassed) {
    const id = p.info!.id;
    const errs = [
      ...playLibrary.problems.filter(
        (prob) => prob.package === id && prob.level === "error",
      ),
      ...p.problems.filter((prob) => prob.level === "error"),
    ];
    const detail = [
      ...new Set(errs.map((prob) => flatText(prob.message))),
    ].join(t("；", "; "));
    reasons.push(
      t(
        `插件「${flatText(p.info!.name)}」（${id}）未启用${detail ? `：${detail}` : ""}。`,
        `Plugin "${flatText(p.info!.name)}" (${id}) is inactive${detail ? `: ${detail}` : ""}.`,
      ),
    );
  }

  const tableMismatchItems: OtherItem[] = [];
  const inactivePluginItems: OtherItem[] = [];
  if (isWorld) {
    const activeTypes = [...playLibrary.items.values()].filter(
      (i): i is TypeItem => i.type === "type",
    );
    const inactivePassedTypes = inactivePassed.flatMap((p) =>
      p.items.filter((i): i is TypeItem => i.type === "type"),
    );
    for (const i of playLibrary.items.values()) {
      if (
        i.package !== worldId ||
        i.type !== "other" ||
        i.definedBy !== undefined
      ) {
        continue;
      }
      const pkg = parseRef(i.typeName)?.package;
      if (pkg) {
        if (activePkgIds.has(pkg)) tableMismatchItems.push(i);
        else if (passedPkgIds.has(pkg) || recordedPkgIds.has(pkg)) {
          inactivePluginItems.push(i);
        }
        continue;
      }
      const inActive = findType(activeTypes, i.typeName, worldId ?? "");
      if (inActive.ok || inActive.kind === "ambiguous") {
        tableMismatchItems.push(i);
        continue;
      }
      const inInactive = findType(
        inactivePassedTypes,
        i.typeName,
        worldId ?? "",
      );
      if (inInactive.ok || inInactive.kind === "ambiguous") {
        inactivePluginItems.push(i);
        continue;
      }
      if (record !== undefined) {
        if (inactivePassed.length > 0) inactivePluginItems.push(i);
        else tableMismatchItems.push(i);
      }
    }
  }

  const labelOther =
    inactivePluginItems.length > 0 || tableMismatchItems.length > 0
      ? makeOtherItemLabeler(
          playLibrary,
          worldId,
          record,
          idea,
          itemLabel,
          lang,
        )
      : undefined;
  const formatNames = (items: readonly OtherItem[]) =>
    items
      .map((i) => t(`「${labelOther!(i)}」`, `"${labelOther!(i)}"`))
      .join(t("、", ", "));

  if (inactivePluginItems.length > 0) {
    const pl = inactivePluginItems.length > 1;
    reasons.push(
      t(
        `${formatNames(inactivePluginItems)} 所属的插件未启用，玩的时候只当资料，不会推进也不给奖励。`,
        `${formatNames(inactivePluginItems)} ${pl ? "belong" : "belongs"} to an inactive plugin; during play ${pl ? "they are" : "it is"} only read as material (no progress or rewards).`,
      ),
    );
  }
  if (tableMismatchItems.length > 0) {
    const pl = tableMismatchItems.length > 1;
    reasons.push(
      t(
        `${formatNames(tableMismatchItems)} 和插件的表对不上，玩的时候只当资料，不会推进也不给奖励。`,
        `${formatNames(tableMismatchItems)} ${pl ? "do" : "does"} not match the plugin table; during play ${pl ? "they are" : "it is"} only read as material (no progress or rewards).`,
      ),
    );
  }

  const nInactive = inspection.inactiveEffects;
  if (nInactive > 0) {
    const notLoaded = inspection.missingSuggests.filter(
      (id) => !passedPkgIds.has(id),
    );
    const pl = nInactive > 1;
    let advice = "";
    if (notLoaded.length > 0) {
      advice = t(
        `；可能要用 --with 加上：${notLoaded.join("、")}`,
        `; you may need to add with --with: ${notLoaded.join(", ")}`,
      );
    } else if (inactivePassed.length === 0) {
      advice = t(
        "；可以把那句话改写一下，或者换回原来的插件",
        "; rewrite that sentence or switch back to the previous plugin",
      );
    }
    reasons.push(
      t(
        `还有 ${nInactive} 条已译效果现在用不上（它的插件没加载、没启用，或者表变了），玩的时候不会生效${advice}。`,
        `${nInactive} translated ${pl ? "effects are" : "effect is"} currently inactive (${pl ? "their" : "its"} plugin is not loaded, not active, or its table changed) and will not take effect during play${advice}.`,
      ),
    );
  }

  return {
    hasInactivePassedPlugin: inactivePassed.length > 0,
    reasons,
  };
}

/** Shared note block for `covel rules` list/translate/no-op confirm using the same table/plugin checks as `covel create`. */
export function formatRulesInactiveNotes(opts: {
  readonly inspection: RuleLockInspection;
  readonly withPackages?: readonly LoadedPackage[];
  readonly record?: CreateRecord;
  readonly idea?: string;
  readonly lang: PlainLanguage;
}): string | undefined {
  const { inspection, withPackages, record, idea, lang } = opts;
  const diag = diagnoseInactiveTablesAndEffects({
    inspection,
    playLibrary: buildPlayLibrary(inspection, withPackages),
    withPackages,
    record,
    idea,
    lang,
  });
  if (diag.reasons.length === 0) return undefined;
  const prefix = say(lang, "提示：", "Note: ");
  return diag.reasons.map((r) => `${prefix}${r}`).join("\n");
}

/**
 * Shared readiness assessment used by `covel create` (sections 1 & 6 and
 * interactive confirm) and `covel rules --confirm`. Playability uses the exact
 * same `checkWorldPlayability` rule as `covel play`.
 */
export function assessWorldReadiness(
  input: WorldReadinessInput,
  lang: PlainLanguage,
): WorldReadinessSummary {
  const t = (zh: string, en: string) => say(lang, zh, en);
  const { inspection, record } = input;
  const unorganized = input.unorganizedParagraphs ?? 0;
  const ideaModified = input.ideaModified === true;
  const hasRecord = record !== undefined;
  const unsettled = record?.unsettled ?? [];
  const blocking = record
    ? record.questions.filter((q) => q.blocking === true)
    : [];
  const hasBlocking = blocking.length > 0;
  const countOf = (st: string) =>
    inspection ? inspection.sentences.filter((s) => s.status === st).length : 0;
  const nPend = countOf("pending");
  const nUntr = countOf("untranslated");
  const nMiss = countOf("missing");
  const isPlugin = inspection?.package.info?.kind === "plugin";
  const pluginsChanged = havePluginsChanged(record, input.withPackages);

  const formatErr = (p: Problem): string => {
    const target = [p.item, p.field].filter(Boolean).join(".");
    return target ? `${target}: ${flatText(p.message)}` : flatText(p.message);
  };

  const playLibrary = inspection
    ? buildPlayLibrary(inspection, input.withPackages)
    : undefined;
  const tableDiag =
    inspection && playLibrary
      ? diagnoseInactiveTablesAndEffects({
          inspection,
          playLibrary,
          withPackages: input.withPackages,
          record,
          idea: input.idea,
          itemLabel: input.itemLabel,
          lang,
        })
      : { hasInactivePassedPlugin: false, reasons: [] };

  const inactiveRuleReasons = (): string[] => {
    const reasons: string[] = [];
    if (nPend > 0) {
      reasons.push(
        t(
          `还有 ${nPend} 条没确认，玩的时候不会生效。`,
          `${nPend} rule(s)/effect(s) are not confirmed yet and will not take effect during play.`,
        ),
      );
    }
    if (nUntr > 0) {
      reasons.push(
        t(
          `还有 ${nUntr} 条没翻译，玩的时候不会生效。`,
          `${nUntr} rule(s)/effect(s) are not translated yet and will not take effect during play.`,
        ),
      );
    }
    if (nMiss > 0) {
      reasons.push(
        t(
          `还有 ${nMiss} 条没看懂，玩的时候不会生效，请把原句写明白后再${hasRecord ? "整理" : "翻译"}。`,
          `${nMiss} rule(s)/effect(s) could not be understood and will not take effect during play; clarify them and ${hasRecord ? "re-organize" : "re-translate"}.`,
        ),
      );
    }
    reasons.push(...tableDiag.reasons);
    return reasons;
  };

  if (isPlugin && inspection) {
    const pkgId = inspection.package.info!.id;
    const ownSet = new Set(inspection.package.problems);
    const errors = [
      ...inspection.package.problems.filter((p) => p.level === "error"),
      ...inspection.library.problems.filter(
        (p) => p.level === "error" && !ownSet.has(p) && p.package === pkgId,
      ),
    ];
    const inactive = inactiveRuleReasons();
    const statusLines: string[] = [];
    const allReady = errors.length === 0 && inactive.length === 0;
    if (errors.length > 0) {
      statusLines.push(t("还不能使用：", "Not ready to use yet:"));
      for (const e of errors) statusLines.push(`  - ${formatErr(e)}`);
      if (inactive.length > 0) {
        statusLines.push(t("另外还有没生效的内容：", "Also not active yet:"));
        for (const r of inactive) statusLines.push(`  - ${r}`);
      }
    } else if (inactive.length > 0) {
      statusLines.push(
        t("还有没生效的内容：", "Some rules are not active yet:"),
      );
      for (const r of inactive) statusLines.push(`  - ${r}`);
    } else {
      statusLines.push(
        input.pluginNeedsConsent
          ? t(
              "这个插件的规则都确认了；会改世界的那几条，开局时还要问玩家同不同意。",
              "All rules in this plugin are confirmed; rules that modify the world still ask the player for consent when starting a game.",
            )
          : t(
              "这个插件的规则都确认了。",
              "All rules in this plugin are confirmed.",
            ),
      );
    }
    return {
      isPlugin: true,
      canOpen: false,
      allReady,
      statusLines,
      nPend,
      nUntr,
      nMiss,
      hasBlocking: false,
      needsOrganize: false,
      hasRecord: false,
      hasErrors: errors.length > 0,
    };
  }

  let canOpen = false;
  let hasErrors = false;
  const cantOpenReasons: string[] = [];
  if (inspection && playLibrary) {
    const playability = checkWorldPlayability(inspection.package, playLibrary);
    canOpen = playability.playable;
    hasErrors = playability.worldErrors.length > 0 || playability.missingStart;
    if (!canOpen) {
      for (const e of playability.worldErrors) {
        cantOpenReasons.push(formatErr(e));
      }
      if (
        playability.missingStart &&
        !playability.worldErrors.some((e) => e.field === "start")
      ) {
        cantOpenReasons.push(
          t("没有合格的开局起点。", "No valid starting item."),
        );
      }
    }
  } else {
    if (blocking.length > 0) {
      for (const q of blocking) {
        cantOpenReasons.push(
          t(
            `还有必须回答的问题 #${q.number}：${flatText(q.question)}`,
            `Required question #${q.number}: ${flatText(q.question)}`,
          ),
        );
      }
    } else if (record && !record.start) {
      cantOpenReasons.push(
        t("还没有确定开局起点。", "Starting point is not set yet."),
      );
    } else {
      cantOpenReasons.push(
        t(
          "这个世界还没生成好，需要先整理。",
          "The world has not been generated yet; organize first.",
        ),
      );
    }
  }

  const inactiveReasons = inactiveRuleReasons();
  if (unorganized > 0) {
    inactiveReasons.push(
      t(
        `idea.md 有 ${unorganized} 段还没整理进去${canOpen ? "；现在玩的内容里还没有这些" : ""}。`,
        `idea.md has ${unorganized} paragraph(s) not organized yet${canOpen ? "; what you play now does not include them yet" : ""}.`,
      ),
    );
  } else if (ideaModified) {
    inactiveReasons.push(
      t(
        `idea.md 改过，还没整理进去${canOpen ? "；现在玩的内容里还没有这些" : ""}。`,
        `idea.md was edited and has not been organized yet${canOpen ? "; what you play now does not include them yet" : ""}.`,
      ),
    );
  }
  if (canOpen && blocking.length > 0) {
    const detail = blocking
      .map((q) => `#${q.number}：${flatText(q.question)}`)
      .join(t("；", "; "));
    inactiveReasons.push(
      t(
        `还有 ${blocking.length} 个必须回答的问题（${detail}）；答了才会写进世界。`,
        `${blocking.length} required question(s) still need an answer (${detail}); answers will be written into the world once given.`,
      ),
    );
  }
  for (const u of unsettled) {
    const label = u.name ? flatText(u.name) : u.key;
    inactiveReasons.push(
      t(
        `没有收下「${label}」：${flatText(u.reason)}`,
        `Not accepted "${label}": ${flatText(u.reason)}`,
      ),
    );
  }

  const allReady = canOpen && inactiveReasons.length === 0;
  const statusLines: string[] = [];
  if (allReady) {
    statusLines.push(t("现在可以玩了。", "Ready to play now."));
  } else if (canOpen) {
    statusLines.push(
      t(
        "可以开局，但还有没生效的内容：",
        "You can start playing, though some parts are not active yet:",
      ),
      ...inactiveReasons.map((r) => `  - ${r}`),
    );
  } else {
    statusLines.push(
      t("还不能开局：", "Cannot start playing yet:"),
      ...cantOpenReasons.map((r) => `  - ${r}`),
    );
    if (inactiveReasons.length > 0) {
      statusLines.push(
        t("另外还有没生效的内容：", "Also not active yet:"),
        ...inactiveReasons.map((r) => `  - ${r}`),
      );
    }
  }

  const needsOrganize =
    hasRecord &&
    !tableDiag.hasInactivePassedPlugin &&
    (ideaModified ||
      unorganized > 0 ||
      unsettled.length > 0 ||
      pluginsChanged ||
      (!hasBlocking && record.start !== undefined && !inspection));

  return {
    isPlugin: false,
    canOpen,
    allReady,
    statusLines,
    nPend,
    nUntr,
    nMiss,
    hasBlocking,
    needsOrganize,
    hasRecord,
    hasErrors,
  };
}

/**
 * Formats the primary next command (plus `covel play` whenever the world can open,
 * and `<模型>` note on its own line when needed). Shared by section 6 of `covel create`
 * and post-confirm output of `covel create` / `covel rules`.
 */
export function formatNextStepLines(opts: {
  readonly readiness: WorldReadinessSummary;
  readonly record?: CreateRecord;
  readonly commands?: CommandFormatOptions;
  readonly lang: PlainLanguage;
  readonly includeChoiceDetails?: boolean;
  readonly packageChanged?: boolean;
}): string[] {
  const { readiness, record, commands, lang } = opts;
  const t = (zh: string, en: string) => say(lang, zh, en);
  const lines: string[] = [];
  const dir = quoteShellArg(commands?.dir ?? "<dir>");
  const withFlags = (commands?.withDirs ?? [])
    .map((d) => ` --with ${quoteShellArg(d)}`)
    .join("");
  const configFlag = commands?.configPath
    ? ` --config ${quoteShellArg(commands.configPath)}`
    : "";
  const unknownModel = commands?.modelSlot === undefined;
  const modelFlag = ` --model ${unknownModel ? t("<模型>", "<model>") : quoteShellArg(commands!.modelSlot!, false)}`;
  const createCmd = `covel create ${dir}${withFlags}${modelFlag}${configFlag}`;
  const rulesModelCmd = `covel rules ${dir}${withFlags}${modelFlag}${configFlag}`;
  const rulesConfirmCmd = `covel rules ${dir}${withFlags} --confirm all${configFlag}`;
  const playCmd = `covel play ${dir}${withFlags}${configFlag}`;
  const checkCmd = `covel check ${dir}${withFlags}`;
  let usedModelFlag = false;
  let emittedPlay = false;

  const pushChoiceLines = () => {
    usedModelFlag = true;
    lines.push(
      opts.includeChoiceDetails
        ? t(
            `处理问题或补充并继续整理：${createCmd}`,
            `Handle questions/suggestions and re-organize: ${createCmd}`,
          )
        : t(`下一步：${createCmd}`, `Next: ${createCmd}`),
    );
    lines.push(
      t(
        '直接运行会在终端逐条问；也可以在后面加参数：--answer "编号=回答"、--keep 编号、--drop 编号、--defaults（问题都按建议）。',
        'Run as-is to answer interactively in the terminal, or append: --answer "<n>=<answer>", --keep <n>, --drop <n>, --defaults (use suggested answers).',
      ),
    );
  };

  if (readiness.isPlugin) {
    if (readiness.hasErrors) {
      lines.push(
        t(
          `下一步：先修好上面的问题，再运行 ${checkCmd}`,
          `Next: fix the error(s) above, then run ${checkCmd}`,
        ),
      );
    } else if (readiness.nPend > 0) {
      lines.push(t(`下一步：${rulesConfirmCmd}`, `Next: ${rulesConfirmCmd}`));
    } else if (readiness.nUntr > 0 || readiness.nMiss > 0) {
      usedModelFlag = true;
      lines.push(t(`下一步：${rulesModelCmd}`, `Next: ${rulesModelCmd}`));
    } else {
      lines.push(
        t(
          `下一步：在玩世界时加上 --with ${dir}`,
          `Next: pass --with ${dir} when playing a world`,
        ),
      );
    }
  } else if (readiness.needsOrganize) {
    usedModelFlag = true;
    lines.push(
      opts.includeChoiceDetails
        ? t(`继续整理：${createCmd}`, `Organize now: ${createCmd}`)
        : t(`下一步：${createCmd}`, `Next: ${createCmd}`),
    );
  } else if (readiness.hasBlocking && record) {
    pushChoiceLines();
  } else if (!readiness.canOpen) {
    if (readiness.hasRecord) {
      usedModelFlag = true;
      lines.push(
        opts.includeChoiceDetails
          ? t(`继续整理：${createCmd}`, `Organize now: ${createCmd}`)
          : t(`下一步：${createCmd}`, `Next: ${createCmd}`),
      );
    } else {
      lines.push(
        t(
          `下一步：先修好上面的问题，再运行 ${checkCmd}`,
          `Next: fix the error(s) above, then run ${checkCmd}`,
        ),
      );
    }
  } else if (opts.includeChoiceDetails) {
    const hasChoices = Boolean(
      record && (record.questions.length > 0 || record.suggestions.length > 0),
    );
    if (hasChoices) pushChoiceLines();
    if (readiness.nPend > 0) {
      lines.push(
        t(
          `确认规则与效果：${rulesConfirmCmd}`,
          `Confirm rules and effects: ${rulesConfirmCmd}`,
        ),
      );
      lines.push(
        t(
          "如果某条译得不对，请把 idea.md 里那句话写得更明白（写出名字，不用“他”），再整理一次。",
          'If a translation looks wrong, clarify that sentence in idea.md (use exact names instead of pronouns like "he/she") and re-organize.',
        ),
      );
    } else if (readiness.nUntr > 0) {
      usedModelFlag = true;
      lines.push(
        t(
          `翻译规则与效果：${rulesModelCmd}`,
          `Translate rules and effects: ${rulesModelCmd}`,
        ),
      );
    }
    if (readiness.nMiss > 0) {
      usedModelFlag = true;
      const fixCmd = readiness.hasRecord ? createCmd : rulesModelCmd;
      lines.push(
        t(
          `有句子没看懂，请改写 idea.md 中对应的句子后再整理：${fixCmd}`,
          `Some sentences could not be understood; clarify them in idea.md and re-organize: ${fixCmd}`,
        ),
      );
    } else if (!hasChoices && readiness.nPend === 0 && readiness.nUntr === 0) {
      emittedPlay = true;
      lines.push(t(`开始试玩：${playCmd}`, `Play now: ${playCmd}`));
    }
  } else if (readiness.nPend > 0) {
    lines.push(t(`下一步：${rulesConfirmCmd}`, `Next: ${rulesConfirmCmd}`));
  } else if (readiness.nUntr > 0) {
    usedModelFlag = true;
    lines.push(t(`下一步：${rulesModelCmd}`, `Next: ${rulesModelCmd}`));
  } else if (readiness.nMiss > 0) {
    usedModelFlag = true;
    const fixCmd = readiness.hasRecord ? createCmd : rulesModelCmd;
    lines.push(t(`下一步：${fixCmd}`, `Next: ${fixCmd}`));
  } else {
    emittedPlay = true;
    lines.push(t(`下一步：${playCmd}`, `Next: ${playCmd}`));
  }

  if (unknownModel && usedModelFlag) {
    lines.push(modelSlotNote(lang));
  }

  if (readiness.canOpen && !emittedPlay) {
    lines.push(t(`也可以先试玩：${playCmd}`, `Or play now: ${playCmd}`));
  }

  if (opts.packageChanged) {
    lines.push(
      t(
        "提示：这个世界改过了。以前没玩完的存档还想接着玩，就先把旧目录复制一份；新的要从头开一局。",
        "Note: This world changed. To finish an older save, copy the old folder first; start a new game for the updated world.",
      ),
    );
  }

  return lines;
}

/** Renders the complete 6-part author checklist in the author's language. */
export function formatCreateListing(options: CreateListingOptions): string {
  const { idea, record, ruleInspection } = options;
  const lang = pickPlainLanguage(record.world.language, idea);
  const t = (zh: string, en: string) => say(lang, zh, en);
  const paragraphs = splitIdea(idea);
  const unorganized = countUnorganizedParagraphs(paragraphs, record);

  const paraNumByText = new Map<string, number>();
  for (const p of paragraphs) {
    if (!paraNumByText.has(p.text)) paraNumByText.set(p.text, p.index);
  }
  const labeler = createItemLabeler(record.items, paraNumByText, lang);
  const shownQuotes = new Set<string>();
  const formatQuote = (from: readonly string[]): string => {
    const parts = from.map((q) => {
      const n = paraNumByText.get(q);
      if (n !== undefined && shownQuotes.has(q)) {
        return t(`[${n}]（见上）`, `[${n}] (see above)`);
      }
      shownQuotes.add(q);
      return n !== undefined ? `[${n}] ${flatText(q)}` : flatText(q);
    });
    return t(`原话：${parts.join("；")}`, `Source: ${parts.join("; ")}`);
  };

  const usedQuotes = new Set<string>([
    ...record.items.flatMap((e) => e.from),
    ...(record.start?.from ?? []),
  ]);
  const unused = paragraphs.filter(
    (p) => !p.heading && !usedQuotes.has(p.text),
  );

  const pluginTypes: readonly TypeItem[] = options.pluginTypes
    ? options.pluginTypes
    : ruleInspection
      ? [...ruleInspection.library.items.values()].filter(
          (i): i is TypeItem => i.type === "type",
        )
      : [];

  const readiness = assessWorldReadiness(
    {
      inspection: ruleInspection,
      withPackages: options.withPackages,
      record,
      itemLabel: labeler.labelById,
      ideaModified: options.ideaModified === true,
      unorganizedParagraphs: unorganized,
    },
    lang,
  );

  const section = (zh: string, en: string, body: readonly string[]) =>
    [t(zh, en), ...body].join("\n");

  return [
    section(
      "1. 还差什么才能玩",
      "1. What is still needed to play",
      readiness.statusLines.map((line) => `  ${line}`),
    ),
    section(
      `2. 世界内容（${flatText(record.world.name)}）`,
      `2. World contents (${flatText(record.world.name)})`,
      buildWorldSection(record, labeler, formatQuote, pluginTypes, lang),
    ),
    section(
      "3. 没用到的段落",
      "3. Unused paragraphs",
      unused.length === 0
        ? [t("  （无）", "  (none)")]
        : unused.map((p) => `  [${p.index}] ${flatText(p.text)}`),
    ),
    section(
      "4. 问题与补充",
      "4. Questions & suggestions",
      buildQuestionsAndSuggestions(record, lang),
    ),
    section(
      "5. 规则与效果译文",
      "5. Translated rules & effects",
      buildRulesSection(record, ruleInspection, lang),
    ),
    section(
      "6. 下一步",
      "6. Next steps",
      formatNextStepLines({
        readiness,
        record,
        commands: options.commands,
        lang,
        includeChoiceDetails: true,
        packageChanged: options.packageChanged === true,
      }).map((line) => `  ${line}`),
    ),
  ].join("\n\n");
}

interface ItemLabeler {
  readonly labelById: (id: string) => string;
  readonly labelItem: (entry: RecordedItem) => string;
  readonly holderLabel: (holder: string) => string;
}

/** Disambiguates same-name items progressively by place, then source paragraph, then ordinal. */
function createItemLabeler(
  items: readonly RecordedItem[],
  paraNumByText: ReadonlyMap<string, number>,
  lang: PlainLanguage,
): ItemLabeler {
  const t = (zh: string, en: string) => say(lang, zh, en);
  const byId = new Map<string, RecordedItem>();
  const rawName = (entry: RecordedItem): string =>
    typeof entry.item.name === "string" && entry.item.name.trim()
      ? flatText(entry.item.name)
      : typeof entry.item.id === "string"
        ? entry.item.id
        : "";
  for (const entry of items) {
    if (typeof entry.item.id === "string") byId.set(entry.item.id, entry);
  }
  const placeNameOf = (id: string): string | undefined => {
    const found = byId.get(id);
    return found ? rawName(found) : undefined;
  };
  const placeTagOf = (entry: RecordedItem): string | undefined => {
    if (entry.item.type === "character" && typeof entry.item.at === "string") {
      return placeNameOf(entry.item.at);
    }
    if (entry.item.type === "thing" && isRecord(entry.item.stock)) {
      const first = Object.keys(entry.item.stock)[0];
      return !first
        ? undefined
        : first === PLAYER
          ? t("玩家", "player")
          : placeNameOf(first);
    }
    return undefined;
  };
  const sourceTagOf = (entry: RecordedItem): string | undefined => {
    const first = entry.from[0];
    if (!first) return undefined;
    const paraNum = paraNumByText.get(first);
    return paraNum !== undefined
      ? t(`第 ${paraNum} 段`, `paragraph ${paraNum}`)
      : t(
          `来源「${flatText(first).slice(0, 16)}」`,
          `from "${flatText(first).slice(0, 16)}"`,
        );
  };
  const formatTagged = (name: string, tags: readonly string[]): string =>
    tags.length === 0
      ? name
      : t(`${name}（${tags.join("，")}）`, `${name} (${tags.join(", ")})`);

  const labelMap = new Map<RecordedItem, string>();
  const nonRules = items.filter((e) => e.item.type !== "rule");
  for (const [name, group] of groupBy(nonRules, rawName)) {
    if (group.length === 1) {
      labelMap.set(group[0]!, name);
      continue;
    }
    const step1 = group.map((entry) => {
      const place = placeTagOf(entry);
      const src = sourceTagOf(entry);
      return { entry, place, src, tags: place ? [place] : src ? [src] : [] };
    });
    const by1 = groupBy(step1, (x) => formatTagged(name, x.tags));
    const step2 = step1.map((x) =>
      (by1.get(formatTagged(name, x.tags))?.length ?? 0) > 1 && x.place && x.src
        ? { ...x, tags: [x.place, x.src] }
        : x,
    );
    const by2 = groupBy(step2, (x) => formatTagged(name, x.tags));
    const ordinals = new Map<string, number>();
    for (const x of step2) {
      const key = formatTagged(name, x.tags);
      if ((by2.get(key)?.length ?? 0) <= 1) {
        labelMap.set(x.entry, key);
      } else {
        const ord = (ordinals.get(key) ?? 0) + 1;
        ordinals.set(key, ord);
        labelMap.set(x.entry, formatTagged(name, [...x.tags, `#${ord}`]));
      }
    }
  }

  const labelItem = (e: RecordedItem): string => labelMap.get(e) ?? rawName(e);
  const labelById = (id: string): string => {
    const found = byId.get(id);
    return found ? labelItem(found) : id;
  };
  const holderLabel = (holder: string): string =>
    holder === PLAYER ? t("玩家", "player") : labelById(holder);
  return { labelById, labelItem, holderLabel };
}

function groupBy<T>(
  list: readonly T[],
  keyOf: (item: T) => string,
): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const item of list) {
    const k = keyOf(item);
    const group = map.get(k);
    if (group) group.push(item);
    else map.set(k, [item]);
  }
  return map;
}

function buildWorldSection(
  record: CreateRecord,
  labeler: ItemLabeler,
  formatQuote: (from: readonly string[]) => string,
  pluginTypes: readonly TypeItem[],
  lang: PlainLanguage,
): string[] {
  const t = (zh: string, en: string) => say(lang, zh, en);
  const startQuote = record.start ? formatQuote(record.start.from) : "";
  const lines: string[] = [
    record.start
      ? t(
          `  起点：${labeler.labelById(record.start.item)}（${startQuote}）`,
          `  Start: ${labeler.labelById(record.start.item)} (${startQuote})`,
        )
      : t("  起点：未定", "  Start: not set yet"),
  ];

  const grouped = groupBy(record.items, (e) => {
    if (e.item.secret === true) return "secret";
    const type = String(e.item.type);
    return type === "place" ||
      type === "character" ||
      type === "note" ||
      type === "state" ||
      type === "thing" ||
      type === "rule"
      ? type
      : "goal";
  });
  const bucket = (k: string) => grouped.get(k) ?? [];

  const descOf = (e: RecordedItem) =>
    typeof e.item.text === "string" && e.item.text.trim()
      ? ` — ${flatText(e.item.text)}`
      : "";
  const pushGroup = (
    zh: string,
    en: string,
    entries: readonly RecordedItem[],
    fmt: (e: RecordedItem) => string,
  ) => {
    if (entries.length === 0) return;
    lines.push(t(`  ${zh}`, `  ${en}`));
    for (const e of entries) {
      lines.push(`    - ${fmt(e)} | ${formatQuote(e.from)}`);
    }
  };
  const prose = (e: RecordedItem, tag = "") =>
    `${labeler.labelItem(e)}${tag}${descOf(e)}`;

  const resolvePluginType = (rawType: string): TypeItem | undefined => {
    const found = findType(pluginTypes, rawType, record.world.id);
    return found.ok ? found.type : undefined;
  };
  const playableCount = record.items.filter(
    (e) =>
      e.item.type === "character" &&
      e.item.playable === true &&
      e.item.secret !== true,
  ).length;
  const playableTag =
    playableCount === 1
      ? t("主角", "main character")
      : t("可选主角", "playable character");

  pushGroup("地点：", "Places:", bucket("place"), (e) => prose(e));
  pushGroup("人物：", "Characters:", bucket("character"), (e) => {
    const tags: string[] = [];
    if (typeof e.item.at === "string" && e.item.at.trim()) {
      const atName = labeler.labelById(e.item.at.trim());
      tags.push(t(`在 ${atName}`, `at ${atName}`));
    }
    if (e.item.playable === true) tags.push(playableTag);
    return prose(e, tags.length > 0 ? ` [${tags.join(t("，", ", "))}]` : "");
  });
  pushGroup("资料：", "Notes:", bucket("note"), (e) => prose(e));
  pushGroup("会变的东西：", "States:", bucket("state"), (e) =>
    formatStateSummary(e, labeler, lang),
  );
  pushGroup("开局物品：", "Starting things:", bucket("thing"), (e) =>
    formatThingSummary(e, labeler, lang),
  );
  pushGroup("玩家要做什么：", "Player goals & tables:", bucket("goal"), (e) =>
    formatTableItemSummary(e, labeler, resolvePluginType, lang, true),
  );
  pushGroup("秘密：", "Secrets:", bucket("secret"), (e) =>
    formatSecretSummary(e, labeler, resolvePluginType, lang),
  );
  pushGroup("规则句子：", "Rules:", bucket("rule"), (e) =>
    typeof e.item.text === "string" ? flatText(e.item.text) : "",
  );
  return lines;
}

function formatStateSummary(
  entry: RecordedItem,
  labeler: ItemLabeler,
  lang: PlainLanguage,
): string {
  const t = (zh: string, en: string) => say(lang, zh, en);
  const it = entry.item;
  const parts: string[] = [];
  if (it.value !== undefined && it.value !== null) {
    parts.push(
      t(
        `开局：${plainVal(it.value, lang)}`,
        `starts: ${plainVal(it.value, lang)}`,
      ),
    );
  }
  if (typeof it.min === "number" || typeof it.max === "number") {
    const range = `${typeof it.min === "number" ? it.min : ""}..${typeof it.max === "number" ? it.max : ""}`;
    parts.push(t(`范围 ${range}`, `range ${range}`));
  }
  if (Array.isArray(it.options) && it.options.length > 0) {
    const opts = it.options.map((v) => plainVal(v, lang)).join(t("、", ", "));
    parts.push(t(`可选 ${opts}`, `options: ${opts}`));
  }
  if (it.each === "character") parts.push(t("每人各一份", "per character"));
  if (it.by === "owner")
    parts.push(t("只有规则能改", "only rules can change it"));
  if (typeof it.rule === "string" && it.rule.trim())
    parts.push(flatText(it.rule));
  return parts.length > 0
    ? `${labeler.labelItem(entry)}${t(`（${parts.join("，")}）`, ` (${parts.join("; ")})`)}`
    : labeler.labelItem(entry);
}

function formatThingSummary(
  entry: RecordedItem,
  labeler: ItemLabeler,
  lang: PlainLanguage,
): string {
  const t = (zh: string, en: string) => say(lang, zh, en);
  const it = entry.item;
  const stockParts = isRecord(it.stock)
    ? Object.entries(it.stock).map(([holder, count]) =>
        t(
          `${labeler.holderLabel(holder)} ×${String(count)}`,
          `${labeler.holderLabel(holder)} x${String(count)}`,
        ),
      )
    : [];
  const stockText =
    stockParts.length > 0
      ? stockParts.join(t("，", ", "))
      : t("开局无人持有", "unheld at start");
  const lockText =
    it.by === "owner"
      ? t("，只有规则能让它换手", ", only rules can transfer it")
      : "";
  const desc =
    typeof it.text === "string" && it.text.trim()
      ? ` — ${flatText(it.text)}`
      : "";
  return t(
    `${labeler.labelItem(entry)}（${stockText}${lockText}）${desc}`,
    `${labeler.labelItem(entry)} (${stockText}${lockText})${desc}`,
  );
}

function joinDetails(parts: readonly string[], lang: PlainLanguage): string {
  let out = "";
  for (const part of parts) {
    if (!part) continue;
    if (!out) {
      out = part;
    } else if (/[。！？.!?]$/.test(out)) {
      out += lang === "zh" ? part : ` ${part}`;
    } else {
      out += say(lang, "；", "; ") + part;
    }
  }
  return out;
}

function formatTableItemSummary(
  entry: RecordedItem,
  labeler: ItemLabeler,
  resolvePluginType: (rawType: string) => TypeItem | undefined,
  lang: PlainLanguage,
  includeTypePrefix = false,
): string {
  const t = (zh: string, en: string) => say(lang, zh, en);
  const it = entry.item;
  const rawType = typeof it.type === "string" ? it.type.trim() : "";
  const typeItem = resolvePluginType(rawType);
  const ignore = new Set([
    "type",
    "id",
    "name",
    "text",
    "secret",
    "about",
    "keys",
  ]);
  const descParts: string[] = [];
  const eventParts: string[] = [];
  const effectParts: string[] = [];
  const otherParts: string[] = [];
  if (typeof it.text === "string" && it.text.trim())
    descParts.push(flatText(it.text));
  for (const [k, v] of Object.entries(it)) {
    if (ignore.has(k)) continue;
    const spec = typeItem?.fields[k];
    if (spec?.means === "event") {
      if (Array.isArray(v)) {
        eventParts.push(
          t(
            `依次要发生：${v.map((x) => plainVal(x, lang)).join(" → ")}`,
            `In order: ${v.map((x) => plainVal(x, lang)).join(" -> ")}`,
          ),
        );
      } else {
        eventParts.push(
          t(
            `要发生：${plainVal(v, lang)}`,
            `Must happen: ${plainVal(v, lang)}`,
          ),
        );
      }
    } else if (spec?.means === "effect") {
      effectParts.push(
        t(`做到以后：${plainVal(v, lang)}`, `Once done: ${plainVal(v, lang)}`),
      );
    } else {
      otherParts.push(
        Array.isArray(v)
          ? `${k}${t("：", ": ")}${v.map((x) => plainVal(x, lang)).join(t(" → ", " -> "))}`
          : `${k}${t("：", ": ")}${plainVal(v, lang)}`,
      );
    }
  }
  const details = [...descParts, ...eventParts, ...effectParts, ...otherParts];
  const prefix =
    includeTypePrefix && typeItem
      ? `${flatText(typeItem.name)}${t("：", ": ")}`
      : "";
  const title = `${prefix}${labeler.labelItem(entry)}`;
  return details.length > 0
    ? `${title} — ${joinDetails(details, lang)}`
    : title;
}

function formatSecretSummary(
  entry: RecordedItem,
  labeler: ItemLabeler,
  resolvePluginType: (rawType: string) => TypeItem | undefined,
  lang: PlainLanguage,
): string {
  const type = typeof entry.item.type === "string" ? entry.item.type : "note";
  const kindZh: Record<string, string> = {
    note: "资料",
    character: "人物",
    place: "地点",
    thing: "物品",
    state: "状态",
    rule: "规则",
  };
  const typeItem = resolvePluginType(type);
  const typeLabel = typeItem
    ? flatText(typeItem.name)
    : lang === "zh"
      ? (kindZh[type] ?? type)
      : type;
  const label = `[${typeLabel}] `;
  if (type === "rule") {
    return `${label}${typeof entry.item.text === "string" ? flatText(entry.item.text) : ""}`;
  }
  if (type === "thing")
    return `${label}${formatThingSummary(entry, labeler, lang)}`;
  if (type === "state")
    return `${label}${formatStateSummary(entry, labeler, lang)}`;
  if (type !== "note" && type !== "character" && type !== "place") {
    return `${label}${formatTableItemSummary(entry, labeler, resolvePluginType, lang)}`;
  }
  const desc =
    typeof entry.item.text === "string" && entry.item.text.trim()
      ? ` — ${flatText(entry.item.text)}`
      : "";
  return `${label}${labeler.labelItem(entry)}${desc}`;
}

function buildQuestionsAndSuggestions(
  record: CreateRecord,
  lang: PlainLanguage,
): string[] {
  const t = (zh: string, en: string) => say(lang, zh, en);
  const lines: string[] = [];
  const sortedQ = [...record.questions].sort(
    (a, b) =>
      Number(Boolean(b.blocking)) - Number(Boolean(a.blocking)) ||
      a.number - b.number,
  );
  if (sortedQ.length > 0) {
    lines.push(t("  问题：", "  Questions:"));
    for (const q of sortedQ) {
      const req = q.blocking ? t(" [必答]", " [required]") : "";
      lines.push(`    #${q.number}${req} ${flatText(q.question)}`);
      lines.push(
        t(`      原因：${flatText(q.why)}`, `      Why: ${flatText(q.why)}`),
      );
      lines.push(
        t(
          `      建议：${flatText(q.suggest)}`,
          `      Suggested: ${flatText(q.suggest)}`,
        ),
      );
    }
  }
  if (record.suggestions.length > 0) {
    lines.push(t("  补充：", "  Suggestions:"));
    for (const s of record.suggestions) {
      lines.push(`    #${s.number} ${flatText(s.title)}`);
      lines.push(
        t(
          `      内容：${flatText(s.text)}`,
          `      Addition: ${flatText(s.text)}`,
        ),
      );
      lines.push(
        t(`      原因：${flatText(s.why)}`, `      Why: ${flatText(s.why)}`),
      );
    }
  }
  return lines.length > 0
    ? lines
    : [t("  （无待处理的问题或补充）", "  (no open questions or suggestions)")];
}

function buildRulesSection(
  record: CreateRecord,
  inspection: RuleLockInspection | undefined,
  lang: PlainLanguage,
): string[] {
  const hasBlocking = record.questions.some((q) => q.blocking === true);
  if (hasBlocking || !record.start) {
    return [
      say(
        lang,
        "  （先答完必答问题把世界整理出来，再翻译规则与效果）",
        "  (answer required questions first; rules and effects are translated once the world is ready)",
      ),
    ];
  }
  if (!inspection) {
    return [say(lang, "  （尚无规则或效果）", "  (no rules or effects)")];
  }
  return formatRuleListing(inspection, lang)
    .split("\n")
    .map((line) => `  ${line}`);
}

function plainVal(value: Json, lang: PlainLanguage): string {
  if (value === null) return say(lang, "空", "empty");
  if (typeof value === "boolean")
    return say(lang, value ? "成立" : "不成立", value ? "yes" : "no");
  if (typeof value === "string") return flatText(value);
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) {
    return `[${value.map((v) => plainVal(v, lang)).join(say(lang, "、", ", "))}]`;
  }
  return `{${Object.entries(value)
    .map(([k, v]) => `${k}: ${plainVal(v, lang)}`)
    .join(say(lang, "，", ", "))}}`;
}
