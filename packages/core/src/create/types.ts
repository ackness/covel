/**
 * Data structures for `covel create`: the record persisted in `idea.record.yaml`,
 * choice selection, organize inputs/outputs, and crash-recovery markers.
 */
import type { Json, LoadedPackage, Model } from "../types.js";

export const IDEA_FILE = "idea.md";
export const RECORD_FILE = "idea.record.yaml";
export const GENERATED_PACKAGE_FILE = "package.yaml";
export const GENERATED_ITEMS_FILE = "items.yaml";

export interface WorldMeta {
  readonly id: string;
  readonly name: string;
  readonly language: string;
}

export interface RecordedStart {
  readonly item: string;
  readonly from: readonly string[];
}

export interface RecordedItem {
  readonly from: readonly string[];
  /** Raw item mapping including `type` and `id`; `rule` drops `id` when deriving `items.yaml`. */
  readonly item: Readonly<Record<string, Json>>;
}

export interface OpenQuestion {
  readonly number: number;
  readonly question: string;
  readonly why: string;
  readonly suggest: string;
  readonly blocking?: boolean;
}

export interface OpenSuggestion {
  readonly number: number;
  readonly title: string;
  readonly text: string;
  readonly why: string;
}

export interface RejectedEntry {
  readonly kind: "question" | "suggestion";
  readonly text: string;
}

export interface GeneratedFileHashes {
  readonly "package.yaml": string;
  readonly "items.yaml": string;
}

/** Recorded before appending to `idea.md` so an interrupted append can resume cleanly. */
export interface PendingAppend {
  readonly beforeHash: string;
  readonly beforeSize: number;
  readonly text: string;
  readonly processedNumbers: readonly number[];
  readonly rejected: readonly RejectedEntry[];
}

/** Pending rejected item carried across runs until fixed, removed, or its quotes vanish. */
export interface UnsettledItem {
  /** Valid item ID, or monotonic anonymous key ("!1", "!2", ...). */
  readonly key: string;
  /** Where it was submitted when it is no item: a plugin's table may be called "question" too. */
  readonly list?: "questions" | "suggestions";
  readonly type: string;
  readonly name?: string;
  readonly reason: string;
  /** Original paragraph quotes cited by this entry (empty if no valid paragraph was cited). */
  readonly from: readonly string[];
}

export interface CreateRecord {
  /** SHA-256 hex of `idea.md` after the last organize or clean tool append. */
  readonly ideaHash: string;
  /** SHA-256 hashes of every paragraph at the last organize, to detect new/changed paragraphs. */
  readonly paragraphHashes: readonly string[];
  /** Pending rejected items carried across runs; their quotes derive paragraphs needing retry. */
  readonly unsettled?: readonly UnsettledItem[];
  /** Monotonic next anonymous key number ("!1", "!2", ...), never reused. */
  readonly nextUnsettled?: number;
  /** Sorted map from plugin package ID to SHA-256 hash of its type definitions and descriptions. */
  readonly plugins: Readonly<Record<string, string>>;
  readonly world: WorldMeta;
  readonly start?: RecordedStart;
  /** Sorted plugin package IDs whose types are actually used in `items`. */
  readonly suggests: readonly string[];
  readonly items: readonly RecordedItem[];
  /** Monotonic next number for questions and suggestions (never reused). */
  readonly nextNumber: number;
  readonly questions: readonly OpenQuestion[];
  readonly suggestions: readonly OpenSuggestion[];
  readonly rejected: readonly RejectedEntry[];
  /** SHA-256 hashes of generated files from the last completed (or in-flight) write. */
  readonly files?: GeneratedFileHashes;
  /** Present during the 3-step package swap so `covel rules` pauses and `covel create` resumes from step 2. */
  readonly writing?: true;
  readonly pendingAppend?: PendingAppend;
}

export interface OrganizeOptions {
  readonly idea: string;
  readonly record?: CreateRecord;
  readonly plugins?: readonly LoadedPackage[];
  readonly model: Model;
  /** True right after author choices were appended: no new suggestions accepted. */
  readonly followUp?: boolean;
  readonly signal?: AbortSignal;
}

export type OrganizeResult =
  | {
      readonly ok: true;
      readonly record: CreateRecord;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

export interface CreateChoices {
  readonly keep?: readonly number[];
  readonly drop?: readonly number[];
  readonly answers?: ReadonlyMap<number, string>;
  readonly defaults?: boolean;
}

export type ApplyChoicesResult =
  | {
      readonly ok: true;
      /** Exact UTF-8 text to append to `idea.md` (empty when only dropping entries). */
      readonly appendText: string;
      /** Numbers of questions/suggestions resolved by this batch. */
      readonly processedNumbers: readonly number[];
      /** Entries newly added to `record.rejected`. */
      readonly rejected: readonly RejectedEntry[];
      /** Updated record after the append completes cleanly. */
      readonly nextRecord: CreateRecord;
      /** True when at least one choice was applied. */
      readonly changed: boolean;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };
