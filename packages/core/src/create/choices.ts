/**
 * Pure validation and text generation for author choices (`--keep`, `--drop`,
 * `--answer`, `--defaults`) against an existing CreateRecord and `idea.md`.
 * Never touches disk: returns the exact UTF-8 text to append and the updated record.
 */
import {
  flatText,
  pickPlainLanguage,
  type PlainLanguage,
} from "../rules/index.js";
import { sha256Hex } from "./hash.js";
import { CODE_FILE } from "./example-schema.js";
import {
  applyConflictChoice,
  conflictKey,
  mergeCode,
  mergePackageData,
  samePackageData,
  type PackageData,
} from "./merge.js";
import { derivePackageData } from "./record.js";
import { splitIdea, type IdeaParagraph } from "./split.js";
import type {
  ApplyChoicesResult,
  CreateChoices,
  CreateRecord,
  OpenConflict,
  OpenQuestion,
  OpenSuggestion,
  RejectedEntry,
  UnsettledItem,
} from "./types.js";

const ZH_HEADING = "## 已确认的补充";
const EN_HEADING = "## Confirmed additions";
const QA_ZH = { q: /^问[：:]\s*/, a: /^\s*答[：:]\s*\S/ };
const QA_EN = { q: /^q:\s*/i, a: /^\s*a:\s*\S/i };
// Newlines and tabs stay: flatText collapses them.
const CONTROL_CHARS = new RegExp(
  "[\\x00-\\x08\\x0b\\x0c\\x0e-\\x1f\\x7f]",
  "g",
);

/** Bilingual text picker shared across author-facing create messages. */
export const say = (lang: PlainLanguage, zh: string, en: string): string =>
  lang === "zh" ? zh : en;

/** Strips non-whitespace control characters and collapses whitespace into one line. */
export const cleanSingleLine = (text: string): string =>
  flatText(text.replace(CONTROL_CHARS, ""));

export interface ApplyChoicesOptions {
  readonly idea: string;
  readonly record: CreateRecord;
  readonly choices: CreateChoices;
  /** Current parsed `package.yaml` on disk, needed when resolving merge conflicts. */
  readonly disk?: PackageData;
  /** Current `code/index.js` on disk, needed when resolving code merge conflicts. */
  readonly diskCode?: string;
}

