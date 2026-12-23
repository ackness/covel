/** Tells the author which command to run next, ready to copy. */
import type { PlainLanguage } from "../rules/index.js";
import { say } from "./choices.js";
import type { NextStep, Readiness } from "./readiness.js";

export interface CommandOptions {
  readonly dir: string;
  readonly withDirs?: readonly string[];
  /** Target world directory for an extension (`covel play <worldDir> --with <dir>`). */
  readonly worldDir?: string;
  /** True when the package contains `code/index.js` so suggested commands include `--allow-code`. */
  readonly hasCode?: boolean;
  readonly modelSlot?: string;
  readonly configPath?: string;
}

/** POSIX-literal single-quoting; path arguments starting with `-` get `./` prefixed. */
export function quoteShellArg(arg: string, asPath = true): string {
  const value = asPath && arg.startsWith("-") ? `./${arg}` : arg;
  if (/^[\w./:@%+=,-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** Explains `<模型>`, on its own line after any command that has it. */
export function modelSlotNote(lang: PlainLanguage): string {
  return say(
    lang,
    "其中 <模型> 填你在 llm.toml 里起的名字。",
    "Replace <model> with a slot name from your llm.toml.",
  );
}

/** All steps with what each is for, or just the first one that matters now. */
export function formatNextSteps(
  { steps, canOpen }: Readiness,
  options: CommandOptions,
  lang: PlainLanguage,
  show: "all" | "first",
): string[] {
  const t = (zh: string, en: string) => say(lang, zh, en);
  const dir = quoteShellArg(options.dir);
  const target = [
    dir,
    ...(options.withDirs ?? []).map((d) => quoteShellArg(d)),
  ].join(" --with ");
  const config = options.configPath
    ? ` --config ${quoteShellArg(options.configPath)}`
    : "";
  const { modelSlot } = options;
  const codeFlag = options.hasCode ? " --allow-code" : "";
  const model = ` --model ${modelSlot === undefined ? t("<模型>", "<model>") : quoteShellArg(modelSlot, false)}${config}`;
  const create = `covel create ${target}${model}${codeFlag}`;
  const play = `covel play ${target}${config}${codeFlag}`;
  const useWorld = options.worldDir
    ? quoteShellArg(options.worldDir)
    : t("<世界>", "<world>");
  const extraWith = (options.withDirs ?? [])
    .filter((d) => d !== options.worldDir)
    .map((d) => quoteShellArg(d));
  const usePlay = `covel play ${[useWorld, dir, ...extraWith].join(" --with ")}${config}${codeFlag}`;
  const check = `covel check ${target}${codeFlag}`;
  const next = t("下一步：", "Next: ");
  const handle = t(
    "处理问题或补充并继续整理：",
    "Handle questions/suggestions and re-organize: ",
  );

  const texts: Record<NextStep, readonly [purpose: string, action: string]> = {
    fix: [
      next,
      t(
        `先修好上面的问题，再运行 ${check}`,
        `fix the error(s) above, then run ${check}`,
      ),
    ],
    use: [t("配合世界试玩：", "Play with a world: "), usePlay],
    organize: [t("继续整理：", "Organize now: "), create],
    resolve: [
      t("解决冲突：", "Resolve conflicts: "),
      t(
        `covel create ${target}${config}${codeFlag} --keep <编号>（留手改的）或 --drop <编号>（用文档的）`,
        `covel create ${target}${config}${codeFlag} --keep <n> (keep hand edit) or --drop <n> (use document)`,
      ),
    ],
    answer: [handle, create],
    choose: [handle, create],
    confirm: [
      t("确认规则与效果：", "Confirm rules and effects: "),
      `covel rules ${target} --confirm all${config}`,
    ],
    translate: [
      t("翻译规则与效果：", "Translate rules and effects: "),
      `covel rules ${target}${model}`,
    ],
    clarify: [
      t(
        "有句子没看懂，请改写 idea.md 中对应的句子后再整理：",
        "Some sentences could not be understood; clarify them in idea.md and re-organize: ",
      ),
      create,
    ],
    play: [t("开始试玩：", "Play now: "), play],
  };

  // What may stay open is not the one thing that matters now.
  const shown =
    show === "first"
      ? steps.filter((step) => step !== "choose").slice(0, 1)
      : steps.filter(
          (step) => (step !== "play" && step !== "use") || steps.length === 1,
        );
  const lines = shown.flatMap((step) => {
    const [purpose, action] = texts[step];
    const line = (show === "first" ? next : purpose) + action;
    if (step === "answer" || step === "choose") {
      return [
        line,
        t(
          '直接运行会在终端逐条问；也可以在后面加参数：--answer "编号=回答"、--keep 编号、--drop 编号、--defaults（问题都按建议）。',
          'Run as-is to answer interactively in the terminal, or append: --answer "<n>=<answer>", --keep <n>, --drop <n>, --defaults (use suggested answers).',
        ),
      ];
    }
    if (step === "confirm" && show === "all") {
      return [
        line,
        t(
          "如果某条译得不对，请把 idea.md 里那句话写得更明白（写出名字，不用“他”），再整理一次。",
          'If a translation looks wrong, clarify that sentence in idea.md (use exact names instead of pronouns like "he/she") and re-organize.',
        ),
      ];
    }
    return [line];
  });
  if (modelSlot === undefined && lines.some((line) => line.includes(model)))
    lines.push(modelSlotNote(lang));
  if (canOpen && !shown.includes("play"))
    lines.push(t(`也可以先试玩：${play}`, `Or play now: ${play}`));
  return lines;
}
