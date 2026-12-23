/**
 * Pure state-to-result planners for extension consent, mid-game additions,
 * plain-language addition summaries, removal, and export. `game.ts` handles
 * queuing, settling, and log writes.
 */
import {
  resolveGameLibraries,
  type AgreeChoices,
  type AgreeResult,
  type PendingConsent,
  type ReplaceConflict,
  type ResolvedGameLibraries,
} from "./consent.js";
import { say } from "./create/choices.js";
import { validateCombinedMine } from "./create/extend.js";
import {
  assembleLibrary,
  findType,
  normalizeSentence,
  type PreparedCode,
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
  describeRuleItems,
  flatText,
  type PlainLanguage,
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
      readonly reason: "stale" | "unsettled" | "conflict" | "invalid";
      readonly proposal?: PendingAddition;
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
  readonly gamePackages: readonly LoadedPackage[];
  readonly knownPkgIds: ReadonlySet<string>;
  readonly activeLibrary: Library;
  readonly activeReplacements: ResolvedGameLibraries["active"]["replacements"];
  readonly otherActivePackages: readonly LoadedPackage[];
  readonly pluginTypes: readonly TypeItem[];
  readonly currentPending: PendingConsent;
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

/** Snapshot of active packages for a story event, marking those that carry triggers, types, active effects, or code. */
export function recordStoryPackages(lib: Library): StoryPackage[] {
  const withRules = new Set<string>([
    ...lib.guards.keys(),
    ...lib.turnEnds.keys(),
  ]);
  for (const ability of lib.abilities.values()) withRules.add(ability.package);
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
  const { state, revision, language, preparedCode } = ctx;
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
        chosenPkgIds.includes(candIds[0]!) ||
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

/**
 * Formats plain-language "what was added" lines for a proposed `Addition`.
 * Never shows raw YAML or internal IDs, and never redacts `mine`'s own names
 * against world secrets.
 */
function describeAddedItems(opts: {
  readonly addition: Addition;
  readonly library: Library;
  readonly minePkg: LoadedPackage;
  readonly lang: PlainLanguage;
  /** Normalized rule sentences already shown in `mine`'s cross-package consent section. */
  readonly consentedRuleSentences?: ReadonlySet<string>;
}): string[] {
  const { addition, library, minePkg, lang } = opts;
  const t = (zh: string, en: string) => say(lang, zh, en);
  const types = [...library.items.values()].filter(
    (i): i is TypeItem => i.type === "type",
  );
  const nameOf = (rawRef: string): string => {
    const trimmed = rawRef.trim();
    if (trimmed === PLAYER) return t("玩家", "player");
    const res = library.resolve(trimmed, MINE);
    const item = res.ok
      ? library.items.get(res.ref)
      : library.items.get(trimmed);
    return item ? flatText(item.name) : flatText(trimmed);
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
  const skipOther = new Set([
    "type",
    "id",
    "name",
    "text",
    "secret",
    "about",
    "keys",
  ]);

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
        const desc = describeRuleItems(loadedRule.items, {
          library,
          package: minePkg,
          packageId: MINE,
          language: lang,
          redactSecrets: false,
        });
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
    const desc =
      typeof raw.text === "string" && raw.text.trim()
        ? ` — ${flatText(raw.text)}`
        : "";
    const aboutTag =
      typeof raw.about === "string" && raw.about.trim()
        ? t(`（补充：${nameOf(raw.about)}）`, ` (about ${nameOf(raw.about)})`)
        : "";

    if (rawType === "place") {
      lines.push(`${t("地点：", "Place: ")}${displayName}${secretTag}${desc}`);
    } else if (rawType === "character") {
      const tags: string[] = [];
      if (typeof raw.at === "string" && raw.at.trim())
        tags.push(t(`在${nameOf(raw.at)}`, `at ${nameOf(raw.at)}`));
      if (raw.playable === true) tags.push(t("可选主角", "playable"));
      lines.push(
        `${t("人物：", "Character: ")}${displayName}${parens(tags)}${secretTag}${desc}`,
      );
    } else if (rawType === "thing") {
      const stockParts = isRecord(raw.stock)
        ? Object.entries(raw.stock).map(([h, count]) =>
            t(
              `${nameOf(h)} ×${String(count)}`,
              `${nameOf(h)} x${String(count)}`,
            ),
          )
        : [];
      const details: string[] = [];
      if (stockParts.length > 0) details.push(stockParts.join(t("，", ", ")));
      if (raw.by === "owner")
        details.push(t("只有规则能让它换手", "only rules can transfer it"));
      lines.push(
        `${t("物品：", "Thing: ")}${displayName}${parens(details, "; ")}${secretTag}${desc}`,
      );
    } else if (rawType === "state") {
      const details: string[] = [];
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
      lines.push(
        `${t("状态：", "State: ")}${displayName}${parens(details, "; ")}${secretTag}`,
      );
    } else if (rawType === "note") {
      lines.push(
        `${t("资料：", "Note: ")}${displayName}${aboutTag}${secretTag}${desc}`,
      );
    } else {
      const found = findType(types, rawType, MINE);
      const typeItem = found.ok ? found.type : undefined;
      const typeLabel = typeItem ? flatText(typeItem.name) : flatText(rawType);
      const parts: string[] = [];
      if (typeof raw.text === "string" && raw.text.trim())
        parts.push(flatText(raw.text));
      for (const [k, v] of Object.entries(raw)) {
        if (skipOther.has(k)) continue;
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
        } else {
          parts.push(`${k}${t("：", ": ")}${plainVal(v)}`);
        }
      }
      const detail = parts.length > 0 ? ` — ${parts.join(t("；", "; "))}` : "";
      lines.push(
        `${typeLabel}${t("：", ": ")}${displayName}${aboutTag}${secretTag}${detail}`,
      );
    }
  }
  return lines;
}

/**
 * Validates a candidate addition against the current state (without `brought`)
 * and builds the `PendingAddition` manifest using `resolveGameLibraries`.
 */
export function stageAddition(
  ctx: GamePlanContext,
  candidateItems: readonly Readonly<Record<string, Json>>[],
  candidateLock: RuleLock,
  note: string,
):
  | { readonly ok: true; readonly proposal: PendingAddition }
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
  if (!check.ok) {
    return { ok: false, message: check.issues.join("; ") };
  }

  const addition: Addition = {
    n: state.maxMineN + 1,
    note,
    items: structuredClone(candidateItems),
    lock: structuredClone(candidateLock),
  };
  const nextMine = [...existingMine, addition];
  const nextMinePkg = loadMineFromAdditions(nextMine, {
    worldId,
    language,
    lang: plainLang,
    pluginTypes,
  });
  if (!nextMinePkg) {
    return { ok: false, message: "Could not load candidate addition." };
  }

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
  });

  const relevantPackages = sim.pending.packages.filter((pkg) => {
    if (pkg.id === MINE) return true;
    if (!activeNonMineIds.has(pkg.id)) return false;
    const before = baseKeysByPkg.get(pkg.id);
    return pkg.items.some((item) => !before?.has(item.key));
  });
  const relevantConflicts = sim.pending.conflicts.filter((c) =>
    c.options.some((o) => o.package === MINE),
  );

  const previewLib = assembleLibrary([nextMinePkg, ...otherActivePackages], {
    code: "unchecked",
  }).library;
  const added = describeAddedItems({
    addition,
    library: previewLib,
    minePkg: nextMinePkg,
    lang: plainLang,
    consentedRuleSentences: sim.consentedRuleSentences.get(MINE),
  });

  return {
    ok: true,
    proposal: {
      revision,
      addition,
      added,
      pending: clonePending({
        revision,
        packages: relevantPackages,
        conflicts: relevantConflicts,
      }),
    },
  };
}