/** Validates choices against `idea` + `record`, producing append text and next record state. */
export function applyChoices(opts: ApplyChoicesOptions): ApplyChoicesResult {
  const { idea, record, choices, disk, diskCode } = opts;
  const lang = pickPlainLanguage(record.package.language, idea);
  const fail = (zh: string, en: string): ApplyChoicesResult => ({
    ok: false,
    error: say(lang, zh, en),
  });

  if (sha256Hex(idea) !== record.ideaHash) {
    return fail(
      "idea.md 在上次整理之后被修改过，不能直接应用选择；请先带 --model 重新整理。",
      "idea.md has changed since the last organize; run covel create with --model to re-organize before applying choices.",
    );
  }

  const questionByNum = new Map<number, OpenQuestion>(
    record.questions.map((q) => [q.number, q]),
  );
  const suggestionByNum = new Map<number, OpenSuggestion>(
    record.suggestions.map((s) => [s.number, s]),
  );
  const conflictByNum = new Map<number, OpenConflict>(
    (record.conflicts ?? []).map((c) => [c.number, c]),
  );
  const keepNums = [...new Set(choices.keep ?? [])];
  const dropNums = [...new Set(choices.drop ?? [])];
  const answerMap = choices.answers ?? new Map<number, string>();
  const useDefaults = choices.defaults === true;

  if (
    keepNums.length === 0 &&
    dropNums.length === 0 &&
    answerMap.size === 0 &&
    !useDefaults
  ) {
    return fail("没有提供任何选择。", "No choices provided.");
  }

  const dropSet = new Set(dropNums);
  const badNum = (n: number) =>
    fail(`无效的编号「${n}」。`, `Invalid choice number "${n}".`);
  const notOpen = (n: number) =>
    fail(
      `#${n} 不是当前待处理的问题、补充或冲突。`,
      `#${n} is not an open question, suggestion, or conflict.`,
    );
  const conflict = (n: number, a: string, b: string) =>
    fail(
      `#${n} 的选择互相矛盾：不能同时 ${a} 和 ${b}。`,
      `Contradictory choices for #${n}: cannot both ${a} and ${b}.`,
    );

  for (const num of keepNums) {
    if (!Number.isInteger(num) || num < 1) return badNum(num);
    if (dropSet.has(num)) return conflict(num, "--keep", "--drop");
    if (answerMap.has(num)) return conflict(num, "--keep", "--answer");
    if (questionByNum.has(num)) {
      return fail(
        `#${num} 是问题，不是补充；请用 --answer "${num}=..." 或 --defaults。`,
        `#${num} is a question, not a suggestion; use --answer "${num}=..." or --defaults.`,
      );
    }
    if (!suggestionByNum.has(num) && !conflictByNum.has(num))
      return notOpen(num);
  }

  for (const num of dropNums) {
    if (!Number.isInteger(num) || num < 1) return badNum(num);
    if (answerMap.has(num)) return conflict(num, "--drop", "--answer");
    const q = questionByNum.get(num);
    if (q) {
      if (q.blocking) {
        return fail(
          `#${num} 是必答问题，不能删掉；请用 --answer 或 --defaults 回答。`,
          `#${num} is required before the world can be played and cannot be dropped; answer it with --answer or --defaults.`,
        );
      }
      continue;
    }
    if (!suggestionByNum.has(num) && !conflictByNum.has(num))
      return notOpen(num);
  }

  if (!record.was || !disk) {
    const missing = [...keepNums, ...dropNums].find((n) =>
      conflictByNum.has(n),
    );
    if (missing !== undefined) {
      return fail(
        `缺少磁盘上的 package.yaml，无法处理冲突 #${missing}。`,
        `Cannot resolve conflict #${missing} without package.yaml on disk.`,
      );
    }
  }

  const effectiveAnswers = new Map<number, string>();
  for (const [num, rawText] of answerMap) {
    if (!Number.isInteger(num) || num < 1) return badNum(num);
    if (conflictByNum.has(num)) {
      return fail(
        `#${num} 是文档和手改的冲突，不能用 --answer；请用 --keep ${num}（留手改的）或 --drop ${num}（用文档的）。`,
        `#${num} is a conflict between the document and a hand edit and cannot use --answer; use --keep ${num} (keep hand edit) or --drop ${num} (use document).`,
      );
    }
    if (!questionByNum.has(num) && !suggestionByNum.has(num)) {
      return notOpen(num);
    }
    const clean = cleanSingleLine(rawText);
    if (!clean) {
      return fail(
        `#${num} 的回答不能为空。`,
        `Answer for #${num} cannot be empty.`,
      );
    }
    effectiveAnswers.set(num, clean);
  }

  if (useDefaults) {
    for (const q of record.questions) {
      if (effectiveAnswers.has(q.number) || dropSet.has(q.number)) continue;
      const clean = cleanSingleLine(q.suggest);
      if (!clean) {
        return fail(
          `#${q.number} 的建议内容无效，请用 --answer 手动回答。`,
          `Suggested answer for #${q.number} is empty after cleaning; answer with --answer.`,
        );
      }
      effectiveAnswers.set(q.number, clean);
    }
  }

  const processedNumbers = [
    ...new Set([...keepNums, ...dropNums, ...effectiveAnswers.keys()]),
  ].sort((a, b) => a - b);
  if (processedNumbers.length === 0) {
    return fail(
      "当前没有待回答的问题可以应用 --defaults。",
      "No open questions to apply --defaults to.",
    );
  }

  const bullets: string[] = [];
  const addedRejected: RejectedEntry[] = [];
  let nextWas = record.was;
  let nextWasCode = record.wasCode;
  const nextPkgData =
    nextWas && disk && processedNumbers.some((n) => conflictByNum.has(n))
      ? derivePackageData(record)
      : undefined;

  for (const num of processedNumbers) {
    const c = conflictByNum.get(num);
    if (c) {
      if (c.part === CODE_FILE) {
        nextWasCode = dropSet.has(num) ? diskCode : record.code;
      } else {
        nextWas = applyConflictChoice(
          nextWas!,
          disk!,
          nextPkgData!,
          c,
          dropSet.has(num) ? "drop" : "keep",
        );
      }
      continue;
    }
    const q = questionByNum.get(num);
    if (q) {
      if (dropSet.has(num)) {
        addedRejected.push({ kind: "question", text: q.question });
      } else {
        const qText = cleanSingleLine(q.question);
        const ans = effectiveAnswers.get(num)!;
        bullets.push(
          say(lang, `- 问：${qText} 答：${ans}`, `- Q: ${qText} A: ${ans}`),
        );
      }
      continue;
    }
    const s = suggestionByNum.get(num)!;
    if (dropSet.has(num)) {
      addedRejected.push({ kind: "suggestion", text: s.text });
    } else if (effectiveAnswers.has(num)) {
      bullets.push(`- ${effectiveAnswers.get(num)!}`);
    } else {
      const cleanText = cleanSingleLine(s.text);
      if (!cleanText) {
        return fail(
          `#${s.number} 的补充内容无效，请用 --answer 改写或 --drop 删掉。`,
          `Suggestion #${s.number} text is empty after cleaning; edit with --answer or drop with --drop.`,
        );
      }
      bullets.push(`- ${cleanText}`);
    }
  }

  const appendText = formatAppendChunk(idea, bullets, lang);
  const done = new Set(processedNumbers);
  const known = new Set(
    record.rejected.map((r) => `${r.kind}\0${normalizeChoiceKey(r.text)}`),
  );
  const remainingConflicts = (record.conflicts ?? []).filter(
    (c) => !done.has(c.number),
  );
  const { conflicts: _dropped, wasCode: _wc, ...baseRecord } = record;
  return {
    ok: true,
    appendText,
    nextRecord: {
      ...baseRecord,
      ideaHash: sha256Hex(`${idea}${appendText}`),
      questions: record.questions.filter((q) => !done.has(q.number)),
      suggestions: record.suggestions.filter((s) => !done.has(s.number)),
      rejected: [
        ...record.rejected,
        ...addedRejected.filter(
          (r) => !known.has(`${r.kind}\0${normalizeChoiceKey(r.text)}`),
        ),
      ],
      ...(nextWas !== undefined ? { was: nextWas } : {}),
      ...(nextWas !== undefined && nextWasCode !== undefined
        ? { wasCode: nextWasCode }
        : {}),
      ...(remainingConflicts.length > 0
        ? { conflicts: remainingConflicts }
        : {}),
    },
  };
}

