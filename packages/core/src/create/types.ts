/**
 * Data structures for `covel create`: the record persisted in `idea.record.yaml`,
 * choice selection and organize inputs/outputs.
 */
import type {
  Json,
  LoadedPackage,
  Model,
  PackageCode,
  PackageFiles,
  PackageInfo,
} from "../types.js";
import type { TranslateRulesResult } from "../rules/index.js";
import type { AuthorExample } from "./example-schema.js";
import type { CodeLoader, ExampleReport } from "./examples.js";
import type { PackageData } from "./merge.js";

export const IDEA_FILE = "idea.md";
export const RECORD_FILE = "idea.record.yaml";
export const GENERATED_PACKAGE_FILE = "package.yaml";

export type AuthorKind = "world" | "extension" | "plugin";

export interface PackageMeta {
  readonly id: string;
  readonly name: string;
  readonly language: string;
  readonly kind: AuthorKind;
  readonly why: string;
  readonly description?: string;
}

export const manifestKindOf = (kind: AuthorKind): PackageInfo["kind"] =>
  kind === "world" ? "world" : "plugin";

export interface AvailablePlugin {
  readonly id: string;
  readonly description: string;
}

export interface RecordedStart {
  readonly item: string;
  readonly from: readonly string[];
}

export interface RecordedItem {
  readonly from: readonly string[];
  /** Why simpler mechanisms were not enough; required on `type`, `view`, `runtime`, kept in record only. */
  readonly because?: string;
  /** Raw item mapping including `type` and `id`; `rule` drops `id` in the package. */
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

/** An open merge conflict tracked in `idea.record.yaml`; values are computed live from `was`, disk, and record. */
export interface OpenConflict {
  readonly number: number;
  /** Entry key: `""` for package header, item ID, or `"rule: <sentence>"`. */
  readonly part: string;
  /** Top-level field name, or omitted for a whole-entry conflict. */
  readonly field?: string;
}

export interface RejectedEntry {
  readonly kind: "question" | "suggestion";
  readonly text: string;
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
  /** Sorted map from `--with` package ID to SHA-256 hash of its definitions. */
  readonly plugins: Readonly<Record<string, string>>;
  readonly package: PackageMeta;
  readonly start?: RecordedStart;
  /** Target world package ID(s) for extensions (`package.kind === "extension"`). */
  readonly needs?: readonly string[];
  /** Sorted plugin package IDs whose types are actually used in `items`. */
  readonly suggests: readonly string[];
  readonly items: readonly RecordedItem[];
  /** Model-generated `code/index.js` when `--allow-code` was used; kept for 3-way merge. */
  readonly code?: string;
  /** Runnable examples submitted with `type`, `view`, or function `runtime`; record only. */
  readonly examples?: readonly AuthorExample[];
  /** Monotonic next number for questions, suggestions, and conflicts (never reused). */
  readonly nextNumber: number;
  readonly questions: readonly OpenQuestion[];
  readonly suggestions: readonly OpenSuggestion[];
  readonly rejected: readonly RejectedEntry[];
  /** Package snapshot `package.yaml` was last written from; present only while the package has not caught up. */
  readonly was?: PackageData;
  /** Snapshot `code/index.js` was last written from while behind (`was` present). */
  readonly wasCode?: string;
  /** Open merge conflicts awaiting `--keep` or `--drop`. */
  readonly conflicts?: readonly OpenConflict[];
}

export interface OrganizeOptions {
  readonly idea: string;
  readonly record?: CreateRecord;
  readonly plugins?: readonly LoadedPackage[];
  /** Current parsed `package.yaml` on disk; omitted on first run or `--overwrite`. */
  readonly disk?: PackageData;
  /** Current `code/index.js` on disk; omitted on first run or `--overwrite`. */
  readonly diskCode?: string;
  /** Existing `covel.lock.yaml` on disk so already-translated rules are reused for examples. */
  readonly lockYaml?: string;
  /** Other package files in the folder (never modified by `covel create`). */
  readonly extraFiles?: PackageFiles;
  /** Available official coded plugins read from `library/`, listed when code is requested. */
  readonly officialPlugins?: readonly AvailablePlugin[];
  /** Enables generating `function` runtimes and `code/index.js`. */
  readonly allowCode?: boolean;
  /** Loader provided by kit to import single-file JS code without core touching the filesystem. */
  readonly loadCode?: CodeLoader;
  /** Already-loaded code modules for `--with` packages. */
  readonly withCode?: ReadonlyMap<string, PackageCode>;
  readonly model: Model;
  readonly signal?: AbortSignal;
}

export type OrganizeResult =
  | {
      readonly ok: true;
      readonly record: CreateRecord;
      /** Rules translated while verifying examples, ready to save unconfirmed without re-translating. */
      readonly translations?: TranslateRulesResult["translations"];
      readonly exampleReports?: readonly ExampleReport[];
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
      /** The record once that text is in `idea.md`. */
      readonly nextRecord: CreateRecord;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };
