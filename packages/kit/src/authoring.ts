/** What `covel create` and `covel rules` both check and say. */
import path from "node:path";
import {
  assessWorldReadiness,
  buildLibrary,
  cleanSingleLine,
  countUnorganizedParagraphs,
  formatNextStepLines,
  IDEA_FILE,
  packageNeedsConsent,
  parseCreateRecord,
  RECORD_FILE,
  say,
  sha256Hex,
  splitIdea,
  type CreateRecord,
  type LoadedPackage,
  type PlainLanguage,
  type Problem,
  type RuleLockInspection,
} from "@covel/core";
import { formatProblem } from "./check.js";
import { readFileChecked } from "./read-dir.js";

/** Returns recorded plugin IDs missing from the currently provided `--with` packages. */
export function missingRecordPlugins(
  record: CreateRecord,
  withPkgs: readonly LoadedPackage[],
): string[] {
  const loaded = new Set(withPkgs.flatMap((p) => (p.info ? [p.info.id] : [])));
  return Object.keys(record.plugins)
    .sort()
    .filter((id) => !loaded.has(id));
}

/** Every `--with` package must load cleanly and be active next to the target; otherwise says why not. */
export function checkWithPackagesActive(opts: {
  readonly target?: LoadedPackage;
  readonly withPkgs: readonly LoadedPackage[];
  readonly withDirs: readonly string[];
  readonly lang: PlainLanguage;
}): string | undefined {
  const { target, withPkgs, withDirs, lang } = opts;
  if (withPkgs.length === 0) return undefined;
  const t = (zh: string, en: string) => say(lang, zh, en);
  const all = target ? [target, ...withPkgs] : withPkgs;
  const library = buildLibrary(all, { code: "unchecked" });
  const activeIds = new Set(library.packages.map((p) => p.id));
  const passedIds = new Set(all.map((p) => p.info?.id));
  // Without a target yet, `covel create` is about to make the world.
  const targetIsWorld = (target?.info?.kind ?? "world") === "world";
  const extraWorlds = withPkgs
    .filter((p) => p.info?.kind === "world")
    .slice(targetIsWorld ? 0 : 1);

  const lines = withPkgs.flatMap((pkg, i) => {
    const { info } = pkg;
    const explain = (problems: readonly Problem[]) =>
      problems
        .filter((p) => p.level === "error")
        .map((p) => formatProblem(p, withDirs[i]))
        .join(t("；", "; "));
    const inactive = info?.needs.filter((id) => !activeIds.has(id)) ?? [];
    const missing = inactive.filter((id) => !passedIds.has(id));
    let why = explain(pkg.problems);
    if (!why && extraWorlds.includes(pkg)) {
      why = t(
        "只能有一个世界，--with 请传插件目录",
        "only one world is allowed; pass plugin directories with --with",
      );
    } else if (!why && missing.length > 0) {
      why = t(
        `缺少依赖 ${missing.join("、")}，请用 --with <目录> 补上`,
        `missing ${missing.join(", ")}; add it with --with <dir>`,
      );
    } else if (!why && inactive.length > 0) {
      why = t(
        `它依赖的 ${inactive.join("、")} 没能启用`,
        `${inactive.join(", ")}, which it needs, is not active`,
      );
    } else if (!why && info && !activeIds.has(info.id)) {
      why = explain(library.problems.filter((p) => p.package === info.id));
    }
    if (!why) return [];
    const label = info
      ? `${cleanSingleLine(info.name)} (${info.id})`
      : withDirs[i]!;
    return [
      t(`${label} 启用不了：${why}。`, `${label} cannot be activated: ${why}.`),
    ];
  });
  return lines.length > 0 ? [...new Set(lines)].join("\n") : undefined;
}

/** Formats the plain-language post-confirm message (no lock filename) using the shared readiness/playability check. */
export function formatPostConfirmMessage(opts: {
  readonly dir: string;
  readonly withDirs: readonly string[];
  readonly withPkgs?: readonly LoadedPackage[];
  readonly inspection: RuleLockInspection;
  readonly confirmedNums: readonly number[];
  readonly lang: PlainLanguage;
  readonly modelSlot?: string;
  readonly configPath?: string;
}): string {
  const {
    dir,
    withDirs,
    withPkgs = [],
    inspection,
    confirmedNums,
    lang,
    modelSlot,
    configPath,
  } = opts;
  const t = (zh: string, en: string) => say(lang, zh, en);
  const head = t(
    `已确认第 ${confirmedNums.join("、")} 条，已记下。`,
    `Confirmed #${confirmedNums.join(", #")}; saved.`,
  );

  const root = path.resolve(dir);
  const { record, paraNumByText, ideaModified, unorganizedParagraphs } =
    readOptionalRecordContext(root);

  const pkgInfo = inspection.package.info;
  const pluginNeedsConsent =
    pkgInfo?.kind === "plugin"
      ? packageNeedsConsent(pkgInfo.id, [inspection.package, ...withPkgs])
      : false;

  const readiness = assessWorldReadiness(
    {
      inspection,
      withPackages: withPkgs,
      record,
      paraNumByText,
      ideaModified,
      unorganizedParagraphs,
      pluginNeedsConsent,
    },
    lang,
  );
  const nextLines = formatNextStepLines({
    readiness,
    record,
    commands: { dir, withDirs, modelSlot, configPath },
    lang,
  });
  return [head, ...readiness.statusLines, ...nextLines].join("\n");
}

/** Reads `idea.record.yaml` and `idea.md` for notes; a package may have neither. */
export function readOptionalRecordContext(root: string): {
  readonly record?: CreateRecord;
  readonly paraNumByText?: ReadonlyMap<string, number>;
  readonly ideaModified: boolean;
  readonly unorganizedParagraphs: number;
} {
  const read = (name: string) => {
    try {
      return readFileChecked(path.join(root, name), name);
    } catch {
      return undefined;
    }
  };
  const parsed = parseCreateRecord(read(RECORD_FILE) ?? "");
  const record = parsed.ok ? parsed.record : undefined;
  const idea = record && read(IDEA_FILE);
  if (!record || idea === undefined)
    return { record, ideaModified: false, unorganizedParagraphs: 0 };
  return {
    record,
    ideaModified: sha256Hex(idea) !== record.ideaHash,
    unorganizedParagraphs: countUnorganizedParagraphs(idea, record),
    // Reversed so a repeated paragraph keeps its first number.
    paraNumByText: new Map(
      splitIdea(idea)
        .map((p): [string, number] => [p.text, p.index])
        .reverse(),
    ),
  };
}

export const errorText = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);
