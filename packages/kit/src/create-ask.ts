/** The author's choices for `covel create`: from flags, or asked one by one in a terminal. */
import { writeSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import {
  say,
  type CreateChoices,
  type CreateRecord,
  type PlainLanguage,
} from "@covel/core";

export interface CreateIO {
  write(text: string): void;
  error(text: string): void;
  readLine?(prompt: string): Promise<string | null>;
  readonly interactive?: boolean;
}

export interface ChoiceFlags {
  readonly keep?: readonly string[];
  readonly drop?: readonly string[];
  readonly answer?: readonly string[];
  readonly defaults?: boolean;
}

export const hasChoiceFlags = (flags: ChoiceFlags): boolean =>
  Boolean(
    flags.keep?.length ||
    flags.drop?.length ||
    flags.answer?.length ||
    flags.defaults,
  );

const positiveInt = (text: string): number | undefined =>
  /^\d+$/.test(text) && Number(text) >= 1 ? Number(text) : undefined;

/** Throws when a flag cannot be read. */
export function parseChoiceFlags(
  flags: ChoiceFlags,
  lang: PlainLanguage,
): CreateChoices {
  const bad = (zh: string, en: string) => new Error(say(lang, zh, en));

  const numbers = (list: readonly string[] = [], flag: string) =>
    list
      .flatMap((entry) => entry.split(","))
      .map((entry) => {
        const text = entry.trim();
        if (text.toLowerCase() === "all")
          throw bad(
            `${flag} 不支持 "all"，请指定具体编号，例如 ${flag} 1,3`,
            `${flag} does not accept "all"; specify numbers like "${flag} 1,3"`,
          );
        const number = positiveInt(text);
        if (number === undefined)
          throw bad(
            `${flag} 中的编号「${text}」无效（请用正整数，例如 "1,3"）`,
            `Invalid number "${text}" in ${flag} (use positive numbers like "1,3")`,
          );
        return number;
      });

  const answers = new Map<number, string>();
  for (const raw of flags.answer ?? []) {
    const [, before = "", after = ""] = /^([^=]*)=(.*)$/s.exec(raw) ?? [];
    const number = positiveInt(before.trim());
    const text = after.trim();
    if (number === undefined || !text)
      throw bad(
        `--answer "${raw}" 格式不对，应为 "<编号>=<回答>"`,
        `Invalid --answer "${raw}": expected "<number>=<text>"`,
      );
    if (answers.has(number))
      throw bad(
        `--answer 重复指定了 #${number}`,
        `Duplicate --answer for #${number}`,
      );
    answers.set(number, text);
  }
  return {
    keep: numbers(flags.keep, "--keep"),
    drop: numbers(flags.drop, "--drop"),
    answers,
    defaults: flags.defaults === true,
  };
}

/**
 * Asks about every open conflict, question, and suggestion until the author stops. Each
 * choice comes out as soon as it is made, so that it can be saved right away.
 */
export async function* askChoices(
  record: CreateRecord,
  conflicts: readonly { readonly number: number; readonly text: string }[],
  readLine: NonNullable<CreateIO["readLine"]>,
  print: (text: string) => void,
  lang: PlainLanguage,
): AsyncGenerator<CreateChoices, void> {
  const t = (zh: string, en: string) => say(lang, zh, en);
  const answer = (number: number, text: string): CreateChoices => ({
    answers: new Map([[number, text]]),
  });

  const { questions, suggestions } = record;
  const open = [
    conflicts.length > 0 &&
      t(`${conflicts.length} 处冲突`, `${conflicts.length} conflict(s)`),
    questions.length > 0 &&
      t(`${questions.length} 个问题`, `${questions.length} question(s)`),
    suggestions.length > 0 &&
      t(`${suggestions.length} 条补充`, `${suggestions.length} suggestion(s)`),
  ].filter(Boolean);
  print(
    t(
      `\n还有 ${open.join("、")}。答一条存一条，想停随时按 Ctrl+C，下次接着问。`,
      `\n${open.join(" and ")} to go through. Every answer is saved at once; press Ctrl+C to stop at any time and go on later.`,
    ),
  );

  for (const { number, text } of conflicts) {
    print(`\n${t(`冲突 #${number}：${text}`, `Conflict #${number}: ${text}`)}`);
    for (;;) {
      const reply = await readLine(
        t(
          "留哪边？（k=留手改的 / d=用文档的 / 直接回车=暂不决定）：",
          "Which side? (k=keep hand edit / d=use document / Enter=decide later): ",
        ),
      );
      if (reply === null) return;
      const trimmed = reply.trim();
      if (!trimmed) break;
      if (/^(?:k|keep|留|手改|留手改)$/i.test(trimmed)) {
        yield { keep: [number] };
        break;
      }
      if (/^(?:d|drop|文档|用文档|删)$/i.test(trimmed)) {
        yield { drop: [number] };
        break;
      }
      print(
        t(
          "请输入 k（留手改的）、d（用文档的），或直接回车暂不决定。",
          "Enter k (keep hand edit), d (use document), or press Enter to decide later.",
        ),
      );
    }
  }
  const blockingFirst = [...questions].sort(
    (a, b) =>
      Number(Boolean(b.blocking)) - Number(Boolean(a.blocking)) ||
      a.number - b.number,
  );
  for (const q of blockingFirst) {
    const tag = q.blocking ? t("[必答] ", "[required] ") : "";
    print(
      [
        "",
        t(
          `${tag}问题 #${q.number}：${q.question}`,
          `${tag}Question #${q.number}: ${q.question}`,
        ),
        t(`  原因：${q.why}`, `  Why: ${q.why}`),
        t(`  建议：${q.suggest}`, `  Suggested: ${q.suggest}`),
      ].join("\n"),
    );
    const reply = await readLine(
      t(
        "你的回答（直接回车采用建议）：",
        "Your answer (press Enter for suggestion): ",
      ),
    );
    if (reply === null) return;
    yield answer(q.number, reply.trim() || q.suggest);
  }

  for (const s of suggestions) {
    print(
      [
        "",
        t(
          `补充 #${s.number}：${s.title}`,
          `Suggestion #${s.number}: ${s.title}`,
        ),
        t(`  内容：${s.text}`, `  Addition: ${s.text}`),
        t(`  原因：${s.why}`, `  Why: ${s.why}`),
      ].join("\n"),
    );
    const reply = await readLine(
      t(
        "是否保留？（y=保留 / 直接回车=不留 / 输入改写内容）：",
        "Keep? (y=keep / Enter=drop / type modified text): ",
      ),
    );
    if (reply === null) return;
    const trimmed = reply.trim();
    if (!trimmed || /^(?:n|no|不|不留|删|否)$/i.test(trimmed))
      yield { drop: [s.number] };
    else if (/^(?:y|yes|是|留|保留)$/i.test(trimmed))
      yield { keep: [s.number] };
    else yield answer(s.number, trimmed);
  }
}

export const isYes = (reply: string | null): boolean =>
  reply !== null && /^(?:y|yes|是|确认)$/i.test(reply.trim());

/** Writes all bytes synchronously to stdout/stderr fd so pipe output lands before disk mutations. */
function writeFdSync(fd: 1 | 2, text: string): void {
  const buf = Buffer.from(`${text}\n`, "utf-8");
  let offset = 0;
  while (offset < buf.length) {
    try {
      offset += writeSync(fd, buf, offset, buf.length - offset);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EINTR" || code === "EAGAIN") continue;
      throw err;
    }
  }
}

export function createTerminalCreateIO(): {
  readonly io: CreateIO;
  close(): void;
} {
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const rl = interactive
    ? createInterface({ input: process.stdin, output: process.stdout })
    : undefined;
  // Readline would take Ctrl+C for the end of the answers, and the run would go on and ask a
  // model. Everything is saved as it goes, so stopping right away loses nothing.
  rl?.on("SIGINT", () => {
    process.stdout.write("\n");
    process.exit(130);
  });
  return {
    io: {
      interactive,
      write: (text) => writeFdSync(1, text),
      error: (text) => writeFdSync(2, text),
      ...(rl
        ? {
            async readLine(prompt: string): Promise<string | null> {
              try {
                return await rl.question(prompt);
              } catch {
                return null;
              }
            },
          }
        : {}),
    },
    close: () => rl?.close(),
  };
}
