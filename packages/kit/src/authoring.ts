/** What `covel create` and `covel rules` both check and say. */
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assessReadiness,
  buildLibrary,
  cleanSingleLine,
  CODE_FILE,
  formatNextSteps,
  GENERATED_PACKAGE_FILE,
  IDEA_FILE,
  loadPackage,
  parseCreateRecord,
  parsePackageYaml,
  RECORD_FILE,
  say,
  withoutSettled,
  type AvailablePlugin,
  type CommandOptions,
  type CreateRecord,
  type LoadedPackage,
  type PlainLanguage,
  type Problem,
  type RuleLockInspection,
} from "@covel/core";
import { formatProblem } from "./check.js";
import { readFileChecked, readPackageDir } from "./read-dir.js";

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
  const extraWorlds = withPkgs
    .filter((p) => p.info?.kind === "world")
    .slice(target?.info?.kind === "world" ? 0 : 1);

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

/** Sets `worldDir` when `--with` includes a world, for `covel play <world> --with <plugin>`. */
export function commandsWithWorld(
  commands: CommandOptions,
  withPackages: readonly LoadedPackage[],
): CommandOptions {
  if (commands.worldDir !== undefined) return commands;
  const worldIdx = withPackages.findIndex((p) => p.info?.kind === "world");
  return worldIdx >= 0
    ? { ...commands, worldDir: commands.withDirs?.[worldIdx] }
    : commands;
}

/** What the author reads after confirming: what is in force, what is not, and what to do next. */
export function formatPostConfirmMessage(opts: {
  readonly commands: CommandOptions;
  readonly withPackages: readonly LoadedPackage[];
  readonly inspection: RuleLockInspection;
  readonly confirmed: readonly number[];
  readonly lang: PlainLanguage;
}): string {
  const { commands, withPackages, inspection, confirmed, lang } = opts;
  const readiness = assessReadiness(
    { ...readOrigin(commands.dir), inspection, withPackages },
    lang,
  );
  const hasCode =
    inspection.package.hasCode || withPackages.some((p) => p.hasCode);
  const baseCommands = commandsWithWorld(commands, withPackages);
  return [
    say(
      lang,
      `已确认第 ${confirmed.join("、")} 条，已记下。`,
      `Confirmed #${confirmed.join(", #")}; saved.`,
    ),
    ...readiness.statusLines,
    ...formatNextSteps(
      readiness,
      hasCode ? { ...baseCommands, hasCode: true } : baseCommands,
      lang,
      "first",
    ),
  ].join("\n");
}

/** Discovers official coded plugins in `library/` dynamically from their `package.yaml` headers. */
export function loadOfficialCodedPlugins(): AvailablePlugin[] {
  const libDir = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../../library",
  );
  if (!existsSync(libDir)) return [];
  const out: AvailablePlugin[] = [];
  for (const name of readdirSync(libDir).sort()) {
    try {
      const pkg = loadPackage(readPackageDir(path.join(libDir, name)));
      const desc = pkg.info?.description?.trim();
      if (pkg.hasCode && pkg.info?.kind === "plugin" && desc) {
        out.push({ id: pkg.info.id, description: cleanSingleLine(desc) });
      }
    } catch {
      // Unreadable or non-directory entries are skipped so authoring falls back cleanly.
    }
  }
  return out;
}

/** The document and record a package was made from; it may have neither. */
export function readOrigin(dir: string): {
  readonly record?: CreateRecord;
  readonly idea?: string;
} {
  const read = (name: string) => {
    try {
      return readFileChecked(path.join(path.resolve(dir), name), name);
    } catch {
      return undefined;
    }
  };
  const parsed = parseCreateRecord(read(RECORD_FILE) ?? "");
  if (!parsed.ok) return {};
  const idea = read(IDEA_FILE);
  const pkg = parsePackageYaml(read(GENERATED_PACKAGE_FILE) ?? "");
  const diskCode = read(CODE_FILE);
  const disk = pkg.ok
    ? diskCode !== undefined
      ? { ...pkg.data, code: diskCode }
      : pkg.data
    : undefined;
  return { record: withoutSettled(parsed.record, idea ?? "", disk), idea };
}

export const errorText = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);
