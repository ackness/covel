/**
 * Pure state-to-result planners for extension consent, mid-game additions,
 * plain-language addition summaries, removal, and export. `game.ts` handles
 * queuing, settling, and log writes.
 */
import {
  describeItemEffect,
  problemKey,
  resolveGameLibraries,
  trustedExecutorPackages,
  type AgreeChoices,
  type AgreeResult,
  type PendingConsent,
  type ReplaceConflict,
  type ResolvedGameLibraries,
} from "./consent.js";
import { say } from "./create/choices.js";
import { validateCombinedMine } from "./create/extend.js";
import {
  findType,
  normalizeSentence,
  type AssembledLibrary,
  type PreparedCode,
  type ResolvedReplacement,
} from "./items/index.js";
import {
  buildMineFiles,
  findDependentAdditions,
  loadMineFromAdditions,
  verifyExportedMine,
  type DependentAddition,
} from "./mine.js";
import { isPackageId } from "./refs.js";
import {
  collectOriginalSentences,
  createPlayerNameIndex,
  createSecretMatcher,
  describeRuleItems,
  flatText,
  labelPlayerItem,
  type PlainLanguage,
  type PlayerNameIndex,
  type SecretMatcher,
} from "./rules/describe.js";
import { cmpRef, type GameState } from "./state/index.js";
import {
  MINE,
  PLAYER,
  SESSION,
  type Addition,
  type Json,
  type Library,
  type LoadedPackage,
  type LogEvent,
  type PackageFiles,
  type RuleItem,
  type RuleLock,
  type StoryPackage,
  type TypeItem,
} from "./types.js";
import { isRecord, sameJson } from "./values.js";

export type PackagesLogEvent = Extract<LogEvent, { type: "packages" }>;

export interface PendingAddition {
  readonly revision: string;
  readonly addition: Addition;
  /** Plain-language summary of newly added items and self-contained rules. */
  readonly added: readonly string[];
  /** Combined consent manifest for `mine` and any active plugin affected by this addition. */
  readonly pending: PendingConsent;
}

export type ProposeAdditionResult =
  | { readonly ok: true; readonly proposal: PendingAddition }
  | {
      readonly ok: false;
      readonly reason: "unsettled" | "cannot" | "error";
      readonly message: string;
    };

export type AgreeAdditionResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: "stale" | "unsettled" | "invalid";
      readonly proposal?: PendingAddition;
      readonly message: string;
    }
  | {
      /** Submit the same proposal again with a pick for each of these. */
      readonly ok: false;
      readonly reason: "conflict";
      readonly conflicts: readonly ReplaceConflict[];
      readonly message: string;
    };

export type RemoveAdditionResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: "unsettled" | "not_found" | "depended_on";
      readonly dependents?: readonly DependentAddition[];
      readonly message: string;
    };

export type ExportMineResult =
  | { readonly ok: true; readonly id: string; readonly files: PackageFiles }
  | { readonly ok: false; readonly error: string };

/** Snapshot of live game inputs passed from `game.ts` into pure planners. */
export interface GamePlanContext {
  readonly state: GameState;
  readonly revision: string;
  readonly worldId: string;
  readonly exportLang?: string;
  readonly language: string;
  readonly plainLang: PlainLanguage;
  readonly hostCalls?: number;
  readonly gamePackages: readonly LoadedPackage[];
  readonly knownPkgIds: ReadonlySet<string>;
  readonly activeLibrary: Library;
  readonly activeReplacements: ResolvedGameLibraries["active"]["replacements"];
  readonly otherActivePackages: readonly LoadedPackage[];
  readonly pluginTypes: readonly TypeItem[];
  readonly currentPending: PendingConsent;
  readonly lastProposal?: PendingAddition;
  readonly preparedCode: PreparedCode;
  readonly packagesWithMine: (
    mineList: readonly Addition[],
  ) => readonly LoadedPackage[];
}

export const clonePending = (pending: PendingConsent): PendingConsent =>
  structuredClone(pending);

export const sameStoryPackages = (
  a: readonly StoryPackage[],
  b: readonly StoryPackage[],
): boolean =>
  a.length === b.length &&
  a.every((p, i) => p.id === b[i]!.id && p.rules === b[i]!.rules);

/** Snapshot of active packages for a story event, marking those that carry triggers, types, active effects, or runtimes. */
export function recordStoryPackages(lib: Library): StoryPackage[] {
  const withRules = new Set<string>();
  for (const rt of lib.runtimes.values()) withRules.add(rt.package);
  // lib.triggers includes both authored triggers and derived item-step triggers.
  for (const trigger of lib.triggers.values()) withRules.add(trigger.package);
  for (const item of lib.items.values()) {
    if (
      item.type === "type" ||
      (item.type === "other" &&
        item.effects !== undefined &&
        Object.keys(item.effects).length > 0)
    ) {
      withRules.add(item.package);
    }
  }
  return lib.packages
    .map((p) => p.id)
    .sort(cmpRef)
    .map((id): StoryPackage =>
      withRules.has(id) ? { id, rules: true } : { id },
    );
}

