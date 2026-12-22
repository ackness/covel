/**
 * Pure validation and text generation for author choices (`--keep`, `--drop`,
 * `--answer`, `--defaults`) against an existing CreateRecord and `idea.md`.
 * Never touches disk: returns the exact UTF-8 text to append and the updated record.
 */
import { flatText, pickPlainLanguage } from "../rules/index.js";
import { sha256Hex } from "./hash.js";
import type {
  ApplyChoicesResult,
  CreateChoices,
  CreateRecord,
  OpenQuestion,
  OpenSuggestion,
  PendingAppend,
  RejectedEntry,
} from "./types.js";

const ZH_HEADING = "## 已确认的补充";
const EN_HEADING = "## Confirmed additions";

export interface ApplyChoicesOptions {
  readonly idea: string;
  readonly record: CreateRecord;
  readonly choices: CreateChoices;
}

/** Validates choices against `idea` + `record`, producing append text and next record state. */
export function applyChoices(opts: ApplyChoicesOptions): ApplyChoicesResult {
  const { idea, record, choices } = opts;
  const currentHash = sha256Hex(idea);
  if (currentHash !== record.ideaHash) {
    return {
      ok: false,
      error:
        "idea.md has changed since the last organize; run covel create with --model to re-organize before applying choices.",
    };
  }

  const questionByNum = new Map<number, OpenQuestion>(
    record.questions.map((q) => [q.number, q]),
  );
  const suggestionByNum = new Map<number, OpenSuggestion>(
    record.suggestions.map((s) => [s.number, s]),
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
    return {
      ok: false,
      error: "No choices provided.",
    };
  }

  // Check validity and mutual contradictions across keep, drop, and answer.
  const dropSet = new Set(dropNums);

  for (const num of keepNums) {
    if (!Number.isInteger(num) || num < 1) {
      return { ok: false, error: `Invalid choice number "${num}".` };
    }
    if (dropSet.has(num)) {
      return {
        ok: false,
        error: `Contradictory choices for #${num}: cannot both --keep and --drop.`,
      };
    }
    if (answerMap.has(num)) {
      return {
        ok: false,
        error: `Contradictory choices for #${num}: cannot both --keep and --answer.`,
      };
    }
    if (questionByNum.has(num)) {
      return {
        ok: false,
        error: `#${num} is a question, not a suggestion; use --answer "${num}=..." or --defaults.`,
      };
    }
    if (!suggestionByNum.has(num)) {
      return {
        ok: false,
        error: `#${num} is not an open question or suggestion.`,
      };
    }
  }

  for (const num of dropNums) {
    if (!Number.isInteger(num) || num < 1) {
      return { ok: false, error: `Invalid choice number "${num}".` };
    }
    if (answerMap.has(num)) {
      return {
        ok: false,
        error: `Contradictory choices for #${num}: cannot both --drop and --answer.`,
      };
    }
    const q = questionByNum.get(num);
    if (q) {
      if (q.blocking) {
        return {
          ok: false,
          error: `#${num} is required before the world can be played and cannot be dropped; answer it with --answer or --defaults.`,
        };
      }
      continue;
    }
    if (!suggestionByNum.has(num)) {
      return {
        ok: false,
        error: `#${num} is not an open question or suggestion.`,
      };
    }
  }

  for (const [num, rawText] of answerMap) {
    if (!Number.isInteger(num) || num < 1) {
      return { ok: false, error: `Invalid choice number "${num}".` };
    }
    if (!questionByNum.has(num) && !suggestionByNum.has(num)) {
      return {
        ok: false,
        error: `#${num} is not an open question or suggestion.`,
      };
    }
    if (!rawText.trim()) {
      return {
        ok: false,
        error: `Answer for #${num} cannot be empty.`,
      };
    }
  }

  // Build ordered actions by open number so output is deterministic and readable.
  const effectiveAnswers = new Map<number, string>(answerMap);
  if (useDefaults) {
    for (const q of record.questions) {
      if (!effectiveAnswers.has(q.number) && !dropSet.has(q.number)) {
        effectiveAnswers.set(q.number, q.suggest);
      }
    }
  }

  const processedSet = new Set<number>([
    ...keepNums,
    ...dropNums,
    ...effectiveAnswers.keys(),
  ]);
  if (processedSet.size === 0) {
    return {
      ok: false,
      error: "No open questions to apply --defaults to.",
    };
  }

  const lang = pickPlainLanguage(record.world.language, idea);
  const bullets: string[] = [];
  const addedRejected: RejectedEntry[] = [];
  const processedNumbers = [...processedSet].sort((a, b) => a - b);

  for (const num of processedNumbers) {
    const q = questionByNum.get(num);
    if (q) {
      if (dropSet.has(num)) {
        addedRejected.push({ kind: "question", text: q.question });
      } else {
        const ans = flatText(effectiveAnswers.get(num)!);
        const qText = flatText(q.question);
        bullets.push(
          lang === "zh"
            ? `- 问：${qText} 答：${ans}`
            : `- Q: ${qText} A: ${ans}`,
        );
      }
      continue;
    }
    const s = suggestionByNum.get(num)!;
    if (dropSet.has(num)) {
      addedRejected.push({ kind: "suggestion", text: s.text });
    } else if (effectiveAnswers.has(num)) {
      bullets.push(`- ${flatText(effectiveAnswers.get(num)!)}`);
    } else {
      bullets.push(`- ${flatText(s.text)}`);
    }
  }

  const appendText = formatAppendChunk(idea, bullets, lang);
  const nextIdeaHash = appendText
    ? sha256Hex(`${idea}${appendText}`)
    : record.ideaHash;
  const nextRecord = applyProcessedToRecord(
    record,
    processedNumbers,
    addedRejected,
    nextIdeaHash,
  );

  return {
    ok: true,
    appendText,
    processedNumbers,
    rejected: addedRejected,
    nextRecord,
    changed: true,
  };
}