function formatAppendChunk(
  existingIdea: string,
  bullets: readonly string[],
  lang: PlainLanguage,
): string {
  if (bullets.length === 0) return "";
  const heading = lang === "zh" ? ZH_HEADING : EN_HEADING;
  const body = `${bullets.join("\n")}\n`;
  if (existingIdea.length === 0) return `${heading}\n\n${body}`;
  const endsWithNewline = existingIdea.endsWith("\n");
  if (endsUnderConfirmedHeading(existingIdea)) {
    return `${endsWithNewline ? "" : "\n"}${body}`;
  }
  const endsWithBlankLine = /\r?\n[ \t]*\r?\n$/.test(existingIdea);
  const sep = endsWithBlankLine ? "" : endsWithNewline ? "\n" : "\n\n";
  return `${sep}${heading}\n\n${body}`;
}

const splitDocLines = (idea: string): string[] =>
  (idea.startsWith("\uFEFF") ? idea.slice(1) : idea).split(/\r\n?|\n/);

function endsUnderConfirmedHeading(idea: string): boolean {
  let lastHeading: string | undefined;
  for (const line of splitDocLines(idea)) {
    const trimmed = line.trim();
    if (/^#{1,6}(?:\s|$)/.test(trimmed)) lastHeading = trimmed;
  }
  return lastHeading === ZH_HEADING || lastHeading === EN_HEADING;
}

/** Derives paragraph hashes that need retry from the quotes cited by `unsettled` entries. */
export function unsettledParagraphHashes(
  unsettled: readonly UnsettledItem[] | undefined,
): Set<string> {
  const out = new Set<string>();
  for (const entry of unsettled ?? []) {
    for (const q of entry.from) out.add(sha256Hex(q));
  }
  return out;
}

/** Counts paragraphs in `idea` absent from `paragraphHashes` or cited by an `unsettled` entry. */
export function countUnorganizedParagraphs(
  idea: string | readonly IdeaParagraph[],
  record: Pick<CreateRecord, "paragraphHashes" | "unsettled">,
): number {
  const seen = new Set(record.paragraphHashes);
  const retry = unsettledParagraphHashes(record.unsettled);
  return (typeof idea === "string" ? splitIdea(idea) : idea).filter((p) => {
    if (p.text === ZH_HEADING || p.text === EN_HEADING) return false;
    const hash = sha256Hex(p.text);
    return !seen.has(hash) || retry.has(hash);
  }).length;
}

const withoutBullet = (line: string): string =>
  cleanSingleLine(line).replace(/^[-*+]\s+/, "");

export function normalizeChoiceKey(text: string): string {
  return cleanSingleLine(text).toLowerCase();
}

/**
 * The record without questions/suggestions already settled in `idea`, and
 * with `was`/conflicts reconciled against `disk`: if merging `was` with `disk`
 * produces `disk` cleanly, the package already caught up so `was` is dropped.
 */
export function withoutSettled(
  record: CreateRecord,
  idea: string,
  disk?: PackageData,
  diskCode?: string,
): CreateRecord {
  let was = record.was;
  let wasCode = record.wasCode;
  let conflicts = record.conflicts;
  if (was && disk) {
    const merged = mergePackageData(was, disk, derivePackageData(record));
    const codeMerged = mergeCode(wasCode, diskCode, record.code);
    const allConflicts = [
      ...merged.conflicts,
      ...(codeMerged.conflict ? [codeMerged.conflict] : []),
    ];
    if (
      allConflicts.length === 0 &&
      samePackageData(merged.data, disk) &&
      codeMerged.code === diskCode
    ) {
      was = undefined;
      wasCode = undefined;
      conflicts = undefined;
    } else if (conflicts?.length) {
      const live = new Set(allConflicts.map(conflictKey));
      conflicts = conflicts.filter((c) => live.has(conflictKey(c)));
    }
  }
  const { was: _w, wasCode: _wc, conflicts: _c, ...rest } = record;
  return {
    ...rest,
    questions: record.questions.filter((q) => !isAnswered(idea, q.question)),
    suggestions: record.suggestions.filter((s) => !isStated(idea, s.text)),
    ...(was !== undefined ? { was } : {}),
    ...(was !== undefined && wasCode !== undefined ? { wasCode } : {}),
    ...(conflicts && conflicts.length > 0 ? { conflicts } : {}),
  };
}

/** True when `idea` says `text` in a line of its own, as a kept suggestion is written. */
export function isStated(idea: string, text: string): boolean {
  const key = normalizeChoiceKey(text);
  return splitDocLines(idea).some(
    (line) => normalizeChoiceKey(withoutBullet(line)) === key,
  );
}

/** Returns true if any single line of `idea` answers `question` (Q/A prefix + non-empty answer). */
export function isAnswered(idea: string, question: string): boolean {
  const qKey = normalizeChoiceKey(question);
  if (!qKey) return false;
  for (const rawLine of splitDocLines(idea)) {
    const line = withoutBullet(rawLine);
    const pair = QA_ZH.q.test(line)
      ? QA_ZH
      : QA_EN.q.test(line)
        ? QA_EN
        : undefined;
    if (!pair) continue;
    const rest = line.replace(pair.q, "").toLowerCase();
    if (!rest.startsWith(qKey)) continue;
    const after = rest.slice(qKey.length);
    if (
      pair.a.test(after) &&
      (pair === QA_ZH || !/^[a-z0-9]/.test(after) || !/[a-z0-9]$/.test(qKey))
    )
      return true;
  }
  return false;
}