export const unsettledMessage = (
  lang: PlainLanguage,
  zhAction: string,
  enAction: string,
): string =>
  say(
    lang,
    `上一回合还没结算完，请先继续游戏或使用 /undo 后再${zhAction}。`,
    `The previous turn is not settled yet; continue playing or undo before ${enAction}.`,
  );

function pickChosenPackages(
  manifest: PendingConsent,
  choices: AgreeChoices | undefined,
  defaultIds: readonly string[],
): string[] {
  const manifestIds = new Set(manifest.packages.map((p) => p.id));
  return choices?.packages !== undefined
    ? [...new Set(choices.packages.filter((pid) => manifestIds.has(pid)))]
    : defaultIds.filter((pid) => manifestIds.has(pid));
}

export type PlannedConsentCommit =
  | { readonly ok: true; readonly noop: true }
  | {
      readonly ok: true;
      readonly noop: false;
      readonly event: PackagesLogEvent;
      readonly finalRes: ResolvedGameLibraries;
    }
  | {
      readonly ok: false;
      readonly reason: "stale" | "conflict";
      readonly pending: PendingConsent;
      readonly message: string;
    };

/** Shared consent + replacement-conflict planning for both `agree` and `agreeAddition`. */
function planConsentCommit(
  ctx: GamePlanContext,
  params: {
    readonly packagesForSim: readonly LoadedPackage[];
    readonly manifest: PendingConsent;
    readonly chosenPkgIds: readonly string[];
    readonly choices?: AgreeChoices;
    readonly nextMine: readonly Addition[];
    readonly isAddingMine?: boolean;
  },
): PlannedConsentCommit {
  const {
    packagesForSim,
    manifest,
    chosenPkgIds,
    choices,
    nextMine,
    isAddingMine = false,
  } = params;
  const { state, revision, language, preparedCode, hostCalls } = ctx;
  const manifestById = new Map(manifest.packages.map((p) => [p.id, p]));
  const prevAgreed = state.packages?.agreed ?? {};
  const prevReplacing = state.packages?.replacing ?? {};
  const nextAgreed: Record<string, readonly string[]> = { ...prevAgreed };
  for (const pid of chosenPkgIds) {
    // Union new keys onto previously agreed keys so earlier turns' panels
    // and buttons remain valid and reverting a change does not re-ask.
    const existing = Object.hasOwn(prevAgreed, pid) ? prevAgreed[pid]! : [];
    nextAgreed[pid] = [
      ...new Set([
        ...existing,
        ...manifestById.get(pid)!.items.map((i) => i.key),
      ]),
    ];
  }
  const candidateReplacing: Record<string, string> = {
    ...prevReplacing,
    ...choices?.replacing,
  };

  const sim = resolveGameLibraries({
    packages: packagesForSim,
    preparedCode,
    brought: state.packages?.brought,
    agreed: nextAgreed,
    replacing: candidateReplacing,
    revision,
    language,
    hostCalls,
  });

  // Keep already-satisfied chosen packages in a returned manifest so
  // re-submitting the same choices does not silently drop them.
  const stillPending = new Set(sim.pending.packages.map((p) => p.id));
  const toReview = (conflicts: PendingConsent["conflicts"]) =>
    clonePending({
      ...sim.pending,
      packages: [
        ...sim.pending.packages,
        ...chosenPkgIds
          .filter((pid) => !stillPending.has(pid))
          .map((pid) => manifestById.get(pid)!),
      ].sort((a, b) => cmpRef(a.id, b.id)),
      conflicts,
    });

  // Every chosen package (and `mine` when adding) must have its effective keys covered by what the player saw.
  const required = isAddingMine
    ? [...new Set([...chosenPkgIds, MINE])]
    : chosenPkgIds;
  const missingConsent = required.find((pid) => stillPending.has(pid));
  if (missingConsent !== undefined) {
    return {
      ok: false,
      reason: "stale",
      pending: toReview(sim.pending.conflicts),
      message: `Pending consent for "${missingConsent}" changed; review the updated manifest before agreeing.`,
    };
  }

  // Only packages this choice really enables (or newly added `mine` replacements) can clash.
  const activeBefore = new Set(ctx.activeLibrary.packages.map((p) => p.id));
  const mineReplacedBefore = new Set(
    [...ctx.activeReplacements.entries()]
      .filter(([, list]) => list.some((r) => r.package === MINE))
      .map(([target]) => target),
  );
  const nextReplacing: Record<string, string> = { ...prevReplacing };
  // An active extension's manifest only lists what it newly runs, never the
  // rules it replaces, so agreeing to it is no reason to switch one.
  const listsReplacements = (pid: string) =>
    chosenPkgIds.includes(pid) && (pid === MINE || !activeBefore.has(pid));
  const undecided: ReplaceConflict[] = [];
  for (const [target, candidates] of sim.active.replacements) {
    const candIds = candidates.map((c) => c.package);
    const picked =
      choices?.replacing && Object.hasOwn(choices.replacing, target)
        ? choices.replacing[target]
        : undefined;
    const newMineReplacement =
      isAddingMine && candIds.includes(MINE) && !mineReplacedBefore.has(target);
    if (picked !== undefined && candIds.includes(picked)) {
      nextReplacing[target] = picked;
    } else if (candIds.length === 1) {
      // Preserve a prior choice for an uninstalled extension rather than letting another silently take over.
      if (
        !Object.hasOwn(nextReplacing, target) ||
        listsReplacements(candIds[0]!) ||
        newMineReplacement
      ) {
        nextReplacing[target] = candIds[0]!;
      }
    } else if (
      candIds.some((pid) => !activeBefore.has(pid)) ||
      newMineReplacement
    ) {
      const conflict = sim.describeConflict(target, candidates);
      if (conflict) undecided.push(conflict);
    }
  }
  if (undecided.length > 0) {
    return {
      ok: false,
      reason: "conflict",
      pending: toReview(undecided),
      message: `Choose one extension for each replaced rule: ${undecided.map((c) => `"${c.target}" (${c.options.map((o) => o.package).join(", ")})`).join("; ")}.`,
    };
  }

  const finalRes = sameJson(nextReplacing, candidateReplacing)
    ? sim
    : resolveGameLibraries({
        packages: packagesForSim,
        preparedCode,
        brought: state.packages?.brought,
        agreed: nextAgreed,
        replacing: nextReplacing,
        revision,
        language,
        hostCalls,
      });
  const nextUse = recordStoryPackages(finalRes.active.library);
  if (
    !isAddingMine &&
    state.packages &&
    sameStoryPackages(nextUse, state.packages.use) &&
    sameJson(nextAgreed, state.packages.agreed) &&
    sameJson(nextReplacing, state.packages.replacing)
  ) {
    return { ok: true, noop: true };
  }

  return {
    ok: true,
    noop: false,
    event: {
      type: "packages",
      use: nextUse,
      agreed: nextAgreed,
      replacing: nextReplacing,
      brought: [],
      mine: nextMine,
    },
    finalRes,
  };
}