/** Formats the exact text chunk to append to `idea.md` in O_APPEND mode. */
export function formatAppendChunk(
  existingIdea: string,
  bullets: readonly string[],
  lang: "zh" | "en",
): string {
  if (bullets.length === 0) return "";
  const heading = lang === "zh" ? ZH_HEADING : EN_HEADING;
  const alreadyUnderHeading = endsUnderConfirmedHeading(existingIdea, heading);
  const body = `${bullets.join("\n")}\n`;

  if (existingIdea.length === 0) {
    return `${heading}\n\n${body}`;
  }
  const endsWithNewline = existingIdea.endsWith("\n");
  const endsWithBlankLine = /\r?\n[ \t]*\r?\n$/.test(existingIdea);
  if (alreadyUnderHeading) {
    return `${endsWithNewline ? "" : "\n"}${body}`;
  }
  const sep = endsWithBlankLine ? "" : endsWithNewline ? "\n" : "\n\n";
  return `${sep}${heading}\n\n${body}`;
}

/** True when the last Markdown heading in `idea` is already the confirmed-additions heading. */
function endsUnderConfirmedHeading(idea: string, heading: string): boolean {
  const lines = idea.replace(/\r\n?/g, "\n").split("\n");
  let lastHeading: string | undefined;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^#{1,6}(?:\s|$)/.test(trimmed)) lastHeading = trimmed;
  }
  return (
    lastHeading === heading ||
    lastHeading === ZH_HEADING ||
    lastHeading === EN_HEADING
  );
}

/** Applies a finished PendingAppend (or direct choice batch) to a CreateRecord. */
export function commitPendingAppend(
  record: CreateRecord,
  pending: PendingAppend,
  nextIdeaHash?: string,
): CreateRecord {
  return applyProcessedToRecord(
    record,
    pending.processedNumbers,
    pending.rejected,
    nextIdeaHash ?? record.ideaHash,
  );
}

function applyProcessedToRecord(
  record: CreateRecord,
  processedNumbers: readonly number[],
  addedRejected: readonly RejectedEntry[],
  nextIdeaHash: string,
): CreateRecord {
  const done = new Set(processedNumbers);
  const rejected = [...record.rejected];
  const seenRejected = new Set(
    rejected.map((r) => `${r.kind}\0${normalizeChoiceKey(r.text)}`),
  );
  for (const r of addedRejected) {
    const key = `${r.kind}\0${normalizeChoiceKey(r.text)}`;
    if (seenRejected.has(key)) continue;
    seenRejected.add(key);
    rejected.push(r);
  }
  const { pendingAppend: _cleared, ...rest } = record;
  return {
    ...rest,
    ideaHash: nextIdeaHash,
    questions: record.questions.filter((q) => !done.has(q.number)),
    suggestions: record.suggestions.filter((s) => !done.has(s.number)),
    rejected,
  };
}

export function normalizeChoiceKey(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}