/** Validates and plans `game.agreeAddition(proposal, choices)` against current state. */
export function planAgreeAddition(
  ctx: GamePlanContext,
  proposal: PendingAddition,
  choices?: AgreeChoices,
):
  | {
      readonly ok: true;
      readonly event: PackagesLogEvent;
      readonly finalRes: ResolvedGameLibraries;
    }
  | Extract<AgreeAdditionResult, { ok: false }> {
  const { state, revision, plainLang } = ctx;
  const fresh = stageAddition(
    ctx,
    proposal.addition.items,
    proposal.addition.lock,
    proposal.addition.note,
  );
  if (!fresh.ok) {
    return { ok: false, reason: "invalid", message: fresh.message };
  }
  if (
    proposal.revision !== revision ||
    proposal.addition.n !== state.maxMineN + 1
  ) {
    return {
      ok: false,
      reason: "stale",
      proposal: fresh.proposal,
      message: say(
        plainLang,
        "等待确认期间游戏发生了变化，请查看更新后的清单再决定。",
        "The game changed while waiting; review the updated manifest before agreeing.",
      ),
    };
  }

  const curMine = state.packages?.mine ?? [];
  const nextMine = [...curMine, structuredClone(proposal.addition)];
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
    return { ok: true, event: res.event, finalRes: res.finalRes };
  }
  if (!res.ok && res.reason === "conflict") {
    const relevantIds = new Set([
      MINE,
      ...proposal.pending.packages.map((p) => p.id),
    ]);
    return {
      ok: false,
      reason: "conflict",
      proposal: {
        ...proposal,
        pending: {
          ...res.pending,
          packages: res.pending.packages.filter((p) => relevantIds.has(p.id)),
          conflicts: res.pending.conflicts.filter((c) =>
            c.options.some((o) => o.package === MINE),
          ),
        },
      },
      message: res.message,
    };
  }
  return {
    ok: false,
    reason: !res.ok ? res.reason : "stale",
    proposal: fresh.proposal,
    message: !res.ok ? res.message : "Pending consent changed.",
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
  const {
    state,
    revision,
    worldId,
    language,
    plainLang,
    otherActivePackages,
    pluginTypes,
    preparedCode,
  } = ctx;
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

  const dependents = findDependentAdditions(curMine, n, otherActivePackages, {
    worldId,
    language,
    lang: plainLang,
    pluginTypes,
  });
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
  const nextReplacing: Record<string, string> = {
    ...state.packages?.replacing,
  };

  // Drop `mine` replacement selections whose replacement belonged to the removed addition.
  const remainingMinePkg = loadMineFromAdditions(remaining, {
    worldId,
    language,
    lang: plainLang,
    pluginTypes,
  });
  const remainingMineReplTargets = new Set<string>();
  if (remainingMinePkg) {
    const checkAsm = assembleLibrary(
      [remainingMinePkg, ...otherActivePackages],
      { code: "unchecked" },
    );
    for (const [tRef, list] of checkAsm.replacements) {
      if (list.some((r) => r.package === MINE)) {
        remainingMineReplTargets.add(tRef);
      }
    }
  }
  for (const [tRef, winner] of Object.entries(nextReplacing)) {
    if (winner === MINE && !remainingMineReplTargets.has(tRef)) {
      delete nextReplacing[tRef];
    }
  }

  const finalRes = resolveGameLibraries({
    packages: ctx.packagesWithMine(remaining),
    preparedCode,
    brought: state.packages?.brought,
    agreed: prevAgreed,
    replacing: nextReplacing,
    revision,
    language,
  });
  return {
    ok: true,
    event: {
      type: "packages",
      use: recordStoryPackages(finalRes.active.library),
      agreed: prevAgreed,
      replacing: nextReplacing,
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
  if (
    trimmed === worldId ||
    activeLibrary.packages.some((p) => p.id === trimmed)
  ) {
    return {
      ok: false,
      error: say(
        plainLang,
        `「${trimmed}」和当前局里已有的包重名，请换一个目录名。`,
        `"${trimmed}" collides with a package in this game; choose another directory name.`,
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
    return { ok: false, error: verified.error };
  }
  return { ok: true, id: trimmed, files: exportedFiles };
}