/** Validates and plans `game.agree(manifest, choices)` against current state. */
export function planAgree(
  ctx: GamePlanContext,
  manifest: PendingConsent,
  choices?: AgreeChoices,
): PlannedConsentCommit | Extract<AgreeResult, { ok: false }> {
  const { currentPending, knownPkgIds, state, revision } = ctx;
  if (manifest.revision !== revision) {
    return {
      ok: false,
      reason: "stale",
      pending: clonePending(currentPending),
      message:
        "Pending consent changed; review the updated manifest before agreeing.",
    };
  }
  if (manifest.packages.length === 0 && manifest.conflicts.length === 0) {
    if (
      currentPending.packages.length > 0 ||
      currentPending.conflicts.length > 0
    ) {
      return {
        ok: false,
        reason: "stale",
        pending: clonePending(currentPending),
        message:
          "Pending consent changed; review the updated manifest before agreeing.",
      };
    }
    return { ok: true, noop: true };
  }

  const currentPendingIds = new Set(currentPending.packages.map((p) => p.id));
  const manifestIds = new Set(manifest.packages.map((p) => p.id));
  if (choices?.packages !== undefined) {
    const missingFromManifest = choices.packages.find(
      (pid) => currentPendingIds.has(pid) && !manifestIds.has(pid),
    );
    if (missingFromManifest !== undefined) {
      return {
        ok: false,
        reason: "stale",
        pending: clonePending(currentPending),
        message: `Pending consent for "${missingFromManifest}" is missing from the submitted manifest; review the updated manifest before agreeing.`,
      };
    }
  }
  const chosenPkgIds = pickChosenPackages(
    manifest,
    choices,
    manifest.packages.map((p) => p.id),
  );
  const curMine = state.packages?.mine ?? [];
  if (
    chosenPkgIds.some(
      (pid) => !knownPkgIds.has(pid) && !(pid === MINE && curMine.length > 0),
    )
  ) {
    return {
      ok: false,
      reason: "stale",
      pending: clonePending(currentPending),
      message:
        "Pending consent does not match the loaded packages; review the updated manifest.",
    };
  }

  return planConsentCommit(ctx, {
    packagesForSim: ctx.packagesWithMine(curMine),
    manifest,
    chosenPkgIds,
    choices,
    nextMine: curMine,
  });
}

const BASE_SKIP = ["type", "id", "name", "text", "secret", "about", "keys"];
const EXTRA_FIELD_SKIP: Readonly<Record<string, ReadonlySet<string>>> = {
  place: new Set(BASE_SKIP),
  character: new Set([...BASE_SKIP, "at", "playable"]),
  thing: new Set([...BASE_SKIP, "stock", "by"]),
  state: new Set([
    ...BASE_SKIP,
    "value",
    "kind",
    "min",
    "max",
    "options",
    "fields",
    "each",
    "by",
    "rule",
  ]),
  note: new Set([...BASE_SKIP, "always"]),
};

/**
 * Formats plain-language "what was added" lines for a proposed `Addition`.
 * Never shows raw YAML or internal IDs, redacts foreign secrets through the
 * player name index, and keeps `mine`'s own coincidental names verbatim.
 */
function describeAddedItems(opts: {
  readonly addition: Addition;
  readonly assembled: AssembledLibrary;
  readonly minePkg: LoadedPackage;
  readonly lang: PlainLanguage;
  readonly foreignSecretMatcher: SecretMatcher;
  readonly playerIndex: PlayerNameIndex;
  readonly originalSentences: ReadonlyMap<string, string>;
  /** Normalized rule sentences already shown in `mine`'s cross-package consent section. */
  readonly consentedRuleSentences?: ReadonlySet<string>;
  /** `${item.ref}.${field}` effect refs already shown in `mine`'s cross-package consent section. */
  readonly consentedEffects?: ReadonlySet<string>;
}): string[] {
  const {
    addition,
    assembled,
    minePkg,
    lang,
    foreignSecretMatcher,
    playerIndex,
    originalSentences,
  } = opts;
  const { library } = assembled;
  const t = (zh: string, en: string) => say(lang, zh, en);
  const types = [...library.items.values()].filter(
    (i): i is TypeItem => i.type === "type",
  );
  const replBySourceRef = new Map<string, ResolvedReplacement>();
  for (const list of assembled.replacements.values()) {
    for (const r of list) {
      if (r.package === MINE) replBySourceRef.set(r.sourceRef, r);
    }
  }
  const nameOf = (rawRef: string): string => {
    const trimmed = rawRef.trim();
    if (trimmed === PLAYER) return t("玩家", "player");
    const res = library.resolve(trimmed, MINE);
    const item = res.ok
      ? library.items.get(res.ref)
      : library.items.get(trimmed);
    if (!item) return foreignSecretMatcher.safe(trimmed, lang);
    // Keep `mine`'s own newly authored secret names visible while routing all foreign names through playerIndex.
    if (item.package === MINE && item.secret) return flatText(item.name);
    return labelPlayerItem(item, playerIndex);
  };
  const plainVal = (v: Json): string => {
    if (v === null) return t("空", "empty");
    if (typeof v === "boolean")
      return t(v ? "成立" : "不成立", v ? "yes" : "no");
    if (typeof v === "string") return flatText(v);
    if (typeof v === "number") return String(v);
    if (Array.isArray(v)) return v.map(plainVal).join(t("、", ", "));
    return Object.entries(v)
      .map(([k, val]) => `${k}: ${plainVal(val)}`)
      .join(t("，", ", "));
  };
  const parens = (parts: readonly string[], enSep = ", ") =>
    parts.length > 0
      ? t(`（${parts.join("，")}）`, ` (${parts.join(enSep)})`)
      : "";
  const extraParts = (
    raw: Readonly<Record<string, Json>>,
    skip: ReadonlySet<string>,
  ): string[] =>
    Object.entries(raw)
      .filter(([k]) => !skip.has(k))
      .map(([k, v]) => `${k}${t("：", ": ")}${plainVal(v)}`);
  const formatTail = (
    textPart: string | undefined,
    extras: readonly string[],
  ): string => {
    const parts = [...(textPart ? [textPart] : []), ...extras];
    return parts.length > 0 ? ` — ${parts.join(t("；", "; "))}` : "";
  };
  const baseDescCtx = {
    library,
    package: minePkg,
    packageId: MINE,
    language: lang,
    redactSecrets: false,
    secretMatcher: foreignSecretMatcher,
    originals: assembled.originals,
    originalSentences,
  };

  const lines: string[] = [];
  for (const raw of addition.items) {
    const rawType = typeof raw.type === "string" ? raw.type.trim() : "";
    const secretTag = raw.secret === true ? t(" [秘密]", " [secret]") : "";

    if (rawType === "rule") {
      const sentence =
        typeof raw.text === "string" ? normalizeSentence(raw.text) : "";
      if (opts.consentedRuleSentences?.has(sentence)) continue;
      const loadedRule = minePkg.rules.find(
        (r) => normalizeSentence(r.sentence) === sentence,
      );
      if (loadedRule && loadedRule.items.length > 0) {
        const resolvedRuleItems: RuleItem[] = loadedRule.items.map((it) => {
          if (it.type === "state") {
            const st = library.items.get(it.ref);
            return st?.type === "state" ? st : it;
          }
          if (it.replaces !== undefined) {
            return replBySourceRef.get(it.ref)?.trigger ?? it;
          }
          const tr = library.items.get(it.ref);
          return tr?.type === "trigger" ? tr : it;
        });
        const desc = describeRuleItems(resolvedRuleItems, baseDescCtx);
        lines.push(
          desc
            .split("\n")
            .map((l, i) =>
              i === 0 ? `${t("规则：", "Rule: ")}${l}` : `  ${l}`,
            )
            .join("\n"),
        );
      } else if (sentence) {
        lines.push(`${t("规则：", "Rule: ")}${flatText(sentence)}${secretTag}`);
      }
      continue;
    }

    const displayName =
      typeof raw.name === "string" && raw.name.trim()
        ? flatText(raw.name)
        : typeof raw.id === "string"
          ? flatText(raw.id)
          : "";
    const textPart =
      typeof raw.text === "string" && raw.text.trim()
        ? flatText(raw.text)
        : undefined;
    const aboutTag =
      typeof raw.about === "string" && raw.about.trim()
        ? t(`（补充：${nameOf(raw.about)}）`, ` (about ${nameOf(raw.about)})`)
        : "";

    if (
      rawType === "place" ||
      rawType === "character" ||
      rawType === "thing" ||
      rawType === "state" ||
      rawType === "note"
    ) {
      const details: string[] = [];
      let label: string;
      let enSep = ", ";
      if (rawType === "place") {
        label = t("地点：", "Place: ");
      } else if (rawType === "character") {
        label = t("人物：", "Character: ");
        if (typeof raw.at === "string" && raw.at.trim())
          details.push(t(`在${nameOf(raw.at)}`, `at ${nameOf(raw.at)}`));
        if (raw.playable === true) details.push(t("可选主角", "playable"));
      } else if (rawType === "thing") {
        label = t("物品：", "Thing: ");
        enSep = "; ";
        const stockParts = isRecord(raw.stock)
          ? Object.entries(raw.stock).map(([h, count]) =>
              t(
                `${nameOf(h)} ×${String(count)}`,
                `${nameOf(h)} x${String(count)}`,
              ),
            )
          : [];
        if (stockParts.length > 0) details.push(stockParts.join(t("，", ", ")));
        if (raw.by === "owner")
          details.push(t("只有规则能让它换手", "only rules can transfer it"));
      } else if (rawType === "state") {
        label = t("状态：", "State: ");
        enSep = "; ";
        if (raw.value !== undefined && raw.value !== null)
          details.push(
            t(`开局：${plainVal(raw.value)}`, `starts: ${plainVal(raw.value)}`),
          );
        if (typeof raw.min === "number" || typeof raw.max === "number")
          details.push(
            t(
              `范围 ${typeof raw.min === "number" ? raw.min : ""}..${typeof raw.max === "number" ? raw.max : ""}`,
              `range ${typeof raw.min === "number" ? raw.min : ""}..${typeof raw.max === "number" ? raw.max : ""}`,
            ),
          );
        if (Array.isArray(raw.options) && raw.options.length > 0)
          details.push(
            t(
              `可选 ${raw.options.map(plainVal).join("、")}`,
              `options: ${raw.options.map(plainVal).join(", ")}`,
            ),
          );
        if (raw.each === "character")
          details.push(t("每人各一份", "per character"));
        if (raw.by === "owner")
          details.push(t("只有规则能改", "only rules can change it"));
        if (typeof raw.rule === "string" && raw.rule.trim())
          details.push(flatText(raw.rule));
      } else {
        label = t("资料：", "Note: ");
        if (raw.always === true)
          details.push(t("每回合都给主持人看", "always shown to host"));
      }
      const tail = formatTail(
        textPart,
        extraParts(raw, EXTRA_FIELD_SKIP[rawType]!),
      );
      lines.push(
        `${label}${displayName}${parens(details, enSep)}${aboutTag}${secretTag}${tail}`,
      );
    } else {
      const found = findType(types, rawType, MINE);
      const typeItem = found.ok ? found.type : undefined;
      const typeLabel = typeItem
        ? foreignSecretMatcher.safe(typeItem.name, lang)
        : flatText(rawType);
      const resolvedItem =
        typeof raw.id === "string" && raw.id.trim()
          ? library.items.get(`${MINE}#${raw.id.trim()}`)
          : undefined;
      const parts: string[] = [];
      const effectBlocks: string[] = [];
      const effectFieldCount = typeItem
        ? Object.values(typeItem.fields).filter((f) => f.means === "effect")
            .length
        : 0;
      if (textPart) parts.push(textPart);
      for (const [k, v] of Object.entries(raw)) {
        if (EXTRA_FIELD_SKIP.place!.has(k)) continue;
        const fSpec = typeItem?.fields[k];
        if (fSpec?.means === "event") {
          parts.push(
            Array.isArray(v)
              ? t(
                  `依次要发生：${v.map(plainVal).join(" → ")}`,
                  `In order: ${v.map(plainVal).join(" -> ")}`,
                )
              : t(`要发生：${plainVal(v)}`, `Must happen: ${plainVal(v)}`),
          );
        } else if (fSpec?.means === "effect") {
          parts.push(
            t(`做到以后：${plainVal(v)}`, `Once done: ${plainVal(v)}`),
          );
          if (
            resolvedItem?.type === "other" &&
            resolvedItem.definedBy &&
            resolvedItem.effects?.[k] &&
            !opts.consentedEffects?.has(`${resolvedItem.ref}.${k}`)
          ) {
            const body = describeItemEffect({
              item: resolvedItem,
              field: k,
              effect: resolvedItem.effects[k]!,
              ctx: {
                ...baseDescCtx,
                executorPackages: trustedExecutorPackages(
                  MINE,
                  resolvedItem.definedBy,
                  library.packages,
                ),
              },
              safeName: displayName,
            });
            if (body) {
              const prefix = effectFieldCount > 1 ? `${k}${t("：", ": ")}` : "";
              effectBlocks.push(
                body
                  .split("\n")
                  .map((l, i) => `  ${i === 0 ? prefix : ""}${l}`)
                  .join("\n"),
              );
            }
          }
        } else {
          parts.push(`${k}${t("：", ": ")}${plainVal(v)}`);
        }
      }
      const detail = parts.length > 0 ? ` — ${parts.join(t("；", "; "))}` : "";
      const head = `${typeLabel}${t("：", ": ")}${displayName}${aboutTag}${secretTag}${detail}`;
      lines.push(
        effectBlocks.length > 0 ? [head, ...effectBlocks].join("\n") : head,
      );
    }
  }
  return lines;
}

interface StagedAddition {
  readonly proposal: PendingAddition;
  readonly assembled: AssembledLibrary;
}

const doesNotFit = (lang: PlainLanguage, issues: readonly string[]) => ({
  ok: false as const,
  message: say(
    lang,
    `这些内容放进这一局会出错，没有添加：${issues.join("；")}`,
    `This would not work in the current game; nothing was added: ${issues.join("; ")}`,
  ),
});

const staleMessage = (lang: PlainLanguage) =>
  say(
    lang,
    "等待确认期间游戏发生了变化，请查看更新后的清单再决定。",
    "The game changed while waiting; review the updated manifest before agreeing.",
  );

/**
 * Builds the `PendingAddition` manifest for a drafted addition. Tries it in the
 * live game first, so the player is never shown something that cannot be added.
 */
export function stageAddition(
  ctx: GamePlanContext,
  items: readonly Readonly<Record<string, Json>>[],
  lock: RuleLock,
  note: string,
):
  | { readonly ok: true; readonly proposal: PendingAddition }
  | { readonly ok: false; readonly message: string } {
  const staged = stage(ctx, items, lock, note);
  if (!staged.ok) return staged;
  const trial = commitStaged(ctx, staged);
  if (!trial.ok && trial.reason === "invalid")
    return { ok: false, message: trial.message };
  return { ok: true, proposal: staged.proposal };
}

