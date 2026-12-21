export type WorldDataDiagnosticLevel = "info" | "warning" | "error";

export interface WorldDataDiagnostic {
  readonly level: WorldDataDiagnosticLevel;
  readonly sourceId?: string;
  /** The file the finding is about, relative to the root it is read from. */
  readonly path?: string;
  readonly schema?: string;
  /** The place in `path`: a record such as `[2]`, or a path in a locale file. */
  readonly pointer?: string;
  readonly message: string;
  /** What the author can do about it. */
  readonly hint?: string;
  /** Set on a finding that is reported apart from the others. */
  readonly code?: string;
  /** Set when a locale file's entry was ignored; `path` is that file. */
  readonly localeOverlay?: true;
}

export interface DigestResult {
  readonly digest: string;
  readonly size: number;
}
/** Author diagnostics remain in logs; player error responses use fixed text. */
export class WorldDataImportError extends Error {
  readonly code = "world_data_import_failed";
}