/** Checks a candidate against the current state (without `brought`) and describes it. */
function stage(
  ctx: GamePlanContext,
  candidateItems: readonly Readonly<Record<string, Json>>[],
  candidateLock: RuleLock,
  note: string,
):
  | ({ readonly ok: true } & StagedAddition)
  | { readonly ok: false; readonly message: string } {
  const {
    state,
    revision,
    worldId,
    language,
    plainLang,
    gamePackages,
    activeLibrary,
    otherActivePackages,
    pluginTypes,
    currentPending,
    preparedCode,
  } = ctx;
  const existingMine = state.packages?.mine ?? [];
  const check = validateCombinedMine({
    existingMine,
    candidateItems,
    candidateLock,
    usedMineIds: state.usedMineIds,
    otherActivePackages,
    worldId,
    language,
    lang: plainLang,
    pluginTypes,
  });
  if (!check.ok) return doesNotFit(plainLang, check.issues);

  const addition: Addition = {
    n: state.maxMineN + 1,
    note,
    items: structuredClone(candidateItems),
    lock: structuredClone(candidateLock),
  };
  const { minePkg: nextMinePkg, assembled } = check;

  const baseKeysByPkg = new Map(
    currentPending.packages.map((p) => [
      p.id,
      new Set(p.items.map((i) => i.key)),
    ]),
  );
  const activeNonMineIds = new Set(
    activeLibrary.packages.map((p) => p.id).filter((pid) => pid !== MINE),
  );
  const sim = resolveGameLibraries({
    packages: [...gamePackages, nextMinePkg],
    preparedCode,
    brought: state.packages?.brought,
    agreed: state.packages?.agreed ?? {},
    replacing: state.packages?.replacing ?? {},
    revision,
    language,
    hostCalls: ctx.hostCalls,
  });

  const relevantPackages = sim.pending.packages.filter((pkg) => {
    if (pkg.id === MINE) return true;
    if (!activeNonMineIds.has(pkg.id)) return false;
    const before = baseKeysByPkg.get(pkg.id);
    return pkg.items.some((item) => !before?.has(item.key));
  });
  const foreignSecretMatcher = createSecretMatcher(
    gamePackages.flatMap((p) =>
      p.info?.id === MINE
        ? []
        : [...p.items, ...p.rules.flatMap((r) => r.items)],
    ),
  );
  const playerIndex = createPlayerNameIndex(
    assembled.library,
    plainLang,
    foreignSecretMatcher,
  );
  const originalSentences = collectOriginalSentences(
    assembled.active.values(),
    assembled.library,
    assembled.originals,
    foreignSecretMatcher,
  );
  const added = describeAddedItems({
    addition,
    assembled,
    minePkg: nextMinePkg,
    lang: plainLang,
    foreignSecretMatcher,
    playerIndex,
    originalSentences,
    consentedRuleSentences: sim.consentedRuleSentences.get(MINE),
    consentedEffects: sim.consentedEffects.get(MINE),
  });

  return {
    ok: true,
    assembled,
    proposal: {
      revision,
      addition,
      added,
      pending: clonePending({
        revision,
        packages: relevantPackages,
        // Which replacements really clash depends on what the player picks.
        conflicts: [],
      }),
    },
  };
}

/**
 * What of `addition` would come out differently in the live game (with
 * `brought` and the actual choices) from what the player was shown.
 */
function liveMismatches(
  addition: Addition,
  shown: AssembledLibrary,
  live: AssembledLibrary,
  before: Library,
): string[] {
  const newIds = new Set(
    [
      ...addition.items.filter((r) => r.type !== "rule"),
      ...addition.lock.rules.flatMap((r) => r.items ?? []),
    ].flatMap((r) => (typeof r.id === "string" ? r.id.trim() : [])),
  );
  const known = new Set(before.problems.map(problemKey));
  const problems = live.library.problems.filter(
    (p) =>
      p.package === MINE &&
      !known.has(problemKey(p)) &&
      (p.level === "error" ||
        ((p.field === "at" || p.field === "about") &&
          p.item !== undefined &&
          newIds.has(p.item))),
  );
  if (problems.length > 0) {
    return problems.map((p) =>
      [[p.item, p.field].filter(Boolean).join("."), p.message]
        .filter(Boolean)
        .join(": "),
    );
  }
  // A replacement sits under the rule it replaces, not under its own ref.
  const resolved = (from: AssembledLibrary, id: string) => {
    const ref = `${MINE}#${id}`;
    return (
      [...from.replacements.values()].flat().find((r) => r.sourceRef === ref)
        ?.trigger ?? from.library.items.get(ref)
    );
  };
  return [...newIds]
    .filter(
      (id) =>
        !sameJson(
          resolved(live, id) as unknown as Json,
          resolved(shown, id) as unknown as Json,
        ),
    )
    .map((id) => `"${id}" would not work in this game as shown`);
}

type PlannedAddition =
  | {
      readonly ok: true;
      readonly event: PackagesLogEvent;
      readonly finalRes: ResolvedGameLibraries;
    }
  | Extract<AgreeAdditionResult, { ok: false }>;

/** Validates and plans `game.agreeAddition(proposal, choices)` against current state. */
export function planAgreeAddition(
  ctx: GamePlanContext,
  proposal: PendingAddition,
  choices?: AgreeChoices,
): PlannedAddition {
  const { plainLang, lastProposal } = ctx;
  const same = (a: unknown, b: unknown) => sameJson(a as Json, b as Json);
  // Only what this game drafted and showed last can be agreed to, so nothing
  // else ever has to be checked for being a sound draft.
  if (!lastProposal || !same(proposal.addition, lastProposal.addition)) {
    return {
      ok: false,
      reason: "invalid",
      message: say(
        plainLang,
        "这不是最近一次给你看的那份，请重新说一遍要加什么。",
        "This is not the addition shown last; please ask for it again.",
      ),
    };
  }
  const { items, lock, note } = lastProposal.addition;
  const fresh = stage(ctx, items, lock, note);
  if (!fresh.ok) return { ...fresh, reason: "invalid" };
  if (!same(proposal, lastProposal) || !same(fresh.proposal, lastProposal)) {
    return {
      ok: false,
      reason: "stale",
      proposal: fresh.proposal,
      message: staleMessage(plainLang),
    };
  }
  return commitStaged(ctx, fresh, choices);
}

/** Plans the log entry for a staged addition with the player's choices. */
function commitStaged(
  ctx: GamePlanContext,
  { proposal, assembled }: StagedAddition,
  choices?: AgreeChoices,
): PlannedAddition {
  const { state, plainLang } = ctx;
  const nextMine = [
    ...(state.packages?.mine ?? []),
    structuredClone(proposal.addition),
  ];
  const chosenPkgIds = pickChosenPackages(proposal.pending, choices, [MINE]);

  const res = planConsentCommit(ctx, {
    packagesForSim: ctx.packagesWithMine(nextMine),
    manifest: proposal.pending,
    chosenPkgIds,
    choices,
    nextMine,
    isAddingMine: true,
  });
  if (res.ok && !res.noop) {
    const liveIssues = liveMismatches(
      proposal.addition,
      assembled,
      res.finalRes.active,
      ctx.activeLibrary,
    );
    if (liveIssues.length > 0)
      return { ...doesNotFit(plainLang, liveIssues), reason: "invalid" };
    return { ok: true, event: res.event, finalRes: res.finalRes };
  }
  if (!res.ok && res.reason === "conflict") {
    return {
      ok: false,
      reason: "conflict",
      conflicts: res.pending.conflicts.filter((c) =>
        c.options.some((o) => o.package === MINE),
      ),
      message: res.message,
    };
  }
  return {
    ok: false,
    reason: "stale",
    proposal,
    message: staleMessage(plainLang),
  };
}

/** Validates dependencies and plans `game.removeAddition(n)` against current state. */
export function planRemoveAddition(
  ctx: GamePlanContext,
  n: number,
):
  | {
      readonly ok: true;
      readonly event: PackagesLogEvent;
      readonly finalRes: ResolvedGameLibraries;
    }
  | Extract<RemoveAdditionResult, { ok: false }> {
  const { state, revision, language, plainLang, preparedCode } = ctx;
  const curMine = state.packages?.mine ?? [];
  if (!curMine.some((a) => a.n === n)) {
    return {
      ok: false,
      reason: "not_found",
      message: say(
        plainLang,
        `没有编号为 #${n} 的添加记录。`,
        `No addition with number #${n}.`,
      ),
    };
  }

  const dependents = findDependentAdditions(curMine, n);
  if (dependents.length > 0) {
    const desc = dependents
      .map((d) =>
        d.names.length > 0
          ? `#${d.n}（${d.names.join(plainLang === "zh" ? "、" : ", ")}）`
          : `#${d.n}`,
      )
      .join(plainLang === "zh" ? "、" : ", ");
    return {
      ok: false,
      reason: "depended_on",
      dependents,
      message: say(
        plainLang,
        `不能去掉 #${n}：${desc} 还用到了它，请先去掉它们。`,
        `Cannot remove #${n}: ${desc} still depend on it; remove those first.`,
      ),
    };
  }

  const remaining = curMine.filter((a) => a.n !== n);
  const prevAgreed = state.packages?.agreed ?? {};
  // Keep an old pick of `mine`, as for an uninstalled extension: the original
  // rule is back, and no other extension takes over without being asked about.
  const replacing = state.packages?.replacing ?? {};

  const finalRes = resolveGameLibraries({
    packages: ctx.packagesWithMine(remaining),
    preparedCode,
    brought: state.packages?.brought,
    agreed: prevAgreed,
    replacing,
    revision,
    language,
    hostCalls: ctx.hostCalls,
  });
  return {
    ok: true,
    event: {
      type: "packages",
      use: recordStoryPackages(finalRes.active.library),
      agreed: prevAgreed,
      replacing,
      brought: [],
      mine: remaining,
    },
    finalRes,
  };
}

/** Validates export ID and builds/verifies standalone extension files for `game.exportMine(id)`. */
export function planExportMine(
  ctx: GamePlanContext,
  exportId: string,
): ExportMineResult {
  const {
    state,
    worldId,
    exportLang,
    language,
    plainLang,
    activeLibrary,
    otherActivePackages,
    pluginTypes,
    preparedCode,
  } = ctx;
  const trimmed = exportId.trim();
  if (
    !trimmed ||
    trimmed !== exportId ||
    trimmed.includes("/") ||
    !isPackageId(trimmed)
  ) {
    return {
      ok: false,
      error: say(
        plainLang,
        `「${exportId}」不能当包名（只能用小写英文字母、数字和短横线），请换一个目录名。`,
        `"${exportId}" is not a valid package id (use lowercase letters, digits, and "-"); choose another directory name.`,
      ),
    };
  }
  if (trimmed === MINE || trimmed === SESSION) {
    return {
      ok: false,
      error: say(
        plainLang,
        `「${trimmed}」是保留名，不能作为导出包名，请换一个目录名。`,
        `"${trimmed}" is a reserved package id; choose another directory name.`,
      ),
    };
  }
  const seenPkgIds = new Set<string>([
    worldId,
    ...ctx.knownPkgIds,
    ...activeLibrary.packages.map((p) => p.id),
  ]);
  for (const item of state.packages?.brought.values() ?? []) {
    seenPkgIds.add(item.package);
  }
  for (const p of state.packages?.use ?? []) seenPkgIds.add(p.id);
  for (const snap of state.storyPackages.values()) {
    for (const p of snap.use) seenPkgIds.add(p.id);
  }
  if (seenPkgIds.has(trimmed)) {
    return {
      ok: false,
      error: say(
        plainLang,
        `「${trimmed}」和这一局见过的包重名，请换一个目录名。`,
        `"${trimmed}" collides with a package seen in this game; choose another directory name.`,
      ),
    };
  }
  const curMine = state.packages?.mine ?? [];
  if (curMine.length === 0) {
    return {
      ok: false,
      error: say(
        plainLang,
        "这一局还没有自己加过内容，没有可导出的扩展。",
        "Nothing has been added in this game to export.",
      ),
    };
  }

  const exportedFiles = buildMineFiles({
    id: trimmed,
    name: trimmed,
    worldId,
    ...(exportLang ? { language: exportLang } : {}),
    additions: curMine,
    pluginTypes,
  });
  const liveMinePkg = loadMineFromAdditions(curMine, {
    worldId,
    language,
    lang: plainLang,
    pluginTypes,
  });
  if (!liveMinePkg) {
    return { ok: false, error: "Could not load current additions." };
  }

  const verified = verifyExportedMine({
    exportId: trimmed,
    exportedFiles,
    liveLibrary: activeLibrary,
    liveMinePkg,
    liveReplacing: state.packages?.replacing ?? {},
    otherActivePackages,
    preparedCode,
  });
  if (!verified.ok) {
    return {
      ok: false,
      error: say(
        plainLang,
        `导出的包和这一局对不上，没有导出：${verified.error}`,
        `Not exported; the package would not match this game: ${verified.error}`,
      ),
    };
  }
  return { ok: true, id: trimmed, files: exportedFiles };
}
